import { readFile } from 'node:fs/promises';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	readPayrollRunState,
	seedEmployeePayslipFixture,
	type EmployeePayslipFixture,
} from '../fixtures/payroll-operations.ts';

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

let fixture: EmployeePayslipFixture | null = null;

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

// Actor: The current Employee, signed in with an ordinary account whose empty custom role grants no payroll permission.
// Starting state: One finalized Payroll Run month whose only Payroll Slip belongs to that Employee and is already paid on its month-end date.
// Action: Open My Payroll Slips, download the month's PDF, then reload the page.
// Proof: The row shows the month, ₹45,000.00, paid and the payment date before and after reload; the downloaded file is named for this Employee and month, is a real PDF containing that same identity and month, and the independent database read keeps the slip paid on that date.
test('an employee opens a paid Payslip and downloads the matching PDF', async ({
	page,
	db,
	namespace,
}, testInfo) => {
	fixture = await seedEmployeePayslipFixture(db, namespace);
	const seeded = fixture;
	const employee = seeded.employee;
	const run = seeded.run;
	const month = monthLabel(run.month);
	const paidOn = dateLabel(seeded.paymentDate);
	const expectedFilename = `Payroll_Slip_${employee.fullName.replace(
		/\s+/g,
		'_'
	)}_${run.monthSlug}.pdf`;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, seeded.employeeUser);
	await page.goto('/user/payslips');
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();

	const payslipRow = () =>
		page
			.getByRole('row')
			.filter({ hasText: month })
			.filter({ hasText: currencyLabel(45_000) });
	await expect(payslipRow()).toHaveCount(1);
	await expect(payslipRow()).toContainText(month);
	await expect(payslipRow()).toContainText(currencyLabel(45_000));
	await expect(payslipRow().getByText('paid', { exact: true })).toBeVisible();
	await expect(payslipRow()).toContainText(paidOn);

	const downloadPromise = page.waitForEvent('download');
	await payslipRow().getByRole('button', { name: 'PDF', exact: true }).click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe(expectedFilename);
	const savedPath = testInfo.outputPath('employee-payslip.pdf');
	await download.saveAs(savedPath);
	const pdf = await readFile(savedPath);
	expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
	expect(pdf.length).toBeGreaterThan(1000);
	const pdfText = pdf.toString('latin1');
	expect(pdfText).toContain(employee.fullName);
	expect(pdfText).toContain(
		`PAYROLL SLIP FOR THE MONTH OF ${month.toUpperCase()}`
	);
	expect(pdfText).toContain('NET SALARY PAYABLE');
	expect(pdfText).toContain('45,000');

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	await expect(payslipRow()).toHaveCount(1);
	await expect(payslipRow().getByText('paid', { exact: true })).toBeVisible();
	await expect(payslipRow()).toContainText(paidOn);

	const stored = await readPayrollRunState(db, seeded);
	expect(stored.run?.status).toBe('finalized');
	expect(stored.slips).toEqual([
		{
			id: seeded.slip.id,
			employeeId: employee.employeeId,
			month: run.month,
			paymentStatus: 'paid',
			paymentDate: seeded.paymentDate,
			paymentReference: null,
			totalEarnings: 50_000,
			totalDeductions: 5_000,
			netPay: 45_000,
			employerCost: 50_000,
		},
	]);
});
// Actor: The current Employee, signed in with an ordinary account holding no
// payroll permission (the same shape as the paid-slip journey above).
// Starting state: One finalized February Payroll Slip whose stored PT is ₹200
// of stored deductions ₹5,000 and stored net ₹45,000.
// Action: Open My Payroll Slips, read the figures the API serves, download the
// PDF, and ask the HR-only slips/Excel endpoints for the same month.
// Proof: February stands as stored everywhere the employee can see — the row
// and the PDF show PT ₹200 and net ₹45,000, the API serves pt 200 / deductions
// 5,000 / net 45,000, and both HR endpoints refuse the employee outright.
test('a February slip whose stored PT is not ₹300 reads stored in the employee list and PDF, and HR endpoints refuse the employee', async ({
	page,
	db,
	namespace,
}, testInfo) => {
	fixture = await seedEmployeePayslipFixture(db, namespace, {
		february: true,
	});
	const seeded = fixture;
	const month = monthLabel(seeded.run.month);
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, seeded.employeeUser);
	await page.goto('/user/payslips');
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();

	const payslipRow = () =>
		page
			.getByRole('row')
			.filter({ hasText: month })
			.filter({ hasText: currencyLabel(45_000) });
	await expect(payslipRow()).toHaveCount(1);
	await expect(payslipRow()).not.toContainText(currencyLabel(44_900));

	// The API behind the page serves the reconciled February figures.
	const listResponse = await page.request.get('/api/me/payslips');
	expect(listResponse.status()).toBe(200);
	const listBody = await listResponse.json();
	expect(listBody.data).toEqual([
		expect.objectContaining({
			pt: 200,
			total_deductions: 5000,
			net_pay: 45000,
		}),
	]);

	// HR-only readers refuse an employee session outright.
	const slipsResponse = await page.request.get(
		`/api/payroll/slips?month=${seeded.run.month}`
	);
	expect(slipsResponse.status()).toBe(403);
	const excelResponse = await page.request.get(
		`/api/payroll/export-sheet?month=${seeded.run.month}`
	);
	expect(excelResponse.status()).toBe(403);

	const downloadPromise = page.waitForEvent('download');
	await payslipRow().getByRole('button', { name: 'PDF', exact: true }).click();
	const download = await downloadPromise;
	const savedPath = testInfo.outputPath('employee-february-payslip.pdf');
	await download.saveAs(savedPath);
	const pdf = await readFile(savedPath);
	const pdfText = pdf.toString('latin1');
	expect(pdfText).toContain('45,000');
	expect(pdfText).not.toContain('44,900');

	// Reconciliation never rewrites the stored slip.
	const stored = await readPayrollRunState(db, seeded);
	expect(stored.slips).toEqual([
		expect.objectContaining({
			totalDeductions: 5_000,
			netPay: 45_000,
		}),
	]);
});

// Actor: The current Employee, signed in with an ordinary account holding no
// payroll permission.
// Starting state: One draft (unpublished) Payroll Run month whose only Payroll
// Slip belongs to that Employee.
// Action: Open My Payroll Slips and ask for the month's PDF and list directly.
// Proof: The draft month shows no row, the list is empty, and the PDF endpoint
// answers 404 — a draft slip is never the employee's to see.
test('an employee never sees a draft-month Payroll Slip', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedEmployeePayslipFixture(db, namespace, { draft: true });
	const seeded = fixture;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, seeded.employeeUser);
	await page.goto('/user/payslips');
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	await expect(page.getByText(/No Payroll Slips yet/)).toBeVisible();

	const listResponse = await page.request.get('/api/me/payslips');
	expect(listResponse.status()).toBe(200);
	expect((await listResponse.json()).data).toEqual([]);

	const pdfResponse = await page.request.get(
		`/api/me/payslips/pdf?month=${seeded.run.monthSlug}`
	);
	expect(pdfResponse.status()).toBe(404);
});
