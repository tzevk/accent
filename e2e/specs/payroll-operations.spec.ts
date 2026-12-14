import { readFile } from 'node:fs/promises';
import type { Connection, RowDataPacket } from 'mysql2/promise';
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
import { readPayrollMonthState } from '../fixtures/payroll-operations.ts';
import { createJourneyUser } from '../fixtures/journey-user.ts';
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
// plus a read-only payroll actor in a separate browser context.
// Starting state: One draft month holding a monthly-basis, an hourly-basis
// and a CTC-only Employee (#510 generation fixture: explicit terms and
// statutory/tax evidence recorded, valid time for every working day).
// Action: Generate the whole month for real; prove readiness and finalize
// name the CTC-only blocker (`pay_basis_missing`) with no side effects;
// give that Employee explicit Office Contract monthly terms covering only
// the last ten calendar days — two of its working days recorded Absent and
// one logging overtime — and generate concurrently; publish with two
// concurrent finalizes; export; pay the hourly slip individually, then
// the month in bulk; retry writes after payment.
// Proof: Exactly one finalize publishes one frozen 3-member roster with
// allocations and exactly one recorded generation use per Employee — the
// use table's employee/month/agreement key makes the finalization
// recording a dedupe no-op, so loser/repeat/blocked attempts roll back
// with no duplicate roster, allocation, use or audit rows; the Office
// Contract member records exactly the agreed monthly amount prorated by
// its ten covered calendar days despite its recorded absences and
// overtime day, while the monthly and hourly members keep their
// full-month and regular-plus-overtime amounts; bulk PDF,
// Excel and every slip document carry the recorded regular/monthly
// earnings lines and nets; the partial payment sticks through the
// bulk payment (reference preserved, one audit per slip); every later
// generate/finalize/reopen/payment attempt is refused without changing
// the recorded slips or their snapshots, even after the agreement terms
// are edited afterwards (ADR-0008/0009 historical snapshots).
test('mixed roster publishes once, pays individually and in bulk, and stays locked (#514)', async ({
	page,
	browser,
	db,
	namespace,
}, testInfo) => {
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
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
		const employeeIds = [
			fixture.monthly.id,
			fixture.hourly.id,
			fixture.ctcOnly.id,
		];
		const monthlyNet = GENERATION_MONTHLY_EARNINGS;
		const hourlyNet =
			fixture.hourly.regularAmount + fixture.hourly.overtimeAmount;
		const totalNet = monthlyNet + hourlyNet + OFFICE_COVERED_EARNINGS;

		// Real whole-month generation: two explicit-terms drafts priced,
		// the CTC-only employee named and blocked (#510).
		const generated = await postGenerate(page, { month, all: true });
		expect(generated.status).toBe(200);
		expect(generated.body.results?.success).toBe(2);
		expect(generated.body.results?.failed).toBe(1);
		expect(generated.body.results?.failures?.[0]?.employee_id).toBe(
			fixture.ctcOnly.id
		);
		expect(generated.body.results?.failures?.[0]?.code).toBe(
			'pay_basis_missing'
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

		// Readiness names the blocker by employee and code; the generated
		// drafts themselves are current (no stale evidence under #511+).
		const blockedReadiness = await readOperationsReadiness(page, month);
		const blockedPanel = blockedReadiness.data?.readiness;
		expect(blockedPanel?.can_finalize).toBe(false);
		expect(blockedPanel?.stale_employees).toEqual([]);
		expect(blockedPanel?.roster?.stream_counts?.payroll).toBe(3);
		expect(blockedPanel?.roster?.blockers).toContainEqual(
			expect.objectContaining({
				employee_id: fixture.ctcOnly.id,
				code: 'pay_basis_missing',
			})
		);

		// Finalize under the run lock rechecks and refuses, naming the
		// blocker — and writes nothing (no roster, allocation or use).
		const blockedFinalize = await postFinalize(page, month);
		expect(blockedFinalize.status).toBe(409);
		expect(blockedFinalize.body.success).toBe(false);
		expect(blockedFinalize.body.error).toContain(fixture.ctcOnly.name);
		expect(
			blockedFinalize.body.employees_with_unpriced_salaries
		).toContainEqual(
			expect.objectContaining({
				employee_id: fixture.ctcOnly.id,
				reason: 'pay_basis_missing',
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
		for (const employeeId of employeeIds) {
			expect(state.useCountByEmployee.get(employeeId) ?? 0).toBe(1);
		}

		const readyPanel = (await readOperationsReadiness(page, month)).data
			?.readiness;
		expect(readyPanel?.can_finalize).toBe(true);
		expect(readyPanel?.stale_employees).toEqual([]);
		expect(readyPanel?.roster?.blockers).toEqual([]);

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
			totalEmployees: 3,
			totalGross: totalNet,
			totalDeductions: 0,
			totalNetPay: totalNet,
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
		expect(membersById.size).toBe(3);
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
		expect(monthState.allocations).toHaveLength(3);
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

		// Exports reconcile with the recorded slips before any payment.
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
			[fixture.ctcOnly, OFFICE_COVERED_EARNINGS],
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
			OFFICE_COVERED_EARNINGS,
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
			OFFICE_COVERED_EARNINGS,
			fixture.hourly.regularAmount,
			fixture.hourly.overtimeAmount,
		]) {
			expect(numericCells.has(amount)).toBe(true);
		}

		// HR slip documents show the stored earnings lines themselves:
		// hourly regular pay, and monthly earnings for the monthly-basis
		// Employees, each at the recorded amount (#509/#513 UI parity).
		for (const [slipId, label, amount] of [
			[hourlySlip.id, 'HOURLY REGULAR PAY', fixture.hourly.regularAmount],
			[monthlySlip.id, 'MONTHLY EARNINGS', monthlyNet],
			[officeSlip.id, 'MONTHLY EARNINGS', OFFICE_COVERED_EARNINGS],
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
			total_slips: 3,
			is_paid: true,
		});
		monthState = await readPayrollMonthState(db, {
			runId: fixture.runId,
			employeeIds,
			month,
		});
		expect(monthState.run?.status).toBe('finalized');
		for (const slip of monthState.slips) {
			expect(slip).toMatchObject({
				paymentStatus: 'paid',
				paymentDate: slip.id === hourlySlip.id ? individualDate : monthEnd,
			});
		}
		expect(
			monthState.slips.find((slip) => slip.id === hourlySlip.id)
				?.paymentReference
		).toBe(PARTIAL_PAYMENT_REFERENCE);
		for (const slipId of monthState.slips.map((slip) => slip.id)) {
			expect(
				monthState.audits.filter(
					(audit) =>
						audit.entityType === 'payroll_slip' &&
						audit.entityId === slipId &&
						audit.action === 'update'
				)
			).toHaveLength(1);
		}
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
		await expect(header.getByText('Paid', { exact: true })).toBeVisible();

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
			total_slips: 3,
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
	} finally {
		await fixture.dispose();
	}
});
