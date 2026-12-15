import { readFile } from 'node:fs/promises';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { Page } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import ExcelJS from 'exceljs';
import { signInThroughUi } from '../support/auth.ts';
import {
	GENERATION_MONTHLY_EARNINGS,
	fixtureWorkingDays,
	readPayrollGenerationState,
	seedPayrollGenerationFixture,
	setMonthlyEarnings,
	type PayrollGenerationFixture,
	type PayrollGenerationSlipRow,
} from '../fixtures/payroll-generation.ts';
import {
	readPayrollMonthState,
	seedDeputationEmployeeFixture,
	type DeputationEmployeeFixture,
	type PayrollStoredSlipState,
} from '../fixtures/payroll-operations.ts';
import {
	createJourneyUser,
	type JourneyUser,
} from '../fixtures/journey-user.ts';
import {
	seedProjectEditorFixture,
	type ProjectEditorFixture,
} from '../fixtures/project-workspace.ts';
import {
	postGenerate,
	postGenerateConcurrently,
	signInAsGenerationOperator,
} from '../support/payroll-generation-journey.ts';
import {
	expectOnePayrollUsePerEmployee,
	postFinalize,
	postFinalizeConcurrently,
	postMarkPaid,
	postReopen,
	putSlipPayment,
	readOperationsReadiness,
} from '../support/payroll-operations-journey.ts';

// The owned Next dev server compiles routes on first visit; every assertion
// still waits for its observable result, this only bounds compilation time.
test.setTimeout(300_000);

/**
 * Office Contract cover in the mixed-roster journey (#518): the last ten
 * calendar days of the fixture month at 1,000 per day, so the agreed
 * monthly amount is the month day count × 1,000 and the recorded pay is
 * exactly 10,000 whatever the month length.
 */
const OFFICE_COVERED_DAYS = 10;
const OFFICE_COVERED_EARNINGS = 10_000;
const PARTIAL_PAYMENT_REFERENCE = 'E2E-PARTIAL-514';
/** Deputation fixture wage and client-confirmed hours (#520). */
const DEPUTATION_HOURLY_WAGE = 250;
const DEPUTATION_CONFIRMED_HOURS = 37.5;
/** Authored expected deputation amount: 37.5 confirmed hours × 250 wage. */
const DEPUTATION_NET_PAY = 9_375;
const REPORT_MISSING_CODE = 'client_deployment_report_missing';
const REPORT_UNCONFIRMED_CODE = 'client_deployment_report_unconfirmed';
/** Monthly client billing in the #522 tail: an independent client rate. */
const CLIENT_RATE = 400;
/** Authored expected client amount: 37.5 confirmed hours × 400 client rate. */
const CLIENT_AMOUNT = 15_000;
/** Authored margin evidence: 15,000 client amount − 9,375 employee cost. */
const CLIENT_MARGIN = 5_625;
const RECEIPT_REFERENCE = 'E2E-DEP522-RECEIPT';
const PAYOUT_REFERENCE = 'E2E-DEP522-PAYOUT';

const currencyLabel = (value: number) =>
	new Intl.NumberFormat('en-IN', {
		style: 'currency',
		currency: 'INR',
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	}).format(value);

const groupedLabel = (value: number) =>
	new Intl.NumberFormat('en-IN').format(value);

function monthEndOf(month: string): string {
	const [year, monthNumber] = month.slice(0, 7).split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return `${month.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
}

function slipOf(
	slips: readonly PayrollGenerationSlipRow[],
	employeeId: number
): PayrollGenerationSlipRow {
	const slip = slips.find((candidate) => candidate.employeeId === employeeId);
	if (!slip) throw new Error(`No generated slip for employee ${employeeId}.`);
	return slip;
}

/** Every blocker code a single-generation refusal names, however it shapes them. */
function refusalCodes(body: {
	code?: string;
	review_reason?: string | null;
	blockers?: ReadonlyArray<{ code: string }> | null;
}): string[] {
	return [
		body.code,
		body.review_reason ?? undefined,
		...(body.blockers ?? []).map((blocker) => blocker.code),
	].filter(
		(code): code is string => typeof code === 'string' && code.length > 0
	);
}

interface DeploymentReportBody {
	report_id?: number;
	deployment_id?: number;
	hours?: number;
	state?: string;
	revision?: number;
	fingerprint?: string;
	confirmed_by?: number | null;
	explicit_zero?: boolean;
}

interface DeploymentMonthBody {
	month_key: string;
	state: string;
	hours: number | null;
	report_id: number | null;
	fingerprint: string | null;
	explicit_zero: boolean;
}

interface DeploymentListBody {
	deployment_id: number;
	employee_id: number;
	expected_months?: DeploymentMonthBody[];
}

interface DeploymentApiBody {
	success: boolean;
	error?: string;
	code?: string;
	data?: {
		operation?: string;
		deployment?: {
			deployment_id: number;
			employee_id: number;
			project_id: number;
			start_month: string;
			end_month: string | null;
		};
		report?: DeploymentReportBody;
		deployments?: DeploymentListBody[];
		can_edit?: boolean;
		can_confirm?: boolean;
	};
}

/** POST one Client Deployment operation through a signed-in browser session. */
async function postDeploymentOperation(
	page: Page,
	projectId: number,
	body: Record<string, unknown>
): Promise<{ status: number; body: DeploymentApiBody }> {
	return page.evaluate(
		async (input: { projectId: number; body: Record<string, unknown> }) => {
			const response = await fetch(
				`/api/projects/${input.projectId}/client-deployments`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(input.body),
				}
			);
			const text = await response.text();
			let parsed: DeploymentApiBody;
			try {
				parsed =
					text.trim() === ''
						? { success: false, error: 'Empty response body' }
						: (JSON.parse(text) as DeploymentApiBody);
			} catch {
				parsed = { success: false, error: text.slice(0, 500) };
			}
			return { status: response.status, body: parsed };
		},
		{ projectId, body }
	);
}

/** GET the Client Deployments list (expected-month states) for a project. */
async function getDeployments(
	page: Page,
	projectId: number
): Promise<DeploymentApiBody> {
	return page.evaluate(async (id: number) => {
		const response = await fetch(`/api/projects/${id}/client-deployments`);
		const text = await response.text();
		try {
			return JSON.parse(text) as DeploymentApiBody;
		} catch {
			return { success: false, error: text.slice(0, 500) } as DeploymentApiBody;
		}
	}, projectId);
}

interface SessionPayoutSlipView {
	id: number;
	name: string | null;
	employee_code: string | null;
	net_pay: number;
}

/** Broad parse of the billing/receipt/payout bodies this journey reads. */
interface SessionApiBody {
	success: boolean;
	message?: string;
	error?: string;
	code?: string;
	data?: {
		operation?: string;
		deployment_id?: number;
		rate?: string | number;
		month?: string;
		rows?: Array<Record<string, unknown>>;
		close?: {
			closed?: boolean;
			closed_by?: number | null;
			closed_at?: string | null;
			can_close?: boolean;
			blockers?: unknown[];
			total_hours?: number | null;
			total_client_amount?: number | null;
			row_count?: number;
		};
		permissions?: {
			edit_rates?: boolean;
			close?: boolean;
			record?: boolean;
		};
		receipt_date?: string | null;
		reference?: string | null;
		project_id?: number;
		recorded_by?: number | null;
		recorded_at?: string | null;
		eligible?: SessionPayoutSlipView[];
		awaiting_receipt?: SessionPayoutSlipView[];
		paid_count?: number;
		updated?: number;
		already_paid?: number;
		is_paid?: boolean;
		slip_ids?: number[];
	};
}

/** One authenticated request through the signed-in browser session. */
async function requestThroughSession(
	page: Page,
	path: string,
	init?: { method?: string; body?: Record<string, unknown> }
): Promise<{ status: number; body: SessionApiBody }> {
	return page.evaluate(
		async (input: {
			path: string;
			method: string;
			body: Record<string, unknown> | null;
		}) => {
			const response = await fetch(input.path, {
				method: input.method,
				headers:
					input.body === null
						? undefined
						: { 'Content-Type': 'application/json' },
				body: input.body === null ? undefined : JSON.stringify(input.body),
			});
			const text = await response.text();
			let parsed: SessionApiBody;
			try {
				parsed =
					text.trim() === ''
						? { success: false, error: 'Empty response body' }
						: (JSON.parse(text) as SessionApiBody);
			} catch {
				parsed = { success: false, error: text.slice(0, 500) };
			}
			return { status: response.status, body: parsed };
		},
		{ path, method: init?.method ?? 'GET', body: init?.body ?? null }
	);
}

/** GET one project's dated client billing statement for a work month. */
async function getBilling(
	page: Page,
	projectId: number,
	monthSlug: string
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(
		page,
		`/api/projects/${projectId}/deputation-billing?month=${monthSlug}`
	);
}

/** POST one deputation billing operation (`set_rate` or `close`). */
async function postBillingOperation(
	page: Page,
	projectId: number,
	body: Record<string, unknown>
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(
		page,
		`/api/projects/${projectId}/deputation-billing`,
		{ method: 'POST', body }
	);
}

/** GET the client payment receipt state for one project/work month. */
async function getReceipt(
	page: Page,
	projectId: number,
	monthSlug: string
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(
		page,
		`/api/projects/${projectId}/deputation-receipt?month=${monthSlug}`
	);
}

/** POST the full client payment receipt for one project/work month. */
async function postReceipt(
	page: Page,
	projectId: number,
	body: { month: string; receipt_date: string; reference: string }
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(
		page,
		`/api/projects/${projectId}/deputation-receipt`,
		{ method: 'POST', body }
	);
}

/** GET the deputation payout lists for one full work-month date. */
async function getDeputationPayout(
	page: Page,
	month: string
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(
		page,
		`/api/payroll/runs/deputation-payout?month=${month}`
	);
}

/** POST the acknowledged deputation payout for one full work-month date. */
async function postDeputationPayout(
	page: Page,
	body: Record<string, unknown>
): Promise<{ status: number; body: SessionApiBody }> {
	return requestThroughSession(page, '/api/payroll/runs/deputation-payout', {
		method: 'POST',
		body,
	});
}

/** The one billing statement row for a deployment, or a named failure. */
function billingRowOf(
	body: SessionApiBody,
	deploymentId: number
): Record<string, unknown> {
	const row = body.data?.rows?.find(
		(candidate) => candidate.deployment_id === deploymentId
	);
	if (!row) {
		throw new Error(`No billing row for deployment ${deploymentId}.`);
	}
	return row;
}

/** A `YYYY-MM` work-month slug shifted by whole months (receipt dates). */
function shiftMonthSlug(monthSlug: string, delta: number): string {
	const [year, monthNumber] = monthSlug.split('-').map(Number);
	const shifted = new Date(
		Date.UTC(year as number, (monthNumber as number) - 1 + delta, 1)
	);
	return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

function deploymentMonthOf(
	body: DeploymentApiBody,
	deploymentId: number,
	monthKey: string
): DeploymentMonthBody {
	const deployment = body.data?.deployments?.find(
		(candidate) => candidate.deployment_id === deploymentId
	);
	const view = deployment?.expected_months?.find(
		(candidate) => candidate.month_key === monthKey
	);
	if (!view) {
		throw new Error(
			`No expected month ${monthKey} for deployment ${deploymentId}.`
		);
	}
	return view;
}

/** Grant one identity an all-projects scope the project routes read. */
async function grantProjectScope(
	connection: Connection,
	userId: number,
	action: 'read' | 'update' = 'update'
): Promise<void> {
	await connection.execute(
		`UPDATE users SET field_permissions = ? WHERE id = ?`,
		[
			JSON.stringify({
				projectScopes: { projects: { [action]: 'all' } },
			}),
			userId,
		]
	);
}

function storedSlipOf(
	slips: readonly PayrollStoredSlipState[],
	employeeId: number
): PayrollStoredSlipState {
	const slip = slips.find((candidate) => candidate.employeeId === employeeId);
	if (!slip) throw new Error(`No stored slip for employee ${employeeId}.`);
	return slip;
}

/**
 * Best-effort deputation-suite cleanup: receipt and billing evidence
 * first (it references the project, deployment and Employee), then
 * deployment evidence, the deputation Employee, the synthetic project
 * and the confirmer/Finance identities. Each step is independent, so
 * one failure cannot strand the others; the harness drops the disposable
 * database after the run regardless.
 */
async function cleanupDeputationSuite(input: {
	connection: Connection;
	deploymentId: number | null;
	projectId: number | null;
	project: ProjectEditorFixture | null;
	deputationEmployee: DeputationEmployeeFixture | null;
	confirmer: JourneyUser | null;
	finance: JourneyUser | null;
}): Promise<void> {
	const step = async (run: () => Promise<unknown>): Promise<void> => {
		try {
			await run();
		} catch {
			// Independent cleanup step failed; the remaining steps still run.
		}
	};
	// Receipt and billing rows (#521/#522) reference the close, project,
	// deployment and Employee, so they are deleted before all three.
	if (input.projectId !== null) {
		await step(async () => {
			await input.connection.execute(
				`DELETE FROM client_payment_receipts WHERE project_id = ?`,
				[input.projectId]
			);
			await input.connection.execute(
				`DELETE FROM client_billing_close_lines WHERE project_id = ?`,
				[input.projectId]
			);
			await input.connection.execute(
				`DELETE FROM client_billing_closes WHERE project_id = ?`,
				[input.projectId]
			);
			await input.connection.execute(
				`DELETE FROM client_billing_rates WHERE project_id = ?`,
				[input.projectId]
			);
		});
	} else if (input.deploymentId !== null) {
		await step(async () => {
			await input.connection.execute(
				`DELETE FROM client_billing_close_lines WHERE deployment_id = ?`,
				[input.deploymentId]
			);
			await input.connection.execute(
				`DELETE FROM client_billing_rates WHERE deployment_id = ?`,
				[input.deploymentId]
			);
		});
	}
	if (input.deploymentId !== null) {
		await step(async () => {
			await input.connection.execute(
				`DELETE FROM client_deployment_reports WHERE deployment_id = ?`,
				[input.deploymentId]
			);
			await input.connection.execute(
				`DELETE FROM client_deployments WHERE id = ?`,
				[input.deploymentId]
			);
		});
	} else if (input.projectId !== null) {
		await step(async () => {
			await input.connection.execute(
				`DELETE FROM client_deployment_reports WHERE project_id = ?`,
				[input.projectId]
			);
			await input.connection.execute(
				`DELETE FROM client_deployments WHERE project_id = ?`,
				[input.projectId]
			);
		});
	}
	await step(() => input.deputationEmployee?.dispose() ?? Promise.resolve());
	await step(() => input.project?.dispose() ?? Promise.resolve());
	await step(() => input.confirmer?.dispose() ?? Promise.resolve());
	await step(() => input.finance?.dispose() ?? Promise.resolve());
}

/**
 * Turn the CTC-only fixture Employee into a partial-month Office Contract
 * monthly-basis Employee (#518): employment and agreement both start at
 * `coverStart`, earlier fixture time evidence is removed so no work falls
 * outside the employment window, `absentDates` inside the window are
 * recorded Absent with no logged minutes, and `overtimeDate` logs ten
 * hours. Every row touched is this fixture's own, so its disposable
 * cleanup still removes them by employee id.
 */
async function arrangePartialOfficeContract(
	connection: Connection,
	input: {
		employeeId: number;
		profileId: number;
		coverStart: string;
		agreedMonthly: number;
		absentDates: readonly string[];
		overtimeDate: string;
	}
): Promise<void> {
	await connection.execute(
		`UPDATE employees SET hire_date = ?, joining_date = ? WHERE id = ?`,
		[input.coverStart, input.coverStart, input.employeeId]
	);
	await connection.execute(
		`UPDATE employee_salary_profile
        SET salary_type = 'contract', pay_basis = 'monthly',
            monthly_earnings = ?, hourly_wage = NULL, effective_from = ?
      WHERE id = ?`,
		[input.agreedMonthly, input.coverStart, input.profileId]
	);
	await connection.execute(
		`DELETE FROM employee_attendance
      WHERE employee_id = ? AND attendance_date < ?`,
		[input.employeeId, input.coverStart]
	);
	const absentPlaceholders = input.absentDates.map(() => '?').join(', ');
	await connection.execute(
		`UPDATE employee_attendance SET status = 'A'
      WHERE employee_id = ? AND attendance_date IN (${absentPlaceholders})`,
		[input.employeeId, ...input.absentDates]
	);
	const [assignmentRows] = await connection.execute<
		Array<RowDataPacket & { id: number; daily_entries: unknown }>
	>(
		`SELECT id, daily_entries FROM user_activity_assignments
      WHERE employee_id = ?`,
		[input.employeeId]
	);
	const absent = new Set(input.absentDates);
	for (const row of assignmentRows) {
		const parsed: unknown =
			typeof row.daily_entries === 'string'
				? JSON.parse(row.daily_entries)
				: row.daily_entries;
		const storedEntries = (Array.isArray(parsed) ? parsed : []) as Array<{
			date: string;
			hours: number;
		}>;
		const entries = storedEntries
			.filter((entry) => entry.date >= input.coverStart)
			.map((entry) =>
				absent.has(entry.date)
					? { ...entry, hours: 0 }
					: entry.date === input.overtimeDate
						? { ...entry, hours: 10 }
						: entry
			);
		await connection.execute(
			`UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?`,
			[JSON.stringify(entries), row.id]
		);
	}
}

// Actor: Payroll operator with payroll read/create/update (never super-admin),
// plus a read-only payroll actor and, for deputation (#520), a project-staff
// actor (Project Lead, no payroll permission) and an HR confirmer
// (payroll:update over the same project scope) in separate browser contexts;
// for the #522 tail, a Finance actor (projects:read scope all,
// invoices:update, payroll:read) in its own context closes billing and
// records the client receipt.
// Starting state: One draft month holding a monthly-basis, an hourly-basis
// and a CTC-only Employee (#510 generation fixture: explicit terms and
// statutory/tax evidence recorded, valid time for every working day), plus
// a fourth hourly Employee (#520) deployed to a synthetic client project
// for the fixture month with no report recorded yet.
// Action: Generate the whole month for real; prove readiness and finalize
// name the CTC-only blocker (`pay_basis_missing`) and the deputation
// missing-report blocker with no side effects; give the CTC-only Employee
// explicit Office Contract monthly terms covering only the last ten
// calendar days — two working days recorded Absent and one logging
// overtime — and generate concurrently; prove single generation still
// refuses the deputation Employee while its report is missing and while
// it is unconfirmed, then record client hours as project staff (their
// confirm attempt is refused), confirm them as HR, and generate the slip
// priced at confirmed hours × hourly wage; publish with two concurrent
// finalizes; export each stream in its own view; pay the hourly slip
// individually, prove regular payment refuses the deputation slip, then
// pay the regular remainder in bulk; retry writes after payment; project
// staff set the dated client rate, Finance closes the monthly billing
// and records the full client receipt (a wrong-month receipt is refused
// and releases nothing), and HR acknowledges and records the deputation
// payout through Accounting & Payment.
// Proof: Exactly one finalize publishes one frozen 4-member roster with
// allocations and exactly one recorded generation use per Employee — the
// use table's employee/month/agreement key makes the finalization
// recording a dedupe no-op, so loser/repeat/blocked attempts roll back
// with no duplicate roster, allocation, use or audit rows; the Office
// Contract member records exactly the agreed monthly amount prorated by
// its ten covered calendar days despite its recorded absences and
// overtime day, while the monthly and hourly members keep their
// full-month and regular-plus-overtime amounts; the deputation member
// records confirmed client hours × its dated hourly wage with internal
// time and its unrelated CTC ignored, under the frozen deputation stamp
// (deployment, project, report, fingerprint, hours, work month); each
// stream's sheet/PDF/XLSX and every slip document carry that stream's
// recorded earnings lines and nets; the partial payment sticks through
// the bulk payment (reference preserved, one audit per regular slip);
// regular individual and bulk payment never pay the deputation slip,
// which stays pending for its separate payout; monthly billing freezes
// at the independent client rate (37.5 × 400 = 15,000 against the 9,375
// employee cost at the 250 wage, margin retained), no wrong-month
// receipt exists or releases anything, the full receipt releases
// exactly that slip for payout while the slip stays pending and regular
// paths still refuse it, and the acknowledged payout records its date
// and reference with one audit (a repeat changes nothing); every later
// generate/finalize/reopen/payment attempt is refused without changing
// the recorded slips or their snapshots, even after agreement terms are
// edited afterwards (ADR-0008/0009 historical snapshots).
test('mixed roster publishes once, pays individually and in bulk, and stays locked (#514); deputation payout follows client receipt (#522)', async ({
	page,
	browser,
	db,
	namespace,
}, testInfo) => {
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
	// Deputation suite state (#520), cleaned in the finally below whatever
	// the journey reached. The slip id stays null until generation records it.
	let deputationEmployee: DeputationEmployeeFixture | null = null;
	let projectFixture: ProjectEditorFixture | null = null;
	let confirmer: JourneyUser | null = null;
	let finance: JourneyUser | null = null;
	let deploymentId: number | null = null;
	let deputationSlipId: number | null = null;
	try {
		page.setDefaultNavigationTimeout(60_000);
		await page.setViewportSize({ width: 1440, height: 900 });
		await signInAsGenerationOperator(page, fixture);

		const month = fixture.month;
		const monthEnd = monthEndOf(month);
		const daysInMonth = Number(monthEnd.slice(8, 10));
		const officeAgreedMonthly = daysInMonth * 1000;
		const officeCoverStart = `${month.slice(0, 7)}-${String(
			daysInMonth - OFFICE_COVERED_DAYS + 1
		).padStart(2, '0')}`;
		// The deputation Employee and its synthetic client project (#520):
		// a fourth hourly Employee with valid internal time, deployed for
		// this month only and with no report yet (missing stays visible).
		deputationEmployee = await seedDeputationEmployeeFixture(db, namespace, {
			monthDate: month,
			timeUserId: fixture.operator.userId,
			hourlyWage: DEPUTATION_HOURLY_WAGE,
		});
		projectFixture = await seedProjectEditorFixture(db, `${namespace}-dep520`);
		confirmer = await createJourneyUser(db, `${namespace}-dep520-hr`, [
			'projects:update',
			'payroll:update',
		]);
		await grantProjectScope(db, confirmer.userId);
		// Finance actor for the #522 tail: invoice authority closes billing
		// and records the client receipt; payroll:read lets the same session
		// verify the frozen wage/cost/margin evidence (never the reverse).
		finance = await createJourneyUser(db, `${namespace}-dep522-finance`, [
			'projects:read',
			'invoices:update',
			'payroll:read',
		]);
		await grantProjectScope(db, finance.userId, 'read');
		const staffContext = await browser.newContext();
		try {
			const staffPage = await staffContext.newPage();
			await signInThroughUi(staffPage, {
				username: projectFixture.username,
				password: projectFixture.password,
			});
			const created = await postDeploymentOperation(
				staffPage,
				projectFixture.projectId,
				{
					operation: 'create_deployment',
					employee_id: deputationEmployee.id,
					start_month: fixture.monthSlug,
					end_month: fixture.monthSlug,
				}
			);
			expect(created.status).toBe(200);
			expect(created.body.data?.deployment).toMatchObject({
				employee_id: deputationEmployee.id,
				project_id: projectFixture.projectId,
				start_month: fixture.monthSlug,
				end_month: fixture.monthSlug,
			});
			deploymentId = created.body.data?.deployment?.deployment_id ?? null;
			if (deploymentId === null) {
				throw new Error('Client deployment creation returned no id.');
			}
			const listed = await getDeployments(staffPage, projectFixture.projectId);
			expect(listed.success).toBe(true);
			expect(listed.data?.can_edit).toBe(true);
			expect(listed.data?.can_confirm).toBe(false);
			// No report row: the expected month reads missing, never zero.
			expect(
				deploymentMonthOf(listed, deploymentId, fixture.monthSlug)
			).toMatchObject({
				state: 'missing',
				hours: null,
				report_id: null,
				explicit_zero: false,
			});
		} finally {
			await staffContext.close();
		}
		const regularEmployeeIds = [
			fixture.monthly.id,
			fixture.hourly.id,
			fixture.ctcOnly.id,
		];
		const employeeIds = [...regularEmployeeIds, deputationEmployee.id];
		const deputationEmployeeId = deputationEmployee.id;
		const deputationName = deputationEmployee.name;
		const monthlyNet = GENERATION_MONTHLY_EARNINGS;
		const hourlyNet =
			fixture.hourly.regularAmount + fixture.hourly.overtimeAmount;
		const totalNet = monthlyNet + hourlyNet + OFFICE_COVERED_EARNINGS;
		const grandTotalNet = totalNet + DEPUTATION_NET_PAY;

		// Real whole-month generation (both streams, no salary_type filter):
		// two explicit-terms drafts priced, the CTC-only employee named and
		// blocked (#510) and the deputation employee blocked for its missing
		// client report (#520) — neither stops its valid colleagues.
		const generated = await postGenerate(page, { month, all: true });
		expect(generated.status).toBe(200);
		expect(generated.body.results?.success).toBe(2);
		expect(generated.body.results?.failed).toBe(2);
		expect(generated.body.results?.failures).toContainEqual(
			expect.objectContaining({
				employee_id: fixture.ctcOnly.id,
				code: 'pay_basis_missing',
			})
		);
		expect(generated.body.results?.failures).toContainEqual(
			expect.objectContaining({
				employee_id: deputationEmployeeId,
				code: REPORT_MISSING_CODE,
			})
		);

		let state = await readPayrollGenerationState(db, fixture);
		const monthlySlip = slipOf(state.slips, fixture.monthly.id);
		const hourlySlip = slipOf(state.slips, fixture.hourly.id);
		expect(monthlySlip.netPay).toBe(monthlyNet);
		expect(hourlySlip.netPay).toBe(hourlyNet);
		expect(monthlySlip.calculationSnapshot?.totals).toMatchObject({
			total_earnings: monthlySlip.totalEarnings,
			adjustment_amount: 0,
		});
		// The recorded snapshot is the history later steps must preserve.
		const monthlySnapshotAtGeneration = monthlySlip.calculationSnapshot;
		const hourlySnapshotAtGeneration = hourlySlip.calculationSnapshot;

		// Readiness names the blocker by employee and code; the generated
		// drafts themselves are current (no stale evidence under #511+).
		const blockedReadiness = await readOperationsReadiness(page, month);
		const blockedPanel = blockedReadiness.data?.readiness;
		expect(blockedPanel?.can_finalize).toBe(false);
		expect(blockedPanel?.stale_employees).toEqual([]);
		expect(blockedPanel?.roster?.stream_counts?.payroll).toBe(4);
		expect(blockedPanel?.roster?.blockers).toContainEqual(
			expect.objectContaining({
				employee_id: fixture.ctcOnly.id,
				code: 'pay_basis_missing',
			})
		);
		// The roster review names the slip-less deputation member; the
		// generation failure above names its missing-report cause.
		expect(blockedPanel?.roster?.blockers).toContainEqual(
			expect.objectContaining({
				employee_id: deputationEmployeeId,
				code: 'missing_slip',
			})
		);

		// Finalize under the run lock rechecks and refuses, naming the
		// blocker — and writes nothing (no roster, allocation or use).
		const blockedFinalize = await postFinalize(page, month);
		expect(blockedFinalize.status).toBe(409);
		expect(blockedFinalize.body.success).toBe(false);
		expect(blockedFinalize.body.error).toContain(fixture.ctcOnly.name);
		expect(blockedFinalize.body.error).toContain(deputationName);
		expect(
			blockedFinalize.body.employees_with_unpriced_salaries
		).toContainEqual(
			expect.objectContaining({
				employee_id: fixture.ctcOnly.id,
				reason: 'pay_basis_missing',
			})
		);
		expect(blockedFinalize.body.missing_employees).toContainEqual(
			expect.objectContaining({
				employee_id: deputationEmployeeId,
			})
		);
		let monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.run?.status).toBe('draft');
		expect(monthState.rosters).toEqual([]);
		expect(monthState.allocations).toEqual([]);
		// The blocked finalize recorded nothing: only the two generated
		// drafts carry their one generation use each, and the blocked
		// Employee carries none.
		expectOnePayrollUsePerEmployee(
			monthState.uses,
			[
				{
					employeeId: fixture.monthly.id,
					profileId: fixture.monthly.profileId,
				},
				{
					employeeId: fixture.hourly.id,
					profileId: fixture.hourly.profileId,
				},
			],
			month
		);

		// Neither payment seam may pay a draft month.
		const draftBulk = await postMarkPaid(page, {
			month,
			payment_date: monthEnd,
		});
		expect(draftBulk.status).toBe(409);
		expect(draftBulk.body.error).toContain('not finalized');
		const draftIndividual = await putSlipPayment(page, {
			id: monthlySlip.id,
			payment_status: 'paid',
			payment_date: monthEnd,
		});
		expect(draftIndividual.status).toBe(409);
		expect(draftIndividual.body.code).toBe('payroll_run_not_finalized');
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(
			monthState.slips.every((slip) => slip.paymentStatus === 'pending')
		).toBe(true);

		// Permissions: the read-only actor may read readiness but every
		// lifecycle write is refused before any state logic runs.
		const readOnly = await createJourneyUser(
			db,
			`${namespace}-pay514-readonly`,
			[],
			{ admin: true }
		);
		const readOnlyContext = await browser.newContext();
		try {
			const readOnlyPage = await readOnlyContext.newPage();
			await signInThroughUi(readOnlyPage, readOnly);
			const readOnlyReadiness = await readOperationsReadiness(
				readOnlyPage,
				month
			);
			expect(readOnlyReadiness.success).toBe(true);
			expect(
				(await postGenerate(readOnlyPage, { month, all: true })).status
			).toBe(403);
			expect((await postFinalize(readOnlyPage, month)).status).toBe(403);
			expect(
				(
					await postMarkPaid(readOnlyPage, {
						month,
						payment_date: monthEnd,
					})
				).status
			).toBe(403);
			expect((await postReopen(readOnlyPage, month)).status).toBe(403);
		} finally {
			await readOnlyContext.close();
			await readOnly.dispose();
		}

		// Resolve the blocker the HR way for this Employee: explicit
		// Office Contract monthly terms (#518) whose agreement and
		// employment cover only the last ten calendar days of the month,
		// with two covered working days recorded Absent and one logging
		// ten hours. Generate that draft for real — concurrently, so
		// exactly one request creates it and the retry is a duplicate
		// refusal.
		const coveredWorkingDays = fixtureWorkingDays(month).filter(
			(date) => date >= officeCoverStart
		);
		const officeAbsentDates = coveredWorkingDays.slice(0, 2);
		const officeOvertimeDate = coveredWorkingDays[2];
		if (officeOvertimeDate === undefined) {
			throw new Error(
				'Office Contract fixture window has no third working day.'
			);
		}
		await arrangePartialOfficeContract(db, {
			employeeId: fixture.ctcOnly.id,
			profileId: fixture.ctcOnly.profileId,
			coverStart: officeCoverStart,
			agreedMonthly: officeAgreedMonthly,
			absentDates: officeAbsentDates,
			overtimeDate: officeOvertimeDate,
		});
		// Independent readback: the absences really are recorded inside
		// the covered window before generation prices anything (#518).
		const [absenceRows] = await db.execute<RowDataPacket[]>(
			`SELECT attendance_date FROM employee_attendance
          WHERE employee_id = ? AND status = 'A' AND attendance_date >= ?`,
			[fixture.ctcOnly.id, officeCoverStart]
		);
		expect(absenceRows).toHaveLength(2);
		const concurrentGenerate = await postGenerateConcurrently(page, {
			employee_id: fixture.ctcOnly.id,
			month,
		});
		expect(concurrentGenerate.map((result) => result.status).sort()).toEqual([
			201, 409,
		]);
		state = await readPayrollGenerationState(db, fixture);
		expect(state.slips).toHaveLength(3);
		const officeSlip = slipOf(state.slips, fixture.ctcOnly.id);
		// Fixed Office Contract pay (#518): ten covered calendar days of
		// the agreed month-length × 1,000 amount is exactly 10,000,
		// unmoved by the two recorded absences or the overtime day.
		expect(officeSlip).toMatchObject({
			salaryType: 'contract',
			totalEarnings: OFFICE_COVERED_EARNINGS,
			netPay: OFFICE_COVERED_EARNINGS,
		});
		expect(officeSlip.calculationSnapshot?.salary_profile).toMatchObject({
			salary_type: 'contract',
		});
		expect(officeSlip.calculationSnapshot?.monthly_preview).toMatchObject({
			monthly_earnings_full: officeAgreedMonthly,
			monthly_earnings_prorated: OFFICE_COVERED_EARNINGS,
			employment: { clip_start: officeCoverStart, clip_end: monthEnd },
		});
		expect(officeSlip.calculationSnapshot?.earnings).toMatchObject({
			monthly_earnings_prorated: OFFICE_COVERED_EARNINGS,
			overtime_amount: 0,
		});
		expect(officeSlip.calculationSnapshot?.totals).toMatchObject({
			total_earnings: OFFICE_COVERED_EARNINGS,
			net_pay: OFFICE_COVERED_EARNINGS,
		});
		// The recorded snapshot is the history later steps must preserve.
		const officeSnapshotAtGeneration = officeSlip.calculationSnapshot;
		for (const employeeId of regularEmployeeIds) {
			expect(state.useCountByEmployee.get(employeeId) ?? 0).toBe(1);
		}

		// The deputation month is still blocked solely by its missing client
		// report: readiness names it, single generation refuses it by code,
		// and finalize refuses the whole month naming only that Employee —
		// the three regular drafts stay exactly as generated throughout.
		const depBlockedPanel = (await readOperationsReadiness(page, month)).data
			?.readiness;
		expect(depBlockedPanel?.can_finalize).toBe(false);
		expect(depBlockedPanel?.stale_employees).toEqual([]);
		expect(depBlockedPanel?.roster?.stream_counts).toMatchObject({
			payroll: 3,
			contract: 1,
		});
		expect(depBlockedPanel?.roster?.blockers).toEqual([
			expect.objectContaining({
				employee_id: deputationEmployeeId,
				code: 'missing_slip',
			}),
		]);
		const missingGenerate = await postGenerate(page, {
			employee_id: deputationEmployeeId,
			month,
		});
		expect([400, 422]).toContain(missingGenerate.status);
		expect(refusalCodes(missingGenerate.body)).toContain(REPORT_MISSING_CODE);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(
			monthState.slips.some((slip) => slip.employeeId === deputationEmployeeId)
		).toBe(false);
		expect(
			monthState.uses.some((use) => use.employeeId === deputationEmployeeId)
		).toBe(false);
		const depBlockedFinalize = await postFinalize(page, month);
		expect(depBlockedFinalize.status).toBe(409);
		expect(depBlockedFinalize.body.error).toContain(deputationName);
		expect(depBlockedFinalize.body.missing_employees).toContainEqual(
			expect.objectContaining({
				employee_id: deputationEmployeeId,
			})
		);
		expect(depBlockedFinalize.body.employees_with_unpriced_salaries).toEqual(
			[]
		);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.run?.status).toBe('draft');
		expect(monthState.rosters).toEqual([]);
		expect(monthState.allocations).toEqual([]);

		// Project staff record the client's hours; their own confirm attempt
		// is refused, and generation still refuses while unconfirmed.
		if (
			deploymentId === null ||
			projectFixture === null ||
			confirmer === null
		) {
			throw new Error('Deputation setup did not finish.');
		}
		const depDeploymentId = deploymentId;
		const depProjectId = projectFixture.projectId;
		const depConfirmer: JourneyUser = confirmer;
		let reportId = 0;
		let unconfirmedFingerprint = '';
		const recordContext = await browser.newContext();
		try {
			const recordPage = await recordContext.newPage();
			await signInThroughUi(recordPage, {
				username: projectFixture.username,
				password: projectFixture.password,
			});
			const recorded = await postDeploymentOperation(recordPage, depProjectId, {
				operation: 'record_hours',
				deployment_id: depDeploymentId,
				month: fixture.monthSlug,
				hours: DEPUTATION_CONFIRMED_HOURS,
			});
			expect(recorded.status).toBe(200);
			expect(recorded.body.data?.report).toMatchObject({
				deployment_id: depDeploymentId,
				hours: DEPUTATION_CONFIRMED_HOURS,
				revision: 1,
				state: 'unconfirmed',
			});
			reportId = recorded.body.data?.report?.report_id ?? 0;
			expect(reportId).toBeGreaterThan(0);
			unconfirmedFingerprint = recorded.body.data?.report?.fingerprint ?? '';
			expect(unconfirmedFingerprint).toMatch(/^[0-9a-f]{64}$/);
			const listed = await getDeployments(recordPage, depProjectId);
			expect(
				deploymentMonthOf(listed, depDeploymentId, fixture.monthSlug)
			).toMatchObject({
				state: 'unconfirmed',
				hours: DEPUTATION_CONFIRMED_HOURS,
				report_id: reportId,
			});
			// Project staff maintain the dated client rate (#521): stored
			// for this work month at an independent 400/hr. The staff
			// statement carries the client amount but no wage evidence.
			const clientRate = await postBillingOperation(recordPage, depProjectId, {
				operation: 'set_rate',
				deployment_id: depDeploymentId,
				effective_month: fixture.monthSlug,
				rate: CLIENT_RATE,
			});
			expect(clientRate.status).toBe(200);
			expect(Number(clientRate.body.data?.rate)).toBe(CLIENT_RATE);
			const staffBilling = await getBilling(
				recordPage,
				depProjectId,
				fixture.monthSlug
			);
			expect(staffBilling.status).toBe(200);
			const staffRow = billingRowOf(staffBilling.body, depDeploymentId);
			expect(staffRow).toMatchObject({
				deployment_id: depDeploymentId,
				employee_id: deputationEmployeeId,
				client_rate: CLIENT_RATE,
			});
			expect('wage_rate' in staffRow).toBe(false);
			expect(staffBilling.body.data?.permissions).toMatchObject({
				edit_rates: true,
				close: false,
			});
			const staffConfirm = await postDeploymentOperation(
				recordPage,
				depProjectId,
				{
					operation: 'confirm_report',
					deployment_id: depDeploymentId,
					month: fixture.monthSlug,
				}
			);
			expect(staffConfirm.status).toBe(403);
			expect(staffConfirm.body.code).toBe('payroll_update_required');
		} finally {
			await recordContext.close();
		}
		const unconfirmedGenerate = await postGenerate(page, {
			employee_id: deputationEmployeeId,
			month,
		});
		expect([400, 422]).toContain(unconfirmedGenerate.status);
		expect(refusalCodes(unconfirmedGenerate.body)).toContain(
			REPORT_UNCONFIRMED_CODE
		);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(
			monthState.slips.some((slip) => slip.employeeId === deputationEmployeeId)
		).toBe(false);

		// HR confirms the recorded hours; confirmation is part of the
		// fingerprint the frozen stamp will carry.
		let confirmedFingerprint = '';
		const confirmContext = await browser.newContext();
		try {
			const confirmPage = await confirmContext.newPage();
			await signInThroughUi(confirmPage, depConfirmer);
			const beforeConfirm = await getDeployments(confirmPage, depProjectId);
			expect(beforeConfirm.data?.can_confirm).toBe(true);
			expect(
				deploymentMonthOf(beforeConfirm, depDeploymentId, fixture.monthSlug)
			).toMatchObject({ state: 'unconfirmed', report_id: reportId });
			const confirmed = await postDeploymentOperation(
				confirmPage,
				depProjectId,
				{
					operation: 'confirm_report',
					deployment_id: depDeploymentId,
					month: fixture.monthSlug,
					expected_revision: 1,
				}
			);
			expect(confirmed.status).toBe(200);
			expect(confirmed.body.data?.report).toMatchObject({
				deployment_id: depDeploymentId,
				hours: DEPUTATION_CONFIRMED_HOURS,
				revision: 1,
				state: 'confirmed',
				confirmed_by: depConfirmer.userId,
			});
			expect(confirmed.body.data?.report?.report_id).toBe(reportId);
			confirmedFingerprint = confirmed.body.data?.report?.fingerprint ?? '';
			expect(confirmedFingerprint).toMatch(/^[0-9a-f]{64}$/);
			expect(confirmedFingerprint).not.toBe(unconfirmedFingerprint);
			const afterConfirm = await getDeployments(confirmPage, depProjectId);
			expect(
				deploymentMonthOf(afterConfirm, depDeploymentId, fixture.monthSlug)
			).toMatchObject({
				state: 'confirmed',
				hours: DEPUTATION_CONFIRMED_HOURS,
				explicit_zero: false,
				fingerprint: confirmedFingerprint,
			});
		} finally {
			await confirmContext.close();
		}

		// Confirmed deputation prices at confirmed hours × the dated hourly
		// wage (#520): internal time (full working days plus an overtime
		// day) and the unrelated CTC on the profile are ignored, and the
		// three regular drafts keep their recorded snapshots untouched.
		const depGenerate = await postGenerate(page, {
			employee_id: deputationEmployeeId,
			month,
		});
		expect(depGenerate.status).toBe(201);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		const deputationSlip = storedSlipOf(monthState.slips, deputationEmployeeId);
		deputationSlipId = deputationSlip.id;
		expect(deputationSlip).toMatchObject({
			paymentStatus: 'pending',
			totalEarnings: DEPUTATION_NET_PAY,
			totalDeductions: 0,
			netPay: DEPUTATION_NET_PAY,
		});
		const deputationSnapshot = deputationSlip.calculationSnapshot;
		expect(deputationSnapshot?.deputation).toEqual({
			deployment_id: depDeploymentId,
			project_id: depProjectId,
			report_id: reportId,
			report_fingerprint: confirmedFingerprint,
			confirmed_hours: DEPUTATION_CONFIRMED_HOURS,
			work_month: month,
		});
		expect(deputationSnapshot?.pay_basis).toBe('hourly');
		expect(deputationSnapshot?.salary_profile).toMatchObject({
			salary_type: 'hourly',
		});
		expect(deputationSnapshot?.earnings).toMatchObject({
			hourly_regular_amount: DEPUTATION_NET_PAY,
			hourly_total_amount: DEPUTATION_NET_PAY,
			monthly_earnings_prorated: null,
			overtime_amount: 0,
		});
		const internalPricedAmount =
			fixtureWorkingDays(month).length * 8 * DEPUTATION_HOURLY_WAGE +
			2 * DEPUTATION_HOURLY_WAGE;
		expect(deputationSlip.netPay).not.toBe(internalPricedAmount);
		expect(
			storedSlipOf(monthState.slips, fixture.monthly.id).calculationSnapshot
		).toEqual(monthlySnapshotAtGeneration);
		expect(
			storedSlipOf(monthState.slips, fixture.hourly.id).calculationSnapshot
		).toEqual(hourlySnapshotAtGeneration);
		expect(
			storedSlipOf(monthState.slips, fixture.ctcOnly.id).calculationSnapshot
		).toEqual(officeSnapshotAtGeneration);
		// The recorded deputation snapshot is the history later steps preserve.
		const deputationSnapshotAtGeneration = deputationSnapshot;

		const readyPanel = (await readOperationsReadiness(page, month)).data
			?.readiness;
		expect(readyPanel?.can_finalize).toBe(true);
		expect(readyPanel?.stale_employees).toEqual([]);
		expect(readyPanel?.roster?.blockers).toEqual([]);
		expect(readyPanel?.roster?.stream_counts).toMatchObject({
			payroll: 3,
			contract: 1,
		});

		// Publish once for the whole month: two concurrent finalizes —
		// exactly one wins, the loser rolls back with no duplicate rows.
		const concurrentFinalize = await postFinalizeConcurrently(page, month);
		expect(concurrentFinalize.map((result) => result.status).sort()).toEqual([
			200, 409,
		]);
		expect(
			concurrentFinalize.filter((result) => result.body.success)
		).toHaveLength(1);

		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.run).toMatchObject({
			id: fixture.runId,
			status: 'finalized',
			totalEmployees: 4,
			totalGross: grandTotalNet,
			totalDeductions: 0,
			totalNetPay: grandTotalNet,
			totalEmployerContribution: 0,
			finalizedBy: fixture.operator.userId,
		});
		expect(monthState.run?.finalizedAt).not.toBeNull();
		expect(monthState.rosters).toHaveLength(1);
		const roster = monthState.rosters[0];
		expect(roster?.version).toBe(1);
		expect(roster?.frozenBy).toBe(fixture.operator.userId);
		const membersById = new Map(
			(roster?.members ?? []).map((member) => [member.employee_id, member])
		);
		expect(membersById.size).toBe(4);
		expect(membersById.get(fixture.monthly.id)).toMatchObject({
			employee_code: fixture.monthly.code,
			name: fixture.monthly.name,
			employment_start: month,
			employment_end: monthEnd,
			profile_id: fixture.monthly.profileId,
			profile_source: 'employee_salary_profile',
			salary_type: 'monthly',
		});
		expect(membersById.get(fixture.hourly.id)).toMatchObject({
			employee_code: fixture.hourly.code,
			name: fixture.hourly.name,
			profile_id: fixture.hourly.profileId,
			salary_type: 'hourly',
		});
		expect(membersById.get(fixture.ctcOnly.id)).toMatchObject({
			employee_code: fixture.ctcOnly.code,
			name: fixture.ctcOnly.name,
			employment_start: officeCoverStart,
			employment_end: monthEnd,
			profile_id: fixture.ctcOnly.profileId,
			salary_type: 'contract',
		});
		expect(membersById.get(deputationEmployeeId)).toMatchObject({
			employee_code: deputationEmployee.code,
			name: deputationName,
			employment_start: month,
			employment_end: monthEnd,
			profile_id: deputationEmployee.profileId,
			salary_type: 'hourly',
		});
		expect(monthState.allocations).toHaveLength(4);
		for (const allocation of monthState.allocations) {
			const slip = monthState.slips.find(
				(candidate) => candidate.id === allocation.payrollSlipId
			);
			expect(allocation).toMatchObject({
				version: 1,
				payStream:
					slip?.employeeId === fixture.ctcOnly.id ? 'contract' : 'payroll',
				recordedEmployerCost: slip?.employerCost,
			});
		}
		// Publishing records no second use: generation already recorded
		// the one durable use per Employee, and finalization dedupes on
		// the same employee/month/agreement identity.
		expectOnePayrollUsePerEmployee(
			monthState.uses,
			[
				{
					employeeId: fixture.monthly.id,
					profileId: fixture.monthly.profileId,
				},
				{
					employeeId: fixture.hourly.id,
					profileId: fixture.hourly.profileId,
				},
				{
					employeeId: fixture.ctcOnly.id,
					profileId: fixture.ctcOnly.profileId,
				},
				{
					employeeId: deputationEmployeeId,
					profileId: deputationEmployee.profileId,
				},
			],
			month
		);
		expect(
			monthState.audits.filter(
				(audit) =>
					audit.entityType === 'payroll_run' && audit.action === 'finalize'
			)
		).toHaveLength(1);

		// Publishing is once-only: a repeat finalize is refused.
		const refinalize = await postFinalize(page, month);
		expect(refinalize.status).toBe(409);
		expect(refinalize.body.error).toContain('already finalized');

		// Exports reconcile with the recorded regular slips before payment.
		// The Company payroll sheet is the Payroll stream's format: the
		// Office Contract member is proven in the Contract stream below.
		await page.goto('/admin/payroll');
		await expect(
			page.getByRole('heading', { name: /^Payroll Run/ })
		).toBeVisible();
		await page.getByRole('tab', { name: 'Employees', exact: true }).click();
		const slipsRead = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/payroll/slips' &&
				new URL(response.url()).searchParams.get('month') === month
		);
		await page.getByLabel('Month:', { exact: true }).fill(fixture.monthSlug);
		expect((await slipsRead).ok()).toBe(true);
		const companySheet = page.getByRole('region', {
			name: 'Company payroll sheet',
		});
		for (const [employee, net] of [
			[fixture.monthly, monthlyNet],
			[fixture.hourly, hourlyNet],
			[{ id: deputationEmployeeId, name: deputationName }, DEPUTATION_NET_PAY],
		] as const) {
			const recorded = monthState.slips.find(
				(slip) => slip.employeeId === employee.id
			);
			if (!recorded) throw new Error(`No recorded slip for ${employee.name}.`);
			const row = companySheet.getByRole('row').filter({
				has: page.getByRole('link', {
					name: employee.name,
					exact: true,
				}),
			});
			await expect(row).toBeVisible();
			// Dashboard gross and net are the recorded slip amounts read
			// back from the database, not only the expected constants.
			await expect(row).toContainText(
				currencyLabel(recorded.totalEarnings ?? net)
			);
			await expect(row).toContainText(currencyLabel(recorded.netPay ?? net));
		}
		// The Payroll stream's sheet never carries the Contract member.
		await expect(
			companySheet.getByRole('row').filter({
				has: page.getByRole('link', {
					name: fixture.ctcOnly.name,
					exact: true,
				}),
			})
		).toHaveCount(0);

		const pdfDownloadPromise = page.waitForEvent('download');
		await page
			.getByRole('button', { name: 'Download All PDFs', exact: true })
			.click();
		const pdfPath = testInfo.outputPath('mixed-roster-bulk-payslips.pdf');
		await (await pdfDownloadPromise).saveAs(pdfPath);
		const pdfText = (await readFile(pdfPath)).toString('latin1');
		// Nets plus the hourly regular-pay line: the amount that explains
		// the hourly gross, distinct from its gross and net (#509/#513).
		for (const amount of [
			monthlyNet,
			hourlyNet,
			DEPUTATION_NET_PAY,
			fixture.hourly.regularAmount,
		]) {
			expect(pdfText).toContain(groupedLabel(amount));
		}
		expect(pdfText).toContain('HOURLY REGULAR PAY');
		expect(pdfText).toContain('MONTHLY EARNINGS');

		const excelDownloadPromise = page.waitForEvent('download');
		await page
			.getByRole('button', { name: 'Export Excel', exact: true })
			.click();
		const excelPath = testInfo.outputPath('mixed-roster-salary-sheet.xlsx');
		await (await excelDownloadPromise).saveAs(excelPath);
		const workbook = new ExcelJS.Workbook();
		await workbook.xlsx.readFile(excelPath);
		const sheet = workbook.getWorksheet('Sheet1');
		if (!sheet) throw new Error('Sheet1 is missing from the exported workbook');
		const numericCells = new Set<number>();
		sheet.eachRow((row) =>
			row.eachCell((cell) => {
				if (typeof cell.value === 'number') numericCells.add(cell.value);
			})
		);
		// Nets, the hourly regular-pay line and the overtime line all
		// appear as numbers: the sheet reconciles earnings to gross.
		for (const amount of [
			monthlyNet,
			hourlyNet,
			DEPUTATION_NET_PAY,
			fixture.hourly.regularAmount,
			fixture.hourly.overtimeAmount,
		]) {
			expect(numericCells.has(amount)).toBe(true);
		}

		// The Contract stream is its own view: select it, prove the Office
		// Contract row there with no Payroll colleagues beside it, and
		// export that stream's own PDF and Excel.
		const recordedOffice = monthState.slips.find(
			(slip) => slip.employeeId === fixture.ctcOnly.id
		);
		if (!recordedOffice) {
			throw new Error(`No recorded slip for ${fixture.ctcOnly.name}.`);
		}
		const contractSlipsRead = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/payroll/slips' &&
				new URL(response.url()).searchParams.get('month') === month &&
				new URL(response.url()).searchParams.get('salary_type') === 'contract'
		);
		await page.getByRole('button', { name: 'Contract', exact: true }).click();
		expect((await contractSlipsRead).ok()).toBe(true);
		const contractTable = page.locator('table').filter({
			has: page.getByRole('link', {
				name: fixture.ctcOnly.name,
				exact: true,
			}),
		});
		const officeRow = contractTable.getByRole('row').filter({
			has: page.getByRole('link', {
				name: fixture.ctcOnly.name,
				exact: true,
			}),
		});
		await expect(officeRow).toBeVisible();
		await expect(officeRow).toContainText(
			currencyLabel(recordedOffice.totalEarnings ?? OFFICE_COVERED_EARNINGS)
		);
		await expect(officeRow).toContainText(
			currencyLabel(recordedOffice.netPay ?? OFFICE_COVERED_EARNINGS)
		);
		await expect(
			contractTable.getByRole('link', {
				name: fixture.monthly.name,
				exact: true,
			})
		).toHaveCount(0);
		await expect(
			contractTable.getByRole('link', {
				name: deputationName,
				exact: true,
			})
		).toHaveCount(0);

		const contractPdfDownloadPromise = page.waitForEvent('download');
		await page
			.getByRole('button', { name: 'Download All PDFs', exact: true })
			.click();
		const contractPdfPath = testInfo.outputPath(
			'mixed-roster-contract-bulk-payslips.pdf'
		);
		await (await contractPdfDownloadPromise).saveAs(contractPdfPath);
		const contractPdfText = (await readFile(contractPdfPath)).toString(
			'latin1'
		);
		expect(contractPdfText).toContain(groupedLabel(OFFICE_COVERED_EARNINGS));
		expect(contractPdfText).toContain('MONTHLY EARNINGS');

		const contractExcelDownloadPromise = page.waitForEvent('download');
		await page
			.getByRole('button', { name: 'Export Excel', exact: true })
			.click();
		const contractExcelPath = testInfo.outputPath(
			'mixed-roster-contract-salary-sheet.xlsx'
		);
		await (await contractExcelDownloadPromise).saveAs(contractExcelPath);
		const contractWorkbook = new ExcelJS.Workbook();
		await contractWorkbook.xlsx.readFile(contractExcelPath);
		const contractSheet = contractWorkbook.getWorksheet('Sheet1');
		if (!contractSheet) {
			throw new Error('Sheet1 is missing from the contract workbook');
		}
		const contractNumericCells = new Set<number>();
		contractSheet.eachRow((row) =>
			row.eachCell((cell) => {
				if (typeof cell.value === 'number')
					contractNumericCells.add(cell.value);
			})
		);
		expect(contractNumericCells.has(OFFICE_COVERED_EARNINGS)).toBe(true);

		// HR slip documents show the stored earnings lines themselves:
		// hourly regular pay (the deputation slip reuses that recorded
		// earnings line at its confirmed-hours amount), and monthly
		// earnings for the monthly-basis Employees, each at the recorded
		// amount (#509/#513 UI parity).
		if (deputationSlipId === null) {
			throw new Error('No deputation slip was generated.');
		}
		for (const [slipId, label, amount] of [
			[hourlySlip.id, 'HOURLY REGULAR PAY', fixture.hourly.regularAmount],
			[monthlySlip.id, 'MONTHLY EARNINGS', monthlyNet],
			[officeSlip.id, 'MONTHLY EARNINGS', OFFICE_COVERED_EARNINGS],
			[deputationSlipId, 'HOURLY REGULAR PAY', DEPUTATION_NET_PAY],
		] as const) {
			await page.goto(`/admin/payroll/slips/${slipId}`);
			await expect(
				page.getByRole('heading', { name: 'Payroll Slip', exact: true })
			).toBeVisible();
			await page
				.getByRole('tab', { name: 'Print Preview', exact: true })
				.click();
			const slipDocument = page.getByRole('region', {
				name: 'Payroll slip document',
			});
			await expect(slipDocument).toBeVisible();
			const earningsRow = slipDocument
				.getByRole('row')
				.filter({ hasText: label });
			await expect(earningsRow).toContainText(amount.toFixed(2));
		}

		// Partial payment: one dated individual payment, reference kept.
		const individualDate = `${fixture.monthSlug}-15`;
		const individual = await putSlipPayment(page, {
			id: hourlySlip.id,
			payment_status: 'paid',
			payment_date: individualDate,
			payment_reference: PARTIAL_PAYMENT_REFERENCE,
		});
		expect(individual.status).toBe(200);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		const hourlyAfterPartial = monthState.slips.find(
			(slip) => slip.id === hourlySlip.id
		);
		expect(hourlyAfterPartial).toMatchObject({
			paymentStatus: 'paid',
			paymentDate: individualDate,
			paymentReference: PARTIAL_PAYMENT_REFERENCE,
		});
		expect(
			monthState.slips
				.filter((slip) => slip.id !== hourlySlip.id)
				.every((slip) => slip.paymentStatus === 'pending')
		).toBe(true);

		// Regular individual payment is forbidden for the deputation slip
		// (#520): refused by code through the direct API, still pending
		// with no payment evidence, and no payment audit recorded.
		if (deputationSlipId === null) {
			throw new Error('No deputation slip was generated.');
		}
		const depSlipId = deputationSlipId;
		const depIndividual = await putSlipPayment(page, {
			id: depSlipId,
			payment_status: 'paid',
			payment_date: monthEnd,
			payment_reference: 'E2E-DEP520-REGULAR',
		});
		expect(depIndividual.status).toBe(409);
		expect(depIndividual.body.code).toBe('payroll_deputation_slip');
		expect(depIndividual.body.error).toContain('deputation');
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(storedSlipOf(monthState.slips, deputationEmployeeId)).toMatchObject({
			paymentStatus: 'pending',
			paymentDate: null,
			paymentReference: null,
		});
		expect(
			monthState.audits.filter(
				(audit) =>
					audit.entityType === 'payroll_slip' &&
					audit.entityId === depSlipId &&
					audit.action === 'update'
			)
		).toHaveLength(0);

		// The month is not paid while any slip is pending, the ordinary
		// operator gets no reopen control, and the API refuses reopen
		// before payment state is even considered (super-admin only).
		await page.goto('/admin/payroll');
		const partialSlipsRead = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/payroll/slips' &&
				new URL(response.url()).searchParams.get('month') === month
		);
		await page.getByLabel('Month:', { exact: true }).fill(fixture.monthSlug);
		expect((await partialSlipsRead).ok()).toBe(true);
		const header = page.getByRole('heading', { name: /^Payroll Run/ });
		await expect(header.getByText('Finalized', { exact: true })).toBeVisible();
		await expect(header.getByText('Paid', { exact: true })).toHaveCount(0);
		await expect(
			page.getByRole('button', { name: 'Reopen', exact: true })
		).toHaveCount(0);
		const reopenPartial = await postReopen(page, month);
		expect(reopenPartial.status).toBe(403);
		expect(reopenPartial.body.error).toContain('super-admin');

		// The month-end batch must preserve the earlier payment and its audit.
		const bulk = await postMarkPaid(page, {
			month,
			payment_date: monthEnd,
		});
		expect(bulk.status).toBe(200);
		expect(bulk.body.data).toMatchObject({
			updated: 2,
			already_paid: 1,
			total_slips: 4,
			is_paid: false,
			deputation_skipped: 1,
		});
		expect(bulk.body.message).toContain('deputation');
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.run?.status).toBe('finalized');
		// The regular batch pays every regular slip and skips deputation:
		// the deputation slip stays the month's one pending slip.
		for (const slip of monthState.slips) {
			if (slip.id === depSlipId) {
				expect(slip).toMatchObject({
					paymentStatus: 'pending',
					paymentDate: null,
					paymentReference: null,
				});
			} else {
				expect(slip).toMatchObject({
					paymentStatus: 'paid',
					paymentDate: slip.id === hourlySlip.id ? individualDate : monthEnd,
				});
			}
		}
		expect(
			monthState.slips.find((slip) => slip.id === hourlySlip.id)
				?.paymentReference
		).toBe(PARTIAL_PAYMENT_REFERENCE);
		for (const slipId of monthState.slips
			.filter((slip) => slip.id !== depSlipId)
			.map((slip) => slip.id)) {
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === slipId &&
						audit.action === 'update'
				)
			).toHaveLength(1);
		}
		expect(
			monthState.audits.filter(
				(audit) =>
					audit.entityType === 'payroll_slip' &&
					audit.entityId === depSlipId &&
					audit.action === 'update'
			)
		).toHaveLength(0);
		// The bulk payment ran through the API, so reload before reading
		// the derived header state back off the page.
		await page.goto('/admin/payroll');
		const paidSlipsRead = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/payroll/slips' &&
				new URL(response.url()).searchParams.get('month') === month
		);
		await page.getByLabel('Month:', { exact: true }).fill(fixture.monthSlug);
		expect((await paidSlipsRead).ok()).toBe(true);
		// Whole-run truth: not Paid while the deputation slip awaits its
		// separate payout, and the overview says regular payment is done.
		await expect(header.getByText('Finalized', { exact: true })).toBeVisible();
		await expect(header.getByText('Paid', { exact: true })).toHaveCount(0);
		await page.getByRole('tab', { name: 'Overview', exact: true }).click();
		await expect(
			page.getByText('Regular payment complete.', { exact: true })
		).toBeVisible();
		await expect(
			page.getByText(
				/deputation pay awaits separate payment after client receipt/
			)
		).toBeVisible();

		// After any payment the lock holds: repeat bulk payment changes
		// nothing (and audits nothing), generation and finalization are
		// refused, and reopen stays super-admin-only.
		const repeatBulk = await postMarkPaid(page, {
			month,
			payment_date: monthEnd,
		});
		expect(repeatBulk.status).toBe(200);
		expect(repeatBulk.body.data).toMatchObject({
			updated: 0,
			already_paid: 3,
			total_slips: 4,
			is_paid: false,
			deputation_skipped: 1,
		});
		const lockedGenerate = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month,
		});
		expect(lockedGenerate.status).toBe(409);
		expect(lockedGenerate.body.error).toContain('month is locked');
		expect((await postFinalize(page, month)).status).toBe(409);
		const reopenPaid = await postReopen(page, month);
		expect(reopenPaid.status).toBe(403);
		expect(reopenPaid.body.error).toContain('super-admin');

		// #522 tail: monthly client billing closes at the independent
		// client rate, Finance records the full receipt, and only then
		// does HR's acknowledged payout pay the deputation slip. This
		// runs before the agreement-edit section below reprices inputs.
		if (finance === null || deputationSlipId === null) {
			throw new Error('Deputation payout setup did not finish.');
		}
		const depFinance: JourneyUser = finance;
		const workYear = Number(fixture.monthSlug.slice(0, 4));
		const workMonth = Number(fixture.monthSlug.slice(5, 7));
		const wrongMonthSlug = shiftMonthSlug(fixture.monthSlug, -1);
		const receiptDate = `${shiftMonthSlug(fixture.monthSlug, 1)}-10`;
		const payoutDate = `${shiftMonthSlug(fixture.monthSlug, 1)}-15`;
		const financeContext = await browser.newContext();
		try {
			const financePage = await financeContext.newPage();
			await signInThroughUi(financePage, depFinance);

			// Finance reads the close-ready statement: 37.5 confirmed
			// hours at the staff-set 400 client rate, against the 250
			// wage — client amount and margin independent of pay.
			const billingBefore = await getBilling(
				financePage,
				depProjectId,
				fixture.monthSlug
			);
			expect(billingBefore.status).toBe(200);
			expect(billingRowOf(billingBefore.body, depDeploymentId)).toMatchObject({
				deployment_id: depDeploymentId,
				employee_id: deputationEmployeeId,
				hours: DEPUTATION_CONFIRMED_HOURS,
				state: 'confirmed',
				report_id: reportId,
				client_rate: CLIENT_RATE,
				client_amount: CLIENT_AMOUNT,
				rate_effective_month: fixture.monthSlug,
				wage_rate: DEPUTATION_HOURLY_WAGE,
				employee_cost: DEPUTATION_NET_PAY,
				margin: CLIENT_MARGIN,
			});
			expect(billingBefore.body.data?.close).toMatchObject({
				closed: false,
				can_close: true,
				blockers: [],
				total_hours: DEPUTATION_CONFIRMED_HOURS,
				total_client_amount: CLIENT_AMOUNT,
				row_count: 1,
			});
			expect(billingBefore.body.data?.permissions).toMatchObject({
				edit_rates: true,
				close: true,
			});

			// Finance closes the month; the close freezes the figures.
			const closedBilling = await postBillingOperation(
				financePage,
				depProjectId,
				{
					operation: 'close',
					month: fixture.monthSlug,
				}
			);
			expect(closedBilling.status).toBe(200);
			expect(closedBilling.body.data?.close).toMatchObject({
				closed: true,
				closed_by: depFinance.userId,
				total_hours: DEPUTATION_CONFIRMED_HOURS,
				total_client_amount: CLIENT_AMOUNT,
				row_count: 1,
			});
			expect(closedBilling.body.data?.close?.closed_at).toBeTruthy();
			expect(billingRowOf(closedBilling.body, depDeploymentId)).toMatchObject({
				client_rate: CLIENT_RATE,
				client_amount: CLIENT_AMOUNT,
				wage_rate: DEPUTATION_HOURLY_WAGE,
				employee_cost: DEPUTATION_NET_PAY,
				margin: CLIENT_MARGIN,
			});

			// Independent DB evidence: one frozen close line priced from
			// the confirmed report at the independent client rate.
			const [closeRows] = await db.execute<RowDataPacket[]>(
				`SELECT id, closed_by FROM client_billing_closes
          WHERE project_id = ? AND work_year = ? AND work_month = ?`,
				[depProjectId, workYear, workMonth]
			);
			expect(closeRows).toHaveLength(1);
			expect(Number(closeRows[0]?.closed_by)).toBe(depFinance.userId);
			const billingCloseId = Number(closeRows[0]?.id);
			expect(billingCloseId).toBeGreaterThan(0);
			const [closeLineRows] = await db.execute<RowDataPacket[]>(
				`SELECT hours, client_rate, client_amount, wage_rate,
            employee_cost, margin, report_id, report_revision,
            report_fingerprint
          FROM client_billing_close_lines
          WHERE close_id = ? AND deployment_id = ?`,
				[billingCloseId, depDeploymentId]
			);
			expect(closeLineRows).toHaveLength(1);
			expect(closeLineRows[0]).toMatchObject({
				report_id: reportId,
				report_revision: 1,
				report_fingerprint: confirmedFingerprint,
			});
			expect(Number(closeLineRows[0]?.hours)).toBe(DEPUTATION_CONFIRMED_HOURS);
			expect(Number(closeLineRows[0]?.client_rate)).toBe(CLIENT_RATE);
			expect(Number(closeLineRows[0]?.client_amount)).toBe(CLIENT_AMOUNT);
			expect(Number(closeLineRows[0]?.wage_rate)).toBe(DEPUTATION_HOURLY_WAGE);
			expect(Number(closeLineRows[0]?.employee_cost)).toBe(DEPUTATION_NET_PAY);
			expect(Number(closeLineRows[0]?.margin)).toBe(CLIENT_MARGIN);

			// Wrong month: Finance can record that month's receipt
			// independently (receipt needs no billing close), but it
			// releases nothing for the correct month's slip.
			const wrongReceipt = await getReceipt(
				financePage,
				depProjectId,
				wrongMonthSlug
			);
			expect(wrongReceipt.status).toBe(200);
			expect(wrongReceipt.body.data).toMatchObject({
				month: wrongMonthSlug,
				receipt_date: null,
				reference: null,
				recorded_by: null,
				recorded_at: null,
			});
			const wrongReceiptPost = await postReceipt(financePage, depProjectId, {
				month: wrongMonthSlug,
				receipt_date: receiptDate,
				reference: RECEIPT_REFERENCE,
			});
			expect(wrongReceiptPost.status).toBe(200);
			expect(wrongReceiptPost.body.data).toMatchObject({
				month: wrongMonthSlug,
				receipt_date: receiptDate,
				reference: RECEIPT_REFERENCE,
				project_id: depProjectId,
				recorded_by: depFinance.userId,
			});
			// The wrong-month receipt does not release the correct month:
			// its slip still awaits its own exact project/month receipt.
			const wrongReceiptView = await getDeputationPayout(page, month);
			expect(wrongReceiptView.status).toBe(200);
			expect(wrongReceiptView.body.data?.eligible).toEqual([]);
			expect(wrongReceiptView.body.data?.awaiting_receipt).toEqual([
				expect.objectContaining({ id: depSlipId }),
			]);
			const wrongPayoutView = await getDeputationPayout(
				page,
				`${wrongMonthSlug}-01`
			);
			expect(wrongPayoutView.status).toBe(200);
			expect(wrongPayoutView.body.data).toMatchObject({
				eligible: [],
				awaiting_receipt: [],
				paid_count: 0,
			});
			const wrongPayout = await postDeputationPayout(page, {
				month: `${wrongMonthSlug}-01`,
				payment_date: payoutDate,
				payment_reference: PAYOUT_REFERENCE,
				acknowledged: true,
				slip_ids: [depSlipId],
			});
			expect(wrongPayout.status).toBe(404);
			expect(wrongPayout.body.code).toBe('payroll_run_not_found');

			// Correct month, still no receipt: the slip awaits receipt,
			// payout is refused as stale, and regular payment unchanged
			// still pays nothing deputation. Nothing is marked paid.
			const noReceipt = await getReceipt(
				financePage,
				depProjectId,
				fixture.monthSlug
			);
			expect(noReceipt.body.data).toMatchObject({
				month: fixture.monthSlug,
				receipt_date: null,
				reference: null,
			});
			const awaitingView = await getDeputationPayout(page, month);
			expect(awaitingView.status).toBe(200);
			expect(awaitingView.body.data?.eligible).toEqual([]);
			expect(awaitingView.body.data?.awaiting_receipt).toEqual([
				expect.objectContaining({
					id: depSlipId,
					name: deputationName,
					employee_code: deputationEmployee.code,
					net_pay: DEPUTATION_NET_PAY,
				}),
			]);
			expect(awaitingView.body.data?.paid_count).toBe(0);
			const earlyPayout = await postDeputationPayout(page, {
				month,
				payment_date: payoutDate,
				payment_reference: PAYOUT_REFERENCE,
				acknowledged: true,
				slip_ids: [depSlipId],
			});
			expect(earlyPayout.status).toBe(409);
			expect(earlyPayout.body.code).toBe('deputation_payout_stale');
			const regularAgain = await postMarkPaid(page, {
				month,
				payment_date: monthEnd,
			});
			expect(regularAgain.status).toBe(200);
			expect(regularAgain.body.data).toMatchObject({
				updated: 0,
				already_paid: 3,
				is_paid: false,
				deputation_skipped: 1,
			});
			monthState = await readPayrollMonthState(db, {
				runId: fixture.runId,
				employeeIds,
				month,
			});
			expect(
				storedSlipOf(monthState.slips, deputationEmployeeId)
			).toMatchObject({
				paymentStatus: 'pending',
				paymentDate: null,
				paymentReference: null,
			});
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === depSlipId &&
						audit.action === 'update'
				)
			).toHaveLength(0);

			// Finance records the full receipt; an exact retry returns
			// the original recording. The receipt never pays the slip.
			const receipt = await postReceipt(financePage, depProjectId, {
				month: fixture.monthSlug,
				receipt_date: receiptDate,
				reference: RECEIPT_REFERENCE,
			});
			expect(receipt.status).toBe(200);
			expect(receipt.body.data).toMatchObject({
				month: fixture.monthSlug,
				receipt_date: receiptDate,
				reference: RECEIPT_REFERENCE,
				project_id: depProjectId,
				recorded_by: depFinance.userId,
			});
			expect(receipt.body.data?.recorded_at).toBeTruthy();
			const receiptRetry = await postReceipt(financePage, depProjectId, {
				month: fixture.monthSlug,
				receipt_date: receiptDate,
				reference: RECEIPT_REFERENCE,
			});
			expect(receiptRetry.status).toBe(200);
			expect(receiptRetry.body.data?.recorded_by).toBe(depFinance.userId);
			expect(receiptRetry.body.data?.recorded_at).toBe(
				receipt.body.data?.recorded_at
			);

			// Independent DB evidence of the recorded receipt.
			const [receiptRows] = await db.execute<RowDataPacket[]>(
				`SELECT receipt_date, reference, recorded_by, recorded_at
          FROM client_payment_receipts
          WHERE project_id = ? AND work_year = ? AND work_month = ?
            AND isDelete = 0`,
				[depProjectId, workYear, workMonth]
			);
			expect(receiptRows).toHaveLength(1);
			expect(String(receiptRows[0]?.receipt_date).slice(0, 10)).toBe(
				receiptDate
			);
			expect(receiptRows[0]?.reference).toBe(RECEIPT_REFERENCE);
			expect(Number(receiptRows[0]?.recorded_by)).toBe(depFinance.userId);
			expect(receiptRows[0]?.recorded_at).toBeTruthy();

			// Receipt releases eligibility only: still pending, regular
			// individual payment still refused, no payment audit yet.
			monthState = await readPayrollMonthState(db, {
				runId: fixture.runId,
				employeeIds,
				month,
			});
			expect(
				storedSlipOf(monthState.slips, deputationEmployeeId)
			).toMatchObject({
				paymentStatus: 'pending',
				paymentDate: null,
				paymentReference: null,
			});
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === depSlipId &&
						audit.action === 'update'
				)
			).toHaveLength(0);
			const depRegularAfterReceipt = await putSlipPayment(page, {
				id: depSlipId,
				payment_status: 'paid',
				payment_date: payoutDate,
				payment_reference: 'E2E-DEP522-REGULAR',
			});
			expect(depRegularAfterReceipt.status).toBe(409);
			expect(depRegularAfterReceipt.body.code).toBe('payroll_deputation_slip');
			const eligibleView = await getDeputationPayout(page, month);
			expect(eligibleView.status).toBe(200);
			expect(eligibleView.body.data?.eligible).toEqual([
				expect.objectContaining({
					id: depSlipId,
					name: deputationName,
					employee_code: deputationEmployee.code,
					net_pay: DEPUTATION_NET_PAY,
				}),
			]);
			expect(eligibleView.body.data?.awaiting_receipt).toEqual([]);
			expect(eligibleView.body.data?.paid_count).toBe(0);

			// The acknowledgement gate: eligible but unacknowledged is
			// refused before anything is recorded.
			const unacknowledged = await postDeputationPayout(page, {
				month,
				payment_date: payoutDate,
				payment_reference: PAYOUT_REFERENCE,
				acknowledged: false,
				slip_ids: [depSlipId],
			});
			expect(unacknowledged.status).toBe(400);
			expect(unacknowledged.body.code).toBe('acknowledgement_required');

			// The proxy's API budget is per session (120/min), and this
			// operator session has spent it on the journey above: the
			// Accounting & Payment mount fires its reads in one burst,
			// and the payout read came back 429. A fresh sign-in as the
			// same operator gives the payout confirmation its own
			// budget (the salary-profile journey's refresh pattern);
			// the real limiter stays enabled.
			await page.context().clearCookies();
			await signInAsGenerationOperator(page, fixture);

			// HR acknowledges and records through Accounting & Payment:
			// the eligible list, the date/reference, the confirmation
			// checkbox, then the record action — receipt alone posted
			// nothing.
			// Deep-link straight to the month's Accounting & Payment view
			// (`?month=YYYY-MM` is the period picker's URL shape) instead
			// of filling the month after mount and racing the slips read.
			const payoutListsRead = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname ===
						'/api/payroll/runs/deputation-payout' &&
					new URL(response.url()).searchParams.get('month') ===
						`${fixture.monthSlug}-01`
			);
			await page.goto(
				`/admin/payroll?month=${fixture.monthSlug}&stream=payroll&view=accounting`
			);
			expect((await payoutListsRead).ok()).toBe(true);
			const payoutSection = page.getByRole('region', {
				name: 'Deputation payout',
				exact: true,
			});
			await expect(
				payoutSection.getByRole('heading', {
					name: 'Deputation payout',
					exact: true,
				})
			).toBeVisible();
			await expect(
				payoutSection.getByText('Eligible for payout', { exact: true })
			).toBeVisible();
			await expect(payoutSection).toContainText(deputationName);
			await expect(payoutSection).toContainText(
				currencyLabel(DEPUTATION_NET_PAY)
			);
			await expect(
				payoutSection.getByText('Awaiting client receipt', { exact: true })
			).toHaveCount(0);
			await payoutSection
				.getByRole('button', { name: 'Pay deputation payout', exact: true })
				.click();
			const payoutDialog = page.getByRole('dialog');
			await expect(
				payoutDialog.getByRole('heading', {
					name: 'Deputation payout',
					exact: true,
				})
			).toBeVisible();
			await payoutDialog
				.getByLabel('Payment date', { exact: true })
				.fill(payoutDate);
			await payoutDialog
				.getByLabel('Payment reference (optional)', { exact: true })
				.fill(PAYOUT_REFERENCE);
			await payoutDialog.getByRole('checkbox').check();
			await payoutDialog
				.getByRole('button', { name: 'Record deputation payout', exact: true })
				.click();
			await expect(
				page.getByText(/Recorded deputation payout for 1 slip/)
			).toBeVisible();
			await expect(
				payoutSection.getByRole('button', {
					name: 'Pay deputation payout',
					exact: true,
				})
			).toHaveCount(0);

			// Independent DB evidence: the recorded date and reference
			// land on the deputation slip alone — regular slips keep
			// their dates, references and single audits — with exactly
			// one payout audit for the deputation slip.
			monthState = await readPayrollMonthState(db, {
				runId: fixture.runId,
				employeeIds,
				month,
			});
			for (const slip of monthState.slips) {
				if (slip.id === depSlipId) {
					expect(slip).toMatchObject({
						paymentStatus: 'paid',
						paymentDate: payoutDate,
						paymentReference: PAYOUT_REFERENCE,
					});
				} else if (slip.id === hourlySlip.id) {
					expect(slip).toMatchObject({
						paymentStatus: 'paid',
						paymentDate: individualDate,
						paymentReference: PARTIAL_PAYMENT_REFERENCE,
					});
				} else {
					expect(slip).toMatchObject({
						paymentStatus: 'paid',
						paymentDate: monthEnd,
						paymentReference: null,
					});
				}
			}
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === depSlipId &&
						audit.action === 'update'
				)
			).toHaveLength(1);
			for (const slipId of monthState.slips
				.filter((slip) => slip.id !== depSlipId)
				.map((slip) => slip.id)) {
				expect(
					monthState.audits.filter(
						(audit) =>
							audit.entityType === 'payroll_slip' &&
							audit.entityId === slipId &&
							audit.action === 'update'
					)
				).toHaveLength(1);
			}

			// A repeat submission is idempotent (preserved evidence, no
			// new audit); a changed scope conflicts; the lists settle.
			const repeatPayout = await postDeputationPayout(page, {
				month,
				payment_date: payoutDate,
				payment_reference: PAYOUT_REFERENCE,
				acknowledged: true,
				slip_ids: [depSlipId],
			});
			expect(repeatPayout.status).toBe(200);
			expect(repeatPayout.body.data).toMatchObject({
				updated: 0,
				already_paid: 1,
				paid_count: 1,
			});
			const conflictPayout = await postDeputationPayout(page, {
				month,
				payment_date: payoutDate,
				acknowledged: true,
				slip_ids: [depSlipId, hourlySlip.id],
			});
			expect(conflictPayout.status).toBe(409);
			expect(conflictPayout.body.code).toBe('deputation_payout_stale');
			monthState = await readPayrollMonthState(db, {
				runId: fixture.runId,
				employeeIds,
				month,
			});
			expect(
				storedSlipOf(monthState.slips, deputationEmployeeId)
			).toMatchObject({
				paymentStatus: 'paid',
				paymentDate: payoutDate,
				paymentReference: PAYOUT_REFERENCE,
			});
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === depSlipId &&
						audit.action === 'update'
				)
			).toHaveLength(1);
			const paidView = await getDeputationPayout(page, month);
			expect(paidView.body.data).toMatchObject({
				eligible: [],
				awaiting_receipt: [],
				paid_count: 1,
			});

			// The whole run now reads Paid.
			await page.goto(
				`/admin/payroll?month=${fixture.monthSlug}&stream=payroll&view=accounting`
			);
			await expect(header.getByText('Paid', { exact: true })).toBeVisible();
		} finally {
			await financeContext.close();
		}

		// Historical snapshots survive later agreement edits (ADR-0009):
		// repricing inputs change, recorded slips and roster do not.
		await setMonthlyEarnings(db, fixture.monthly.profileId, 99_999);
		state = await readPayrollGenerationState(db, fixture);
		const monthlyAfterEdit = slipOf(state.slips, fixture.monthly.id);
		expect(monthlyAfterEdit.netPay).toBe(monthlyNet);
		expect(monthlyAfterEdit.calculationSnapshot).toEqual(
			monthlySnapshotAtGeneration
		);
		const officeAfterEdit = slipOf(state.slips, fixture.ctcOnly.id);
		expect(officeAfterEdit).toMatchObject({
			salaryType: 'contract',
			netPay: OFFICE_COVERED_EARNINGS,
		});
		expect(officeAfterEdit.calculationSnapshot).toEqual(
			officeSnapshotAtGeneration
		);
		expect(slipOf(state.slips, fixture.hourly.id).calculationSnapshot).toEqual(
			hourlySnapshotAtGeneration
		);
		// The deputation stamp freezes the same way: repricing inputs change
		// (the dated hourly wage), the recorded slip and stamp do not.
		await db.execute(
			`UPDATE employee_salary_profile SET hourly_wage = 999 WHERE id = ?`,
			[deputationEmployee.profileId]
		);
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.rosters).toHaveLength(1);
		expect(
			monthState.audits.filter(
				(audit) =>
					audit.entityType === 'payroll_run' && audit.action === 'finalize'
			)
		).toHaveLength(1);
		expect(
			monthState.audits.filter((audit) => audit.action === 'reopen')
		).toHaveLength(0);
		const deputationAfterEdit = storedSlipOf(
			monthState.slips,
			deputationEmployeeId
		);
		expect(deputationAfterEdit).toMatchObject({
			paymentStatus: 'paid',
			paymentDate: payoutDate,
			paymentReference: PAYOUT_REFERENCE,
			netPay: DEPUTATION_NET_PAY,
		});
		expect(deputationAfterEdit.calculationSnapshot).toEqual(
			deputationSnapshotAtGeneration
		);
	} finally {
		await cleanupDeputationSuite({
			connection: db,
			deploymentId,
			projectId: projectFixture ? projectFixture.projectId : null,
			project: projectFixture,
			deputationEmployee,
			confirmer,
			finance,
		});
		await fixture.dispose();
	}
});
