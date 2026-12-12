import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { test, expect } from '../support/test.ts';
import type { Dialog, Locator, Page } from '@playwright/test';
import { signInThroughUi } from '../support/auth.ts';
import {
	closeDesktopHrMenu,
	openDesktopHrMenu,
	openHrDestination,
	openMobileHrMenu,
} from '../support/hr-navigation.ts';
import {
	createAgreedSalaryAgreementInEditor,
	openSalaryEmployeeFromDirectory,
} from '../support/salary-profile-journey.ts';
import {
	HR_PAYROLL_MONEY,
	HR_SUBMITTED_AT,
	readHrPayrollState,
	readPayrollRunState,
	seedHrPayrollFixture,
	seedPayrollRunFixture,
	type HrPayrollFixture,
	type PayrollOperationsFixture,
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

const plainMoney = (value: number) => value.toFixed(2);

interface PayrollSubmissionResponse {
	success: boolean;
	message: string;
	data: {
		status: string;
		complete: boolean;
		eligible_count: number;
		submitted: Array<{ employee_id: number; name: string | null }>;
		unsubmitted: Array<{
			employee_id: number;
			name: string | null;
			reason: string | null;
			reason_label: string | null;
		}>;
	};
}

let fixture: HrPayrollFixture | PayrollOperationsFixture | null = null;

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

async function openPayrollMonth(page: Page, monthSlug: string): Promise<void> {
	await page.goto('/admin/payroll');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();
	// The heading paints before the first slips read settles, so the picker is
	// only safe to drive once that read replaced its loading line with the
	// month it actually loaded.
	const slipsStatus = page
		.getByRole('status')
		.filter({ hasText: /Showing \d+ payroll employees? for / });
	await expect(slipsStatus).toBeVisible();
	const monthInput = page.getByLabel('Month:', { exact: true });
	await monthInput.fill(monthSlug);
	await expect(monthInput).toHaveValue(monthSlug);
	// The dashboard keys both reads by month and TanStack Query answers a month
	// it already holds from cache, so the switch is proven by the status line
	// the page renders for the chosen month, never by a GET that may not run.
	await expect(
		page
			.getByRole('status')
			.filter({ hasText: 'Showing' })
			.filter({ hasText: `for ${monthLabel(monthSlug)}` })
	).toBeVisible();
}

/** Accept the next native confirmation and expose its exact text. */
function captureNextDialog(page: Page): { message: () => string } {
	const state = { text: '' };
	page.once('dialog', async (dialog: Dialog) => {
		state.text = dialog.message();
		await dialog.accept();
	});
	return { message: () => state.text };
}

async function generatePayrollSlips(
	page: Page,
	expectedCreated: number,
	buttonName = 'Generate Payroll Slips'
): Promise<void> {
	captureNextDialog(page);
	const generated = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/generate' &&
			response.request().method() === 'POST'
	);
	await page.getByRole('button', { name: buttonName, exact: true }).click();
	const response = await generated;
	expect(response.status()).toBe(200);
	await expect(
		page.getByRole('status').filter({
			hasText: `${expectedCreated} created`,
		})
	).toBeVisible();
}

async function submitPayrollRun(
	page: Page
): Promise<PayrollSubmissionResponse['data']> {
	const dialog = captureNextDialog(page);
	const submitted = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/runs/submit' &&
			response.request().method() === 'POST'
	);
	await page
		.getByRole('button', {
			name: /^Submit (Payroll Run|Remaining Slips)$/,
		})
		.click();
	const response = await submitted;
	expect(response.status()).toBe(200);
	expect(dialog.message()).toContain('Submit the Payroll Run for');
	const body = (await response.json()) as PayrollSubmissionResponse;
	expect(body.success).toBe(true);
	return body.data;
}

function submissionSection(page: Page): Locator {
	return page.getByRole('region', { name: 'Payroll submission' });
}

function companySheet(page: Page): Locator {
	return page.getByRole('region', { name: 'Company payroll sheet' });
}

async function sheetColumnIndex(
	sheet: Locator,
	label: string
): Promise<number> {
	const headers = await sheet.getByRole('columnheader').allTextContents();
	const index = headers.indexOf(label);
	if (index < 0) {
		throw new Error(`The company sheet has no ${label} column.`);
	}
	return index;
}

function sheetRow(page: Page, fullName: string): Locator {
	return companySheet(page)
		.getByRole('row')
		.filter({
			// The inner locator is re-rooted at each candidate row, so it must
			// start from the page, never from the company sheet again.
			has: page.getByRole('link', {
				name: fullName,
				exact: true,
			}),
		});
}

async function expectSheetAmounts(
	page: Page,
	fullName: string,
	expected: { gross: number; net: number }
): Promise<void> {
	const sheet = companySheet(page);
	const row = sheetRow(page, fullName);
	await expect(row).toBeVisible();
	const grossIndex = await sheetColumnIndex(sheet, 'GROSS');
	const deductionsIndex = await sheetColumnIndex(sheet, 'TOTAL DED');
	const netIndex = await sheetColumnIndex(sheet, 'NET SAL');
	const cells = row.getByRole('cell');
	await expect(cells.nth(grossIndex)).toHaveText(currencyLabel(expected.gross));
	await expect(cells.nth(deductionsIndex)).toHaveText(currencyLabel(0));
	await expect(cells.nth(netIndex)).toHaveText(currencyLabel(expected.net));
}

async function openDraftReview(page: Page, fullName: string): Promise<Locator> {
	const draftReview = page.getByRole('region', { name: 'Draft review' });
	const item = draftReview
		.getByRole('listitem')
		.filter({ hasText: fullName })
		.first();
	await expect(item).toBeVisible();
	await item.getByRole('button', { name: 'Review draft', exact: true }).click();
	const dialog = page.getByRole('dialog');
	await expect(
		dialog.getByRole('heading', { name: fullName, exact: true })
	).toBeVisible();
	return dialog;
}

// Actor: A payroll operator with payroll read/create/update and reports read,
// never a super-admin.
// Starting state: One cutover month with three expected Employees: a monthly
// agreement with no Project hours, an hourly agreement with a submitted
// 10-hour Timesheet, and a Payroll Employee with no covering agreement.
// Action: Open HR, review Salary Profiles and the Payroll Run, generate two
// drafts, submit them, fix the named blocker through Salary Profiles, generate
// only the missing draft, submit the rest, then read the run, detail, PDF, and
// Excel.
// Proof: The partial response names the blocked Employee and is not complete;
// the first two submitted slips keep their submitted_at while the third joins
// them; the finalized run, detail document, PDF and workbook all carry the
// same recorded agreed amounts and net pay.
test('HR payroll completes only after the named employee blocker is fixed', async ({
	page,
	db,
	namespace,
}, testInfo) => {
	const seeded = await seedHrPayrollFixture(db, namespace);
	fixture = seeded;
	const { monthly, hourly, blocker } = seeded.employees;
	const monthSlug = seeded.run.monthSlug;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	await signInThroughUi(page, seeded.operator);
	// HR is the one navigation surface for payroll destinations; the
	// unrelated Admin group is not in it.
	let hrPopup = await openDesktopHrMenu(page);
	for (const name of ['Payroll Run', 'Salary Profiles', 'My Payroll Slips']) {
		await expect(
			hrPopup.getByRole('link', { name, exact: true })
		).toBeVisible();
	}
	await expect(
		hrPopup.getByText('Cash & Expenses', { exact: true })
	).toHaveCount(0);
	await expect(
		hrPopup.getByRole('link', { name: 'User Master', exact: true })
	).toHaveCount(0);
	await hrPopup.getByRole('link', { name: 'Payroll Run', exact: true }).click();
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();
	// The hover popup survives the link press; close it so it cannot sit over
	// the month picker or the finalize control.
	await closeDesktopHrMenu(page, hrPopup);

	// HR is the one navigation surface: payroll destinations appear, the
	// unrelated Admin group does not, and the same group exists on mobile.
	hrPopup = await openDesktopHrMenu(page);
	for (const name of ['Payroll Run', 'Salary Profiles', 'My Payroll Slips']) {
		await expect(
			hrPopup.getByRole('link', { name, exact: true })
		).toBeVisible();
	}
	await expect(
		hrPopup.getByText('Cash & Expenses', { exact: true })
	).toHaveCount(0);
	await expect(
		hrPopup.getByRole('link', { name: 'User Master', exact: true })
	).toHaveCount(0);

	// The portalled desktop popup would otherwise stay over the small layout
	// and intercept the mobile trigger's clicks.
	await closeDesktopHrMenu(page, hrPopup);
	await page.setViewportSize({ width: 390, height: 844 });
	const mobileSheet = await openMobileHrMenu(page);
	await expect(
		mobileSheet.getByRole('link', { name: 'Salary Profiles', exact: true })
	).toBeVisible();
	await expect(
		mobileSheet.getByRole('link', { name: 'Payroll Run', exact: true })
	).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(mobileSheet).toBeHidden();
	await page.setViewportSize({ width: 1440, height: 900 });

	await openHrDestination(page, 'Salary Profiles');
	await expect(
		page.getByRole('heading', { name: 'Salary Profiles', exact: true })
	).toBeVisible();
	await openHrDestination(page, 'Payroll Run');
	await openPayrollMonth(page, monthSlug);

	// The readiness panel names every expected Employee, including the one
	// whose covering agreement is missing, with the screen that fixes it.
	const completeness = page.getByRole('region', {
		name: 'Payroll completeness',
	});
	await expect(
		completeness.getByRole('list', { name: 'Expected employees' })
	).toContainText(blocker.fullName);
	await expect(completeness).toContainText(
		/No Salary Profile covers the month/i
	);
	await expect(
		completeness.getByRole('link', { name: 'Open Salary Profile', exact: true })
	).toBeVisible();

	await generatePayrollSlips(page, 2);
	await expect(sheetRow(page, monthly.fullName)).toBeVisible();
	await expect(sheetRow(page, hourly.fullName)).toBeVisible();
	await expect(sheetRow(page, blocker.fullName)).toHaveCount(0);

	const draftReview = page.getByRole('region', { name: 'Draft review' });
	await expect(draftReview).toContainText(monthly.fullName);
	await expect(draftReview).toContainText('Monthly salary');
	await expect(draftReview).toContainText(hourly.fullName);
	await expect(draftReview).toContainText('Hourly wage');

	const hourlyDraft = await openDraftReview(page, hourly.fullName);
	await expect(hourlyDraft).toContainText('Payable Hours:');
	await expect(hourlyDraft).toContainText(/Payable Hours:\s*10(?:\.0+)?/);
	await expect(hourlyDraft).toContainText('Timesheet version 1');
	await expect(hourlyDraft).toContainText(
		currencyLabel(HR_PAYROLL_MONEY.hourlyGross)
	);
	await hourlyDraft.getByRole('button', { name: 'Close', exact: true }).click();

	// First submission: the two drafts record and publish; the missing
	// agreement remains a named expected Employee, so the run is partial.
	const partial = await submitPayrollRun(page);
	expect(partial.complete).toBe(false);
	expect(partial.status).toBe('processing');
	expect(partial.submitted.map((entry) => entry.employee_id)).toEqual(
		expect.arrayContaining([monthly.employeeId, hourly.employeeId])
	);
	expect(partial.unsubmitted.map((entry) => entry.employee_id)).toContain(
		blocker.employeeId
	);
	const partialUnsubmitted = partial.unsubmitted.find(
		(entry) => entry.employee_id === blocker.employeeId
	);
	expect(partialUnsubmitted?.reason_label).toBe(
		'No Salary Profile covers the month'
	);

	const submission = submissionSection(page);
	await expect(
		submission.getByRole('status').filter({ hasText: /^Partial/ })
	).toBeVisible();
	await expect(
		submission.getByRole('list', {
			name: 'Submitted Payroll Slips',
			exact: true,
		})
	).toContainText(monthly.fullName);
	await expect(
		submission.getByRole('list', {
			name: 'Submitted Payroll Slips',
			exact: true,
		})
	).toContainText(hourly.fullName);
	const unsubmittedList = submission.getByRole('list', {
		name: 'Unsubmitted Payroll Slips',
		exact: true,
	});
	await expect(unsubmittedList).toContainText(blocker.fullName);
	await expect(unsubmittedList).toContainText(
		'No Salary Profile covers the month'
	);
	await expect(
		unsubmittedList.getByRole('link', {
			name: 'Open Salary Profile',
			exact: true,
		})
	).toBeVisible();

	const partialState = await readHrPayrollState(db, seeded);
	expect(partialState.run?.status).toBe('processing');
	expect(partialState.slips).toHaveLength(2);
	expect(partialState.slips.every((slip) => slip.submittedAt !== null)).toBe(
		true
	);
	expect(
		partialState.slips.every(
			(slip) => slip.submittedBy === seeded.operator.userId
		)
	).toBe(true);
	const firstSubmittedAt = new Map(
		partialState.slips.map((slip) => [slip.employeeId, slip.submittedAt])
	);
	expect(partialState.allocations).toHaveLength(2);
	expect(partialState.submissions).toHaveLength(1);
	expect(partialState.submissions[0]).toMatchObject({
		employeeId: hourly.employeeId,
		status: 'payrolled',
		payableHours: HR_PAYROLL_MONEY.hourlyHours,
		payrollSlipId: partialState.slips.find(
			(slip) => slip.employeeId === hourly.employeeId
		)?.id,
	});

	// Fix the source: record the covering agreed monthly terms through the real
	// Salary Profiles editor reached from HR.
	await openHrDestination(page, 'Salary Profiles');
	await expect(
		page.getByRole('heading', { name: 'Salary Profiles', exact: true })
	).toBeVisible();
	await openSalaryEmployeeFromDirectory(page, blocker, seeded.run.month);
	await createAgreedSalaryAgreementInEditor(page, {
		payBasis: 'monthly',
		amount: HR_PAYROLL_MONEY.blockerGross,
		ctc: HR_PAYROLL_MONEY.blockerGross,
	});

	// The intended control creates only the newly ready Employee's draft while
	// published slips stay published. The existing two are skipped, never
	// repriced or resubmitted.
	await openHrDestination(page, 'Payroll Run');
	await openPayrollMonth(page, monthSlug);
	await expect(
		page.getByRole('button', { name: 'Generate Missing Slips', exact: true })
	).toBeEnabled();
	await generatePayrollSlips(page, 1, 'Generate Missing Slips');
	await expect(sheetRow(page, blocker.fullName)).toBeVisible();

	const remaining = await submitPayrollRun(page);
	expect(remaining.complete).toBe(true);
	expect(remaining.status).toBe('finalized');
	expect(remaining.submitted).toHaveLength(3);
	expect(remaining.unsubmitted).toEqual([]);
	await expect(
		submission.getByRole('status').filter({ hasText: /^Complete/ })
	).toBeVisible();
	await expect(
		submission.getByRole('list', {
			name: 'Submitted Payroll Slips',
			exact: true,
		})
	).toContainText(blocker.fullName);
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ }).getByText('Finalized', {
			exact: true,
		})
	).toBeVisible();

	const stored = await readHrPayrollState(db, seeded);
	expect(stored.run).toMatchObject({
		id: seeded.run.id,
		status: 'finalized',
		totalEmployees: 3,
		totalGross: HR_PAYROLL_MONEY.totalNet,
		totalDeductions: 0,
		totalNetPay: HR_PAYROLL_MONEY.totalNet,
		finalizedBy: seeded.operator.userId,
	});
	expect(stored.run?.finalizedAt).not.toBeNull();
	expect(stored.slips).toHaveLength(3);
	for (const slip of stored.slips) {
		expect(slip.submittedAt).not.toBeNull();
		expect(slip.submittedBy).toBe(seeded.operator.userId);
	}
	// The first two keep the instant they were published; only the third was
	// attempted by the second submission.
	for (const employee of [monthly, hourly]) {
		const slip = stored.slips.find(
			(entry) => entry.employeeId === employee.employeeId
		);
		expect(slip?.submittedAt).toBe(firstSubmittedAt.get(employee.employeeId));
	}
	expect(
		stored.slips.find((slip) => slip.employeeId === monthly.employeeId)
	).toMatchObject({
		payBasis: 'monthly',
		agreedMonthlyGross: HR_PAYROLL_MONEY.monthlyGross,
		agreedHourlyWage: null,
		payableHours: null,
		totalEarnings: HR_PAYROLL_MONEY.monthlyGross,
		totalDeductions: 0,
		netPay: HR_PAYROLL_MONEY.monthlyGross,
	});
	expect(
		stored.slips.find((slip) => slip.employeeId === hourly.employeeId)
	).toMatchObject({
		payBasis: 'hourly',
		agreedMonthlyGross: null,
		agreedHourlyWage: HR_PAYROLL_MONEY.hourlyWage,
		payableHours: HR_PAYROLL_MONEY.hourlyHours,
		totalEarnings: HR_PAYROLL_MONEY.hourlyGross,
		totalDeductions: 0,
		netPay: HR_PAYROLL_MONEY.hourlyGross,
	});
	expect(
		stored.slips.find((slip) => slip.employeeId === blocker.employeeId)
	).toMatchObject({
		payBasis: 'monthly',
		agreedMonthlyGross: HR_PAYROLL_MONEY.blockerGross,
		totalEarnings: HR_PAYROLL_MONEY.blockerGross,
		totalDeductions: 0,
		netPay: HR_PAYROLL_MONEY.blockerGross,
	});
	expect(stored.submissions).toHaveLength(1);
	expect(stored.submissions[0]).toMatchObject({
		employeeId: hourly.employeeId,
		status: 'payrolled',
		payableHours: HR_PAYROLL_MONEY.hourlyHours,
	});
	expect(stored.allocations).toHaveLength(3);
	for (const allocation of stored.allocations) {
		const slip = stored.slips.find(
			(entry) => entry.id === allocation.payrollSlipId
		);
		expect(allocation.recordedEmployerCost).toBe(slip?.employerCost);
		expect(allocation.payStream).toBe('payroll');
	}
	expect(stored.uses).toHaveLength(3);
	expect(stored.uses.map((entry) => entry.employeeId)).toEqual(
		expect.arrayContaining([
			monthly.employeeId,
			hourly.employeeId,
			blocker.employeeId,
		])
	);
	expect(stored.rosters).toHaveLength(1);
	expect(stored.rosters[0].version).toBe(1);
	expect(stored.rosters[0].members.map((member) => member.employee_id)).toEqual(
		expect.arrayContaining([
			monthly.employeeId,
			hourly.employeeId,
			blocker.employeeId,
		])
	);
	const slipSubmits = stored.audits.filter(
		(audit) => audit.entityType === 'payroll_slip' && audit.action === 'submit'
	);
	expect(slipSubmits).toHaveLength(3);
	expect(
		stored.audits.filter(
			(audit) => audit.entityType === 'payroll_run' && audit.action === 'submit'
		).length
	).toBeGreaterThanOrEqual(2);

	// Recorded output: run grid, detail document, PDF and Excel carry the same
	// stored figures and Pay Basis.
	await expectSheetAmounts(page, monthly.fullName, {
		gross: HR_PAYROLL_MONEY.monthlyGross,
		net: HR_PAYROLL_MONEY.monthlyGross,
	});
	await expectSheetAmounts(page, hourly.fullName, {
		gross: HR_PAYROLL_MONEY.hourlyGross,
		net: HR_PAYROLL_MONEY.hourlyGross,
	});
	await expectSheetAmounts(page, blocker.fullName, {
		gross: HR_PAYROLL_MONEY.blockerGross,
		net: HR_PAYROLL_MONEY.blockerGross,
	});

	await sheetRow(page, monthly.fullName)
		.getByRole('link', { name: monthly.fullName, exact: true })
		.click();
	await expect(page).toHaveURL(/\/admin\/payroll\/slips\/\d+$/);
	await expect(
		page.getByRole('heading', { name: 'Payroll Slip', exact: true })
	).toBeVisible();
	await expect(page.getByText('PAY BASIS :', { exact: true })).toBeVisible();
	await expect(
		page.getByText('AGREED MONTHLY GROSS :', { exact: true })
	).toBeVisible();
	await expect(
		page
			.getByText(currencyLabel(HR_PAYROLL_MONEY.monthlyGross), {
				exact: true,
			})
			.first()
	).toBeVisible();
	// The totals row prints plain two-decimal figures, and with zero deductions
	// the gross and net cells both carry the recorded amount.
	await expect(
		page.getByText(plainMoney(HR_PAYROLL_MONEY.monthlyGross), { exact: true })
	).toHaveCount(2);

	await openPayrollMonth(page, monthSlug);
	await sheetRow(page, hourly.fullName)
		.getByRole('link', { name: hourly.fullName, exact: true })
		.click();
	await expect(page).toHaveURL(/\/admin\/payroll\/slips\/\d+$/);
	await expect(
		page.getByText('AGREED HOURLY WAGE :', { exact: true })
	).toBeVisible();
	await expect(
		page.getByText('PAYABLE HOURS :', { exact: true })
	).toBeVisible();
	await expect(
		page
			.getByText(currencyLabel(HR_PAYROLL_MONEY.hourlyWage), {
				exact: true,
			})
			.first()
	).toBeVisible();
	await expect(page.getByText('v1', { exact: true })).toBeVisible();
	await expect(
		page.getByText(plainMoney(HR_PAYROLL_MONEY.hourlyGross), { exact: true })
	).toHaveCount(2);

	await openPayrollMonth(page, monthSlug);
	const downloadPromise = page.waitForEvent('download');
	await page
		.getByRole('button', { name: 'Download All PDFs', exact: true })
		.click();
	const pdfDownload = await downloadPromise;
	expect(pdfDownload.suggestedFilename()).toBe(
		`Payroll_Slips_${monthSlug}.pdf`
	);
	const pdfPath = await pdfDownload.path();
	if (!pdfPath) {
		throw new Error('Playwright did not retain the downloaded payroll PDF.');
	}
	await pdfDownload.saveAs(testInfo.outputPath('payroll-slips.pdf'));
	const pdf = await readFile(pdfPath);
	expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
	const pdfText = pdf.toString('latin1');
	for (const person of [monthly, hourly, blocker]) {
		expect(pdfText).toContain(person.fullName);
	}
	expect(pdfText).toContain('AGREED MONTHLY GROSS');
	expect(pdfText).toContain('AGREED HOURLY WAGE');
	expect(pdfText).toContain('PAYABLE HOURS');
	// The PDF's dense money cells are grouped, up-to-two-decimal figures with
	// no currency symbol, so the raw page text carries those exact strings.
	expect(pdfText).toContain('(50,000) Tj');
	expect(pdfText).toContain('(2,755) Tj');
	expect(pdfText).toContain('(40,000) Tj');

	const excelPromise = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Export Excel', exact: true }).click();
	const excelDownload = await excelPromise;
	expect(excelDownload.suggestedFilename()).toBe(
		`Payroll_Run_${monthSlug}.xlsx`
	);
	const excelPath = await excelDownload.path();
	if (!excelPath) {
		throw new Error('Playwright did not retain the downloaded workbook.');
	}
	await excelDownload.saveAs(testInfo.outputPath('payroll-run.xlsx'));
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.readFile(excelPath);
	const sheet = workbook.getWorksheet('Sheet1');
	if (!sheet) throw new Error('The payroll workbook has no Sheet1 sheet.');
	const headerRow = sheet.getRow(6);
	const headers = Array.from({ length: 42 }, (_, index) =>
		String(headerRow.getCell(index + 1).value ?? '')
	);
	const column = (label: string) => {
		const index = headers.indexOf(label);
		if (index < 0) throw new Error(`The workbook has no ${label} column.`);
		return index + 1;
	};
	const rowFor = (fullName: string) => {
		for (let rowNumber = 7; rowNumber <= sheet.rowCount; rowNumber++) {
			if (
				sheet.getRow(rowNumber).getCell(column('Full Name')).value === fullName
			) {
				return sheet.getRow(rowNumber);
			}
		}
		throw new Error(`The workbook has no ${fullName} row.`);
	};
	const monthlyRow = rowFor(monthly.fullName);
	expect(monthlyRow.getCell(column('PAY BASIS')).value).toBe('Monthly salary');
	expect(Number(monthlyRow.getCell(column('AGREED AMOUNT')).value)).toBe(
		HR_PAYROLL_MONEY.monthlyGross
	);
	expect(Number(monthlyRow.getCell(column('NET PAY')).value)).toBe(
		HR_PAYROLL_MONEY.monthlyGross
	);
	const hourlyRow = rowFor(hourly.fullName);
	expect(hourlyRow.getCell(column('PAY BASIS')).value).toBe('Hourly wage');
	expect(Number(hourlyRow.getCell(column('AGREED AMOUNT')).value)).toBe(
		HR_PAYROLL_MONEY.hourlyWage
	);
	expect(Number(hourlyRow.getCell(column('PAYABLE HOURS')).value)).toBe(
		HR_PAYROLL_MONEY.hourlyHours
	);
	expect(Number(hourlyRow.getCell(column('NET PAY')).value)).toBe(
		HR_PAYROLL_MONEY.hourlyGross
	);
	const blockerRow = rowFor(blocker.fullName);
	expect(blockerRow.getCell(column('PAY BASIS')).value).toBe('Monthly salary');
	expect(Number(blockerRow.getCell(column('AGREED AMOUNT')).value)).toBe(
		HR_PAYROLL_MONEY.blockerGross
	);
	expect(Number(blockerRow.getCell(column('NET PAY')).value)).toBe(
		HR_PAYROLL_MONEY.blockerGross
	);

	// The admin Timesheet report shows the submitted state and Payable Hours
	// beside the Employee's recorded work.
	await page.goto(
		`/reports/timesheet-report?employee_id=${hourly.employeeId}&month=${monthSlug}`
	);
	await expect(
		page.getByRole('heading', { name: 'Monthly Time Sheet', exact: true })
	).toBeVisible();
	const timesheetState = page.getByTestId('timesheet-submission-state');
	// The successful hourly slip payrolled the submission, and the report
	// renders payable hours with the app's two-decimal number format.
	await expect(timesheetState).toContainText('Payrolled');
	await expect(timesheetState).toContainText(
		`${plainMoney(HR_PAYROLL_MONEY.hourlyHours)} h submitted`
	);
	await expect(timesheetState).toContainText('Version 1');
});

// Actor: Payroll operator with payroll:read from the admin reference role and
// payroll:update directly on the user, never a super-admin.
// Starting state: An independent Payroll Run month already finalized, with one
// submitted, pending Payroll Slip and no payment date.
// Action: Choose an explicit payment date on the Payroll Run dashboard and
// choose Mark month paid, accepting the confirmation that names the batch.
// Proof: The derived header reads Paid, the slip's expanded details show that
// payment date and Paid, and the independent database read has the same date on
// the slip while the run stays finalized.
test('marking a finalized month paid records the chosen payment date', async ({
	page,
	db,
	namespace,
}) => {
	const seeded: PayrollOperationsFixture = await seedPayrollRunFixture(
		db,
		namespace,
		{ status: 'finalized' }
	);
	fixture = seeded;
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
	expect(before.slips[0]?.submittedAt).toBe(HR_SUBMITTED_AT);
	expect(before.slips[0]?.submittedBy).toBe(operator.userId);

	await signInThroughUi(page, operator);
	await openHrDestination(page, 'Payroll Run');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run/ })
	).toBeVisible();

	// The heading paints before the dashboard's first slips read settles, so the
	// month picker is only safe to drive once that read has replaced its loading
	// line with its own loaded status line.
	const slipsStatus = page
		.getByRole('status')
		.filter({ hasText: /Showing \d+ payroll employees? for / });
	await expect(slipsStatus).toBeVisible();

	await page.getByLabel('Month:', { exact: true }).fill(run.monthSlug);
	await expect(slipsStatus).toHaveText(
		`Showing 1 payroll employee for ${month}`
	);

	const header = page.getByRole('heading', { name: /^Payroll Run/ });
	await expect(header.getByText('Finalized', { exact: true })).toBeVisible();
	const row = page.getByRole('row').filter({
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

	let dialogMessage = '';
	page.once('dialog', async (dialog: Dialog) => {
		dialogMessage = dialog.message();
		await dialog.accept();
	});
	const marked = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/runs/mark-paid' &&
			response.request().method() === 'POST'
	);
	await page
		.getByRole('button', { name: 'Mark month paid', exact: true })
		.click();
	expect((await marked).status()).toBe(200);

	expect(dialogMessage).toContain(
		`Mark all 1 Payroll Slips for ${month} paid on ${paymentDate}?`
	);
	await expect(
		page.getByRole('status').filter({
			hasText: `1 Payroll Slip for ${month} marked paid on ${paymentDate}.`,
		})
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
		page.getByText(`Payment date: ${dateLabel(paymentDate)}`, {
			exact: true,
		})
	).toBeVisible();

	const stored = await readPayrollRunState(db, seeded);
	expect(stored.run?.status).toBe('finalized');
	expect(stored.run?.totalEmployees).toBe(1);
	expect(stored.run?.totalNetPay).toBe(45_000);
	expect(stored.slips).toEqual([
		{
			id: seeded.slip.id,
			employeeId: employee.employeeId,
			month: run.month,
			paymentStatus: 'paid',
			paymentDate,
			paymentReference: null,
			submittedAt: HR_SUBMITTED_AT,
			submittedBy: operator.userId,
			totalEarnings: 50_000,
			totalDeductions: 5_000,
			netPay: 45_000,
			employerCost: 50_000,
		},
	]);
	expect(stored.audits).toContainEqual({
		entityType: 'payroll_slip',
		entityId: seeded.slip.id,
		action: 'update',
		employeeId: employee.employeeId,
		payrollRunId: null,
	});
});
