import { readFile } from 'node:fs/promises';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	closeDesktopHrMenu,
	openDesktopHrMenu,
	openMobileHrMenu,
} from '../support/hr-navigation.ts';
import {
	HR_SUBMITTED_AT,
	readEmployeePayslipState,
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
// Starting state: The Employee's own finalized, submitted, paid slip; the same Employee's unpaid draft slip under a draft run; and another Employee's submitted paid slip in a different month.
// Action: Open the HR group on desktop and mobile, open My Payroll Slips, download the own PDF, try the draft and colleague months' PDF routes, and reload.
// Proof: The HR group exposes My Payroll Slips and My Timesheet and no payroll administration destination; the page and PDF show only the own submitted month and net; the draft and colleague document routes answer 404; the independent read keeps the own slip submitted/paid and the draft unsubmitted.
test('an employee sees and downloads only their own submitted Payslip', async ({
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
	const draftMonth = monthLabel(seeded.draft.run.month);
	const colleagueMonth = monthLabel(seeded.colleague.run.month);
	const expectedFilename = `Payroll_Slip_${employee.fullName.replace(
		/\s+/g,
		'_'
	)}_${run.monthSlug}.pdf`;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, seeded.employeeUser);
	const hrPopup = await openDesktopHrMenu(page);
	await expect(
		hrPopup.getByRole('link', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	await expect(
		hrPopup.getByRole('link', { name: 'My Timesheet', exact: true })
	).toBeVisible();
	await expect(
		hrPopup.getByRole('link', { name: 'Payroll Run', exact: true })
	).toHaveCount(0);
	await expect(
		hrPopup.getByRole('link', { name: 'Salary Profiles', exact: true })
	).toHaveCount(0);
	// The HR link is the reachable self-service path, not a direct URL jump.
	await hrPopup
		.getByRole('link', { name: 'My Payroll Slips', exact: true })
		.click();
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	// The hover popup survives the link press; close it so it cannot sit over
	// the payslip row's download control.
	await closeDesktopHrMenu(page, hrPopup);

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
	// Own draft and another Employee's published month never appear.
	await expect(page.getByText(draftMonth, { exact: true })).toHaveCount(0);
	await expect(page.getByText(colleagueMonth, { exact: true })).toHaveCount(0);
	await expect(page.getByText(seeded.colleague.employee.fullName)).toHaveCount(
		0
	);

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
	expect(pdfText).not.toContain(seeded.colleague.employee.fullName);

	// The server scopes both document visibility and identity: a draft month
	// and another Employee's submitted month are the same not-found answer.
	for (const hiddenMonth of [
		seeded.draft.run.monthSlug,
		seeded.colleague.run.monthSlug,
	]) {
		const hidden = await page.request.get(
			`/api/me/payslips/pdf?month=${hiddenMonth}`
		);
		expect(hidden.status()).toBe(404);
	}

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	await expect(payslipRow()).toHaveCount(1);
	await expect(payslipRow().getByText('paid', { exact: true })).toBeVisible();
	await expect(payslipRow()).toContainText(paidOn);

	// The small navigation surface carries the same self-service destination
	// and still does not reveal payroll administration.
	await page.setViewportSize({ width: 390, height: 844 });
	const mobileSheet = await openMobileHrMenu(page);
	await expect(
		mobileSheet.getByRole('link', { name: 'My Payroll Slips', exact: true })
	).toBeVisible();
	await expect(
		mobileSheet.getByRole('link', { name: 'Payroll Run', exact: true })
	).toHaveCount(0);

	const stored = await readEmployeePayslipState(db, seeded);
	expect(stored.own).toHaveLength(1);
	expect(stored.own[0]).toMatchObject({
		id: seeded.slip.id,
		employeeId: employee.employeeId,
		month: run.month,
		paymentStatus: 'paid',
		paymentDate: seeded.paymentDate,
		submittedAt: HR_SUBMITTED_AT,
		submittedBy: seeded.operator.userId,
		totalEarnings: 50_000,
		totalDeductions: 5_000,
		netPay: 45_000,
		employerCost: 50_000,
	});
	expect(stored.draft[0]).toMatchObject({
		id: seeded.draft.slip.id,
		employeeId: employee.employeeId,
		month: seeded.draft.run.month,
		paymentStatus: 'pending',
		submittedAt: null,
		submittedBy: null,
	});
	expect(stored.colleague[0]).toMatchObject({
		id: seeded.colleague.slip.id,
		employeeId: seeded.colleague.employee.employeeId,
		month: seeded.colleague.run.month,
		paymentStatus: 'paid',
		submittedAt: HR_SUBMITTED_AT,
	});
});
