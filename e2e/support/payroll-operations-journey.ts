/**
 * Typed assertions for the payroll-operations journeys (#510).
 *
 * The independent database read returns each seeded slip's recorded money
 * columns plus its version-1 `calculation_snapshot`. These helpers keep the
 * three run/payslip specs proving the same authored fixture sentinels —
 * the columns and the snapshot must agree with the authored money, and the
 * snapshot must carry the seeded time evidence — without pinning the
 * production-computed per-day fingerprints to literal hashes.
 */
import { expect, type Page } from '@playwright/test';
import {
	PAYROLL_OPERATIONS_MONEY,
	type PayrollStoredSlipState,
	type PayrollStoredUse,
} from '../fixtures/payroll-operations.ts';

/** The fixture fields the authored slip and snapshot assertions read. */
export interface AuthoredPayrollFixtureShape {
	slip: { id: number };
	employee: { employeeId: number; salaryProfileId: number };
	run: { month: string; monthEnd: string };
}

interface SnapshotTimeDay {
	date?: unknown;
	source?: unknown;
	minutes?: unknown;
	candidate_minutes?: unknown;
	confirmation_state?: unknown;
	blocker_code?: unknown;
	input_fingerprint?: unknown;
}

interface SnapshotTimeEvidence {
	fingerprint?: unknown;
	days?: unknown;
}

const SNAPSHOT_KEYS = [
	'adjustments',
	'allowances',
	'deductions',
	'earnings',
	'employee_id',
	'employer_contributions',
	'employment',
	'income_tax',
	'month',
	'monthly_preview',
	'overtime_preview',
	'pay_basis',
	'pay_terms',
	'recoveries',
	'salary_profile',
	'statutory',
	'statutory_evidence',
	'time_evidence',
	'totals',
	'version',
] as const;

const TIME_DAY_KEYS = [
	'blocker_code',
	'candidate_minutes',
	'confirmation_state',
	'date',
	'input_fingerprint',
	'minutes',
	'source',
] as const;

function expectedMonthDates(month: string, monthEnd: string): string[] {
	const [year, monthNumber] = month.split('-').map(Number);
	const lastDay = Number(monthEnd.split('-')[2]);
	const dates: string[] = [];
	for (let day = 1; day <= lastDay; day += 1) {
		dates.push(
			`${year}-${String(monthNumber).padStart(2, '0')}-${String(day).padStart(2, '0')}`
		);
	}
	return dates;
}

/**
 * The one stored slip must keep the authored money columns, the expected
 * payment state and a complete version-1 calculation snapshot whose terms,
 * statutory money, earnings, deductions and totals mirror those columns.
 * The time evidence must cover every day of the fixture month from the
 * seeded project-time evidence.
 */
export function expectStoredSlipsMatchAuthoredFixture(
	slips: readonly PayrollStoredSlipState[],
	fixture: AuthoredPayrollFixtureShape,
	payment: { paymentStatus: string; paymentDate: string | null }
): void {
	const money = PAYROLL_OPERATIONS_MONEY;
	expect(slips).toHaveLength(1);
	const slip = slips[0];
	const { calculationSnapshot, ...columns } = slip;
	expect([columns]).toEqual([
		{
			id: fixture.slip.id,
			employeeId: fixture.employee.employeeId,
			month: fixture.run.month,
			paymentStatus: payment.paymentStatus,
			paymentDate: payment.paymentDate,
			paymentReference: null,
			totalEarnings: money.totalEarnings,
			totalDeductions: money.totalDeductions,
			netPay: money.netPay,
			employerCost: money.employerCost,
		},
	]);

	expect(calculationSnapshot).not.toBeNull();
	const snapshot = calculationSnapshot ?? {};
	expect(Object.keys(snapshot).sort()).toEqual([...SNAPSHOT_KEYS]);
	expect(snapshot).toMatchObject({
		version: 1,
		month: fixture.run.month,
		employee_id: fixture.employee.employeeId,
		pay_basis: 'monthly',
		salary_profile: {
			id: fixture.employee.salaryProfileId,
			source: 'employee_salary_profile',
			effective_from: fixture.run.month,
			effective_to: fixture.run.monthEnd,
		},
		pay_terms: {
			pay_basis: 'monthly',
			monthly_earnings: money.monthlyEarnings,
			hourly_wage: null,
			overtime_rate: money.overtimeRate,
			legacy: false,
			complete: true,
			missing_fields: [],
			conflicting_fields: [],
		},
		employment: {
			start: fixture.run.month,
			end: null,
			clip_start: fixture.run.month,
			clip_end: fixture.run.monthEnd,
		},
		monthly_preview: null,
		overtime_preview: null,
		allowances: [],
		recoveries: [],
		statutory: {
			pf_employee: money.pfEmployee,
			esic_employee: money.esicEmployee,
			pt: money.pt,
			mlwf: money.mlwf,
			retention: money.retention,
			lwf: money.lwf,
			pf_employer: money.pfEmployer,
			esic_employer: money.esicEmployer,
			mlwf_employer: money.mlwfEmployer,
			insurance: money.insurance,
			gratuity: money.gratuity,
			pf_admin: money.pfAdmin,
			edli: money.edli,
		},
		income_tax: {
			tds: money.tds,
			tds_percentage: 0,
			method: 'percentage',
		},
		adjustments: [],
		earnings: {
			monthly_earnings_prorated: money.monthlyEarnings,
			hourly_regular_amount: null,
			hourly_overtime_amount: null,
			hourly_total_amount: null,
			overtime_amount: 0,
			bonus: money.bonus,
			incentive: money.incentive,
			other_allowances: money.otherAllowances,
		},
		deductions: {
			pf_employee: money.pfEmployee,
			esic_employee: money.esicEmployee,
			pt: money.pt,
			mlwf: money.mlwf,
			retention: money.retention,
			lwf: money.lwf,
			tds: money.tds,
			other_deductions: money.otherDeductions,
			loan_recovery: 0,
			advance_deduction: 0,
			total_deductions: money.totalDeductions,
		},
		employer_contributions: {
			pf_employer: money.pfEmployer,
			esic_employer: money.esicEmployer,
			mlwf_employer: money.mlwfEmployer,
			insurance: money.insurance,
			gratuity: money.gratuity,
			pf_admin: money.pfAdmin,
			edli: money.edli,
			total_employer_contributions: money.totalEmployerContributions,
		},
		totals: {
			gross: money.totalEarnings,
			total_earnings: money.totalEarnings,
			total_deductions: money.totalDeductions,
			net_pay: money.netPay,
			total_employer_contributions: money.totalEmployerContributions,
			employer_cost: money.employerCost,
			adjustment_amount: 0,
		},
	});

	// Current-evidence fingerprints (#511/#512): the snapshot must carry the
	// production fingerprints of the recorded statutory evidence and income
	// tax evidence, or readiness/finalize would flag the draft stale.
	const statutoryEvidence = snapshot.statutory_evidence as
		| { fingerprint?: unknown }
		| undefined;
	expect(statutoryEvidence?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	const incomeTax = snapshot.income_tax as
		| { evidence_fingerprint?: unknown }
		| undefined;
	expect(incomeTax?.evidence_fingerprint).toMatch(/^[0-9a-f]{64}$/);

	const evidence = snapshot.time_evidence as SnapshotTimeEvidence | undefined;
	expect(evidence?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	const days = (evidence?.days ?? []) as SnapshotTimeDay[];
	expect(days.map((day) => day.date)).toEqual(
		expectedMonthDates(fixture.run.month, fixture.run.monthEnd)
	);
	let projectDays = 0;
	for (const day of days) {
		expect(Object.keys(day).sort()).toEqual([...TIME_DAY_KEYS]);
		expect(day.candidate_minutes).toBeNull();
		expect(day.confirmation_state).toBe('none');
		expect(day.blocker_code).toBeNull();
		expect(day.input_fingerprint).toMatch(/^[0-9a-f]{32}$/);
		const isProjectDay = day.source === 'project' && day.minutes === 480;
		const isNonWorkingDay = day.source === 'non_working' && day.minutes === 0;
		expect(isProjectDay || isNonWorkingDay).toBe(true);
		if (isProjectDay) projectDays += 1;
	}
	expect(projectDays).toBeGreaterThan(0);
}

/**
 * Exactly one durable salary use per Employee for the month, recorded at
 * generation with that Employee's exact agreement. Finalization records
 * the same employee/month/agreement identity, and the use table's unique
 * key excludes evidence, so publishing keeps the first generation row
 * instead of adding a second `payroll_finalization` row. One use per
 * Employee is therefore the exactly-once proof for blocked, concurrent
 * and repeat finalize attempts alike.
 */
export function expectOnePayrollUsePerEmployee(
	uses: readonly PayrollStoredUse[],
	employees: readonly { employeeId: number; profileId: number }[],
	month: string
): void {
	expect(uses).toHaveLength(employees.length);
	for (const employee of employees) {
		const own = uses.filter((use) => use.employeeId === employee.employeeId);
		expect(own).toHaveLength(1);
		expect(own[0]).toMatchObject({
			month,
			agreementId: employee.profileId,
			agreementSource: 'employee_salary_profile',
			evidence: 'payroll_generation',
		});
	}
}

/* ── run lifecycle requests (#514) ─────────────────────────────────── */

/** Response body of the run lifecycle routes (finalize, mark-paid, reopen). */
export interface PayrollLifecycleBody {
	success: boolean;
	message?: string;
	error?: string;
	code?: string;
	data?: {
		updated?: number;
		already_paid?: number;
		total_slips?: number;
		is_paid?: boolean;
		[key: string]: unknown;
	};
	missing_employees?: Array<{ employee_id: number; name: string }>;
	employees_with_unpriced_salaries?: Array<{
		employee_id: number;
		reason: string;
	}>;
	paid_slips?: number;
	[key: string]: unknown;
}

export interface PayrollReadinessBody {
	success: boolean;
	data?: {
		readiness?: {
			can_finalize?: boolean;
			stale_employees?: Array<{
				employee_id: number;
				employee_name: string | null;
				reason: string;
			}>;
			unpriced_salary_count?: number;
			roster?: {
				blockers?: Array<{
					employee_id: number;
					employee_code: string;
					name: string;
					code: string;
					message: string;
				}>;
				stream_counts?: {
					payroll: number;
					contract: number;
					unresolved: number;
				};
			};
		};
	};
}

/*
 * Every evaluate callback below inlines the same body parse as the
 * generation journey: an empty or non-JSON body reads as a failed body
 * carrying the raw text, so the caller's status assertion names the real
 * HTTP result instead of a SyntaxError.
 */
async function postLifecycle(
	page: Page,
	path: string,
	body: Record<string, unknown>
): Promise<{ status: number; body: PayrollLifecycleBody }> {
	return page.evaluate(
		async (input: { path: string; payload: Record<string, unknown> }) => {
			const response = await fetch(input.path, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input.payload),
			});
			const text = await response.text();
			let parsed: PayrollLifecycleBody;
			try {
				parsed =
					text.trim() === ''
						? { success: false, error: 'Empty response body' }
						: (JSON.parse(text) as PayrollLifecycleBody);
			} catch {
				parsed = { success: false, error: text.slice(0, 500) };
			}
			return { status: response.status, body: parsed };
		},
		{ path, payload: body }
	);
}

/** POST /api/payroll/runs/finalize through the signed-in browser session. */
export async function postFinalize(
	page: Page,
	month: string
): Promise<{ status: number; body: PayrollLifecycleBody }> {
	return postLifecycle(page, '/api/payroll/runs/finalize', { month });
}

/** Fire two finalizations at once: exactly one may publish the month. */
export async function postFinalizeConcurrently(
	page: Page,
	month: string
): Promise<Array<{ status: number; body: PayrollLifecycleBody }>> {
	return page.evaluate(async (monthDate: string) => {
		const fire = () =>
			fetch('/api/payroll/runs/finalize', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ month: monthDate }),
			}).then(async (response) => {
				const text = await response.text();
				let parsed: PayrollLifecycleBody;
				try {
					parsed =
						text.trim() === ''
							? { success: false, error: 'Empty response body' }
							: (JSON.parse(text) as PayrollLifecycleBody);
				} catch {
					parsed = { success: false, error: text.slice(0, 500) };
				}
				return { status: response.status, body: parsed };
			});
		return Promise.all([fire(), fire()]);
	}, month);
}

/** POST /api/payroll/runs/mark-paid (dated bulk payment) for one month. */
export async function postMarkPaid(
	page: Page,
	body: { month: string; payment_date: string; payment_reference?: string }
): Promise<{ status: number; body: PayrollLifecycleBody }> {
	return postLifecycle(page, '/api/payroll/runs/mark-paid', { ...body });
}

/** POST /api/payroll/runs/reopen (super-admin only) for one month. */
export async function postReopen(
	page: Page,
	month: string
): Promise<{ status: number; body: PayrollLifecycleBody }> {
	return postLifecycle(page, '/api/payroll/runs/reopen', { month });
}

/**
 * PUT /api/payroll/slips through the signed-in browser session: the dated
 * individual payment the run page's payment recorder posts.
 */
export async function putSlipPayment(
	page: Page,
	body: {
		id: number;
		payment_status: string;
		payment_date?: string;
		payment_reference?: string;
	}
): Promise<{ status: number; body: PayrollLifecycleBody }> {
	return page.evaluate(
		async (payload: Record<string, unknown>) => {
			const response = await fetch('/api/payroll/slips', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			});
			const text = await response.text();
			let parsed: PayrollLifecycleBody;
			try {
				parsed =
					text.trim() === ''
						? { success: false, error: 'Empty response body' }
						: (JSON.parse(text) as PayrollLifecycleBody);
			} catch {
				parsed = { success: false, error: text.slice(0, 500) };
			}
			return { status: response.status, body: parsed };
		},
		{ ...body }
	);
}

/** GET the readiness contract (runs route) for one month. */
export async function readOperationsReadiness(
	page: Page,
	month: string
): Promise<PayrollReadinessBody> {
	return page.evaluate(async (monthDate: string) => {
		const response = await fetch(
			`/api/payroll/runs?month=${encodeURIComponent(monthDate)}`
		);
		const text = await response.text();
		if (text.trim() === '') return { success: false } as PayrollReadinessBody;
		try {
			return JSON.parse(text) as PayrollReadinessBody;
		} catch {
			return { success: false } as PayrollReadinessBody;
		}
	}, month);
}
