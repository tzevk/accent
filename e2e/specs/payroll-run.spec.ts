import { readFile } from 'node:fs/promises';
import { test, expect } from '../support/test.ts';
import type { Page } from '@playwright/test';
import ExcelJS from 'exceljs';
import { signInThroughUi } from '../support/auth.ts';
import {
	readPayrollRunState,
	seedPayrollRunFixture,
	type PayrollOperationsFixture,
} from '../fixtures/payroll-operations.ts';
import { expectStoredSlipsMatchAuthoredFixture } from '../support/payroll-operations-journey.ts';

// The owned Next dev server compiles routes on first visit; every assertion
// still waits for its observable result, this only bounds compilation time.
test.setTimeout(300_000);

const monthLabel = (month: string) =>
	new Intl.DateTimeFormat('en-IN', {
		month: 'long',
		year: 'numeric',
	}).format(new Date(month));

const dateLabel = (date: string) =>
	new Intl.DateTimeFormat('en-IN', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
	}).format(new Date(date));

const currencyLabel = (value: number) =>
	new Intl.NumberFormat('en-IN', {
		style: 'currency',
		currency: 'INR',
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	}).format(value);

const showTab = (page: Page, name: string) =>
	page.getByRole('tab', { name, exact: true }).click();

let fixture: PayrollOperationsFixture | null = null;

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

// Actor: Payroll operator with payroll:read from the admin reference role and payroll:update directly on the user, never a super-admin.
// Starting state: One owned draft Payroll Run month with one active Employee, a Salary Profile covering that month, and its recorded Payroll Slip; no saved roster.
// Action: Open the month on the Payroll Run dashboard and choose Finalize Payroll Run, accepting the confirmation that names the eligible count and totals.
// Proof: The header becomes Finalized, Generate is disabled, completeness switches from Live/Ready to Frozen, and the independent database read has a version-1 roster, frozen totals, salary use and employer-cost allocation for this Employee, with the slip's version-1 calculation snapshot still carrying the authored terms and totals.
test('finalizing an eligible draft month locks the saved employee roster', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedPayrollRunFixture(db, namespace, { status: 'draft' });
	const seeded = fixture;
	if (!seeded.operator)
		throw new Error('The run fixture must own an operator.');
	const operator = seeded.operator;
	const employee = seeded.employee;
	const run = seeded.run;
	const month = monthLabel(run.month);
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, operator);
	await page.goto('/admin/payroll');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();

	const runRead = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/runs' &&
			new URL(response.url()).searchParams.get('month') === run.month
	);
	const slipsRead = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/slips' &&
			new URL(response.url()).searchParams.get('month') === run.month
	);
	await page.getByLabel('Month:', { exact: true }).fill(run.monthSlug);
	expect((await runRead).ok()).toBe(true);
	expect((await slipsRead).ok()).toBe(true);

	const header = page.getByRole('heading', { name: /^Payroll Run/ });
	await expect(header.getByText('Draft', { exact: true })).toBeVisible();
	const completeness = page.getByRole('region', {
		name: 'Payroll completeness',
	});
	await expect(completeness.getByText('Live', { exact: true })).toBeVisible();
	// The authored snapshot carries current statutory/tax evidence
	// (#511/#512) and explicit pay terms (#514), so the seeded draft must
	// read as current and priced — otherwise `can_finalize` stays off and
	// the Ready state below never appears, with zero-count problem rows
	// omitted in favour of the single clear line.
	await expect(completeness.getByText('Ready', { exact: true })).toBeVisible();
	await expect(
		completeness.getByText('Ready to finalize', { exact: true })
	).toBeVisible();
	await expect(
		completeness.getByText('All checks clear.', { exact: true })
	).toBeVisible();
	await expect(completeness.getByText('Blocked', { exact: true })).toHaveCount(
		0
	);
	await expect(completeness.getByText(/missing slips?/)).toHaveCount(0);
	await expect(completeness.getByText(/missing profiles?/)).toHaveCount(0);
	await expect(completeness.getByText(/stale drafts?/)).toHaveCount(0);
	await expect(
		completeness.getByText('Eligible employees', { exact: true })
	).toHaveCount(0);
	await showTab(page, 'Employees');
	await expect(
		page
			.getByRole('region', { name: 'Company payroll sheet' })
			.getByRole('link', { name: employee.fullName, exact: true })
	).toBeVisible();
	const finalizeButton = page.getByRole('button', {
		name: 'Finalize Payroll Run',
		exact: true,
	});
	await expect(finalizeButton).toBeEnabled();

	await finalizeButton.click();
	const finalizeDialog = page.getByRole('dialog');
	await expect(finalizeDialog).toBeVisible();
	const dialogMessage = await finalizeDialog.innerText();
	const finalized = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/runs/finalize' &&
			response.request().method() === 'POST'
	);
	await finalizeDialog
		.getByRole('button', { name: 'Finalize Payroll Run', exact: true })
		.click();
	expect((await finalized).status()).toBe(200);

	expect(dialogMessage).toContain(`Finalize the Payroll Run for ${month}?`);
	expect(dialogMessage).toContain('Eligible employees: 1.00');
	expect(dialogMessage).toContain('Payroll Slips: 1.00');
	expect(dialogMessage).toContain(`Net Pay: ${currencyLabel(45_000)}`);
	await expect(
		page.getByText(`Payroll Run for ${month} finalized — 1 employees locked`, {
			exact: true,
		})
	).toBeVisible();
	await expect(header.getByText('Finalized', { exact: true })).toBeVisible();
	await expect(finalizeButton).toBeDisabled();
	await showTab(page, 'Overview');
	await expect(completeness.getByText('Frozen', { exact: true })).toBeVisible();
	await expect(
		completeness.getByText('Ready to finalize', { exact: true })
	).toHaveCount(0);
	await expect(
		completeness.getByRole('heading', { name: 'Payment', exact: true })
	).toBeVisible();
	await expect(
		completeness.getByText(
			`₹${currencyLabel(45_000)} unpaid · 1 employee pending`,
			{ exact: true }
		)
	).toBeVisible();

	const stored = await readPayrollRunState(db, seeded);
	expect(stored.run).toMatchObject({
		id: run.id,
		status: 'finalized',
		totalEmployees: 1,
		totalGross: 50_000,
		totalDeductions: 5_000,
		totalNetPay: 45_000,
		totalEmployerContribution: 0,
		finalizedBy: operator.userId,
	});
	expect(stored.run?.finalizedAt).not.toBeNull();
	expectStoredSlipsMatchAuthoredFixture(stored.slips, seeded, {
		paymentStatus: 'pending',
		paymentDate: null,
	});
	expect(stored.rosters).toEqual([
		{
			runId: run.id,
			month: run.month,
			version: 1,
			frozenBy: operator.userId,
			members: [
				{
					employee_id: employee.employeeId,
					employee_code: employee.employeeCode,
					name: employee.fullName,
					employment_start: run.month,
					employment_end: null,
					profile_date: run.month,
					profile_source: 'employee_salary_profile',
					profile_id: employee.salaryProfileId,
					salary_type: 'monthly',
				},
			],
		},
	]);
	expect(stored.uses).toEqual([
		{
			employeeId: employee.employeeId,
			month: run.month,
			agreementId: employee.salaryProfileId,
			agreementSource: 'employee_salary_profile',
			evidence: 'payroll_finalization',
		},
	]);
	expect(stored.allocations).toEqual([
		{
			payrollSlipId: seeded.slip.id,
			version: 1,
			recordedEmployerCost: 50_000,
			payStream: 'payroll',
		},
	]);
	expect(stored.audits).toContainEqual({
		entityType: 'payroll_run',
		entityId: run.id,
		action: 'finalize',
		employeeId: null,
		payrollRunId: run.id,
	});
});

// Actor: Payroll operator with payroll:read from the admin reference role and payroll:update directly on the user, never a super-admin.
// Starting state: An independent Payroll Run month already finalized, with one pending Payroll Slip and no payment date.
// Action: Choose an explicit payment date on the Payroll Run dashboard and choose Mark month paid, accepting the confirmation that names the batch.
// Proof: The derived header reads Paid, the slip's expanded details show that payment date and Paid, and the independent database read has the same date on the slip while the run stays finalized.
test('marking a finalized month paid records the chosen payment date', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedPayrollRunFixture(db, namespace, {
		status: 'finalized',
	});
	const seeded = fixture;
	if (!seeded.operator)
		throw new Error('The run fixture must own an operator.');
	const operator = seeded.operator;
	const employee = seeded.employee;
	const run = seeded.run;
	const paymentDate = run.monthEnd;
	const month = monthLabel(run.month);
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	const before = await readPayrollRunState(db, seeded);
	expect(before.run?.status).toBe('finalized');
	expect(before.slips[0]?.paymentStatus).toBe('pending');
	expect(before.slips[0]?.paymentDate).toBeNull();

	await signInThroughUi(page, operator);
	await page.goto('/admin/payroll');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();
	await showTab(page, 'Employees');

	// The heading paints before the dashboard's first slips read settles, so the
	// month picker is only safe to drive once that read has replaced its loading
	// line with its own loaded status line.
	const slipsStatus = page
		.getByRole('status')
		.filter({ hasText: /\d+ payroll employees? ·/ });
	await expect(slipsStatus).toBeVisible();

	await page.getByLabel('Month:', { exact: true }).fill(run.monthSlug);
	await expect(slipsStatus).toHaveText(`1 payroll employee · ${month}`);

	const header = page.getByRole('heading', { name: /^Payroll Run/ });
	await expect(header.getByText('Finalized', { exact: true })).toBeVisible();
	const companySheet = page.getByRole('region', {
		name: 'Company payroll sheet',
	});
	const row = companySheet.getByRole('row').filter({
		has: page.getByRole('link', { name: employee.fullName, exact: true }),
	});
	await expect(row).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Mark month paid', exact: true })
	).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Reopen', exact: true })
	).toHaveCount(0);
	await page.getByLabel('Payment date:', { exact: true }).fill(paymentDate);

	await page
		.getByRole('button', { name: 'Mark month paid', exact: true })
		.click();
	const markPaidDialog = page.getByRole('dialog');
	await expect(markPaidDialog).toBeVisible();
	const dialogMessage = await markPaidDialog.innerText();
	const confirmPayment = markPaidDialog.getByRole('button', {
		name: 'Mark month paid',
		exact: true,
	});
	await expect(confirmPayment).toBeDisabled();
	await markPaidDialog.getByRole('checkbox', { name: /I confirm/ }).check();
	await expect(confirmPayment).toBeEnabled();
	const marked = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/runs/mark-paid' &&
			response.request().method() === 'POST'
	);
	await confirmPayment.click();
	expect((await marked).status()).toBe(200);

	expect(dialogMessage).toContain(`${month} · 1 unpaid slip`);
	await expect(
		page.getByText(
			`1 Payroll Slip for ${month} marked paid on ${paymentDate}.`,
			{
				exact: true,
			}
		)
	).toBeVisible();
	await expect(header.getByText('Paid', { exact: true })).toBeVisible();

	await expect(row.getByText('paid', { exact: true })).toBeVisible();
	await row
		.getByRole('button', {
			name: `Expand attendance and deduction details for ${employee.fullName}`,
			exact: true,
		})
		.click();
	await expect(
		companySheet.getByText(`Payment date: ${dateLabel(paymentDate)}`, {
			exact: true,
		})
	).toBeVisible();

	const stored = await readPayrollRunState(db, seeded);
	expect(stored.run?.status).toBe('finalized');
	expect(stored.run?.totalEmployees).toBe(1);
	expect(stored.run?.totalNetPay).toBe(45_000);
	expectStoredSlipsMatchAuthoredFixture(stored.slips, seeded, {
		paymentStatus: 'paid',
		paymentDate,
	});
	expect(stored.audits).toContainEqual({
		entityType: 'payroll_slip',
		entityId: seeded.slip.id,
		action: 'update',
		employeeId: employee.employeeId,
		payrollRunId: null,
	});
});
// Actor: Payroll operator with payroll:read from the admin reference role and
// payroll:update directly on the user, never a super-admin.
// Starting state: One finalized February Payroll Run with one recorded Payroll
// Slip whose stored PT is ₹200 of stored deductions ₹5,000 and net ₹45,000.
// Action: Open the month on the Payroll Run dashboard, then download the bulk
// PDFs and the Excel sheet from the same screen.
// Proof: February stands as stored on the dashboard, in the bulk PDF and in
// the Excel sheet alike (#513): PT ₹200, deductions ₹5,000, net ₹45,000 —
// never re-priced to a flat ₹300 at display time.
test('a February slip whose stored PT is not ₹300 reconciles stored across the dashboard, bulk PDF and Excel', async ({
	page,
	db,
	namespace,
}, testInfo) => {
	fixture = await seedPayrollRunFixture(db, namespace, {
		status: 'finalized',
		february: true,
	});
	const seeded = fixture;
	if (!seeded.operator)
		throw new Error('The run fixture must own an operator.');
	const operator = seeded.operator;
	const employee = seeded.employee;
	const run = seeded.run;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, operator);
	await page.goto('/admin/payroll');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();
	await showTab(page, 'Employees');

	const slipsRead = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/slips' &&
			new URL(response.url()).searchParams.get('month') === run.month
	);
	await page.getByLabel('Month:', { exact: true }).fill(run.monthSlug);
	expect((await slipsRead).ok()).toBe(true);

	const companySheet = page.getByRole('region', {
		name: 'Company payroll sheet',
	});
	const slipRow = companySheet.getByRole('row').filter({
		has: page.getByRole('link', { name: employee.fullName, exact: true }),
	});
	await expect(slipRow).toBeVisible();
	await expect(slipRow).toContainText(currencyLabel(200));
	await expect(slipRow).toContainText(currencyLabel(45_000));
	await expect(slipRow).not.toContainText(currencyLabel(44_900));

	const pdfDownloadPromise = page.waitForEvent('download');
	await page
		.getByRole('button', { name: 'Download All PDFs', exact: true })
		.click();
	const pdfDownload = await pdfDownloadPromise;
	const pdfPath = testInfo.outputPath('february-bulk-payslips.pdf');
	await pdfDownload.saveAs(pdfPath);
	const pdfText = (await readFile(pdfPath)).toString('latin1');
	expect(pdfText).toContain('45,000');
	expect(pdfText).not.toContain('44,900');

	const excelDownloadPromise = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Export Excel', exact: true }).click();
	const excelDownload = await excelDownloadPromise;
	// The dashboard downloads the sheet under its stream-run name; the
	// export route's own Salary_Sheet header does not rename the download.
	expect(excelDownload.suggestedFilename()).toBe(
		`Payroll_Run_${run.monthSlug}.xlsx`
	);
	const excelPath = testInfo.outputPath('february-salary-sheet.xlsx');
	await excelDownload.saveAs(excelPath);
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.readFile(excelPath);
	const sheet = workbook.getWorksheet('Sheet1');
	if (!sheet) throw new Error('Sheet1 is missing from the exported workbook');
	const excelRow = sheet.getRow(7);
	// PT (29) stands at the stored ₹200, deductions (35) ₹5,000, net (36) ₹45,000.
	expect(excelRow.getCell(29).value).toBe(200);
	expect(excelRow.getCell(35).value).toBe(5000);
	expect(excelRow.getCell(36).value).toBe(45000);

	const stored = await readPayrollRunState(db, seeded);
	expect(stored.slips).toEqual([
		expect.objectContaining({
			totalDeductions: 5_000,
			netPay: 45_000,
		}),
	]);
});
