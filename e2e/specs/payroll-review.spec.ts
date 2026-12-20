import { test, expect } from '../support/test.ts';
import type { Response } from '@playwright/test';
import { signInThroughUi } from '../support/auth.ts';
import {
	cleanupPayrollReviewFixture,
	readPayrollReviewState,
	seedPayrollReviewFixture,
	type PayrollReviewFixture,
} from '../fixtures/payroll-review.ts';
import {
	expectFrozenIdentityAtFinancialEnd,
	expectProjectionMatchesFixture,
	expectSlipDocument,
	expectStoredStateMatchesFixture,
	guardPayrollWrites,
	openSlipTab,
	payrollColumnIndexes,
	storedCountPattern,
	storedMoneyPattern,
	type PayrollProjectionPayload,
} from '../support/payroll-review-journey.ts';

/** Only the contract sentinels this journey reads, never the full catalog. */
const REVIEW_COLUMNS = [
	'Employee Code',
	'Full Name',
	'Total Days',
	'Days Present',
	'GROSS',
	'TOTAL DED',
	'NET SAL',
] as const;

let fixture: PayrollReviewFixture | null = null;

// The owned Next dev server compiles routes on first visit; assertions are not
// weakened, only the surrounding wall-clock budget accommodates that compile.
test.setTimeout(120_000);

test.afterEach(async ({ db }) => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await cleanupPayrollReviewFixture(db, owned);
});

// Actor: Payroll reviewer with payroll:read and no write permissions.
// Starting state: A recorded Payroll Slip and current attendance for the same employee and month.
// Action: Open the Employees view of the company sheet, expand the employee's attendance, open the Slip, walk its tabs, and return.
// Proof: The sheet shows current attendance beside the recorded money, the Slip's tabs keep that money, and both the run and directory views come back with their filters.
test('payroll review separates current attendance from recorded money', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedPayrollReviewFixture(db, namespace);
	const review = fixture;
	// The hook owns the payroll-only reference the ordinary admin reuses.
	expect(review.admin.roleOwned).toBe(false);

	const before = await readPayrollReviewState(db, review);
	expectStoredStateMatchesFixture(before, review);

	await signInThroughUi(page, {
		username: review.admin.username,
		password: review.admin.password,
	});
	const payrollWrites = guardPayrollWrites(page);

	const isCompanySheetProjection = (response: Response) => {
		if (response.request().method() !== 'GET') return false;
		const url = new URL(response.url());
		return (
			url.pathname === '/api/payroll/slips' &&
			url.searchParams.get('include') === 'company-sheet'
		);
	};
	const initialProjection = page.waitForResponse(isCompanySheetProjection);
	const projectionResponse = page.waitForResponse(
		(response) =>
			isCompanySheetProjection(response) &&
			new URL(response.url()).searchParams.get('month') === review.month
	);
	await page.goto('/admin/payroll');
	// The first query response proves the client is hydrated before the month changes.
	await initialProjection;
	const monthInput = page.getByLabel('Month:', { exact: true });
	await expect(monthInput).toBeVisible();
	await monthInput.fill(review.monthSlug);
	await expect(monthInput).toHaveValue(review.monthSlug);
	await expect(
		page
			.getByRole('group', { name: 'Pay stream' })
			.getByRole('button', { name: 'Payroll', exact: true })
	).toHaveAttribute('aria-pressed', 'true');

	// Overview is the default; the sheet lives in Employees, and selecting it
	// is a URL view, not local state.
	const runTabs = page.getByRole('tablist', { name: 'Payroll Run' });
	await expect(
		runTabs.getByRole('tab', { name: 'Overview', exact: true })
	).toHaveAttribute('aria-selected', 'true');
	const employeesTab = runTabs.getByRole('tab', {
		name: 'Employees',
		exact: true,
	});
	await employeesTab.click();
	await expect(employeesTab).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === '/admin/payroll' &&
			url.searchParams.get('month') === review.monthSlug &&
			url.searchParams.get('view') === 'employees'
	);

	const response = await projectionResponse;
	expect(response.ok()).toBe(true);
	expectProjectionMatchesFixture(
		(await response.json()) as PayrollProjectionPayload,
		review
	);

	const sheet = page.getByRole('region', { name: 'Company payroll sheet' });
	await expect(sheet).toBeVisible();
	await expect(
		page.getByText('Live attendance · Saved pay', { exact: true })
	).toBeVisible();
	const nameLink = sheet.getByRole('link', {
		name: review.employee.fullName,
		exact: true,
	});
	await expect(nameLink).toBeVisible();
	const employeeRow = sheet
		.getByRole('row')
		.filter({ hasText: review.employee.fullName });
	const indexes = await payrollColumnIndexes(sheet, REVIEW_COLUMNS);
	const cells = employeeRow.getByRole('cell');
	await expect(cells.nth(indexes['Total Days'])).toHaveText('31.00');
	await expect(cells.nth(indexes['Days Present'])).toHaveText('5.50');
	await expect(cells.nth(indexes['GROSS'])).toHaveText('₹44,000.00');
	await expect(cells.nth(indexes['TOTAL DED'])).toHaveText('₹5,275.00');
	await expect(cells.nth(indexes['NET SAL'])).toHaveText('₹38,725.00');

	await page
		.getByRole('button', {
			name: `Expand attendance and deduction details for ${review.employee.fullName}`,
		})
		.click();
	const details = page.getByRole('region', { name: 'Current attendance' });
	await expect(details).toBeVisible();
	await expect(
		details.getByRole('heading', {
			name: 'Current attendance',
			exact: true,
		})
	).toBeVisible();
	await expect(
		details.getByRole('heading', { name: 'Attendance', exact: true })
	).toBeVisible();
	await expect(
		details.getByText('Outside Employment', { exact: true }).locator('xpath=..')
	).toContainText('20.00');
	await expect(
		details.getByText('LWP Days', { exact: true }).locator('xpath=..')
	).toContainText('2.50');

	await details.getByText('Attendance breakdown', { exact: true }).click();
	// The Unpaid bucket is the UL record (1.00). LWP Days is the separate
	// Unpaid Leave + Absent figure (1.00 + 1.50), rendered as its own Stat.
	await expect(
		details.getByText('Unpaid leave', { exact: true }).locator('xpath=..')
	).toContainText('1.00');
	await expect(
		details
			.getByText('MLWF (labour welfare)', { exact: true })
			.locator('xpath=..')
	).toContainText('₹25.00');
	await expect(
		details
			.getByText('Other deductions (combined)', { exact: true })
			.locator('xpath=..')
	).toContainText('₹1,250.00');

	await expectFrozenIdentityAtFinancialEnd(
		sheet,
		employeeRow,
		indexes,
		'₹38,725.00'
	);

	await nameLink.click();

	// The slip's tabs are the review surface; Print Preview owns the document.
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === `/admin/payroll/slips/${review.employee.slip.id}` &&
			url.searchParams.get('from') === 'run'
	);
	const slipDetails = await openSlipTab(page, 'Details');
	await expect(slipDetails).toContainText(review.employee.fullName);
	await expect(slipDetails).toContainText(review.employee.employeeCode);
	await expect(slipDetails).toContainText(
		storedMoneyPattern(review.employee.slip.stored.gross)
	);

	const paymentDays = await openSlipTab(page, 'Payment Days');
	await expect(paymentDays).toContainText(
		storedCountPattern(review.employee.slip.snapshot.daysPresent)
	);

	// Earnings & Deductions carries gross and total deductions; net pay is
	// asserted in its own tab below, not here.
	const earnings = await openSlipTab(page, 'Earnings & Deductions');
	for (const amount of [
		review.expected.money.gross,
		review.expected.money.totalDeductions,
	]) {
		await expect(earnings).toContainText(storedMoneyPattern(amount));
	}

	const netPay = await openSlipTab(page, 'Net Pay Info');
	await expect(netPay).toContainText(
		storedMoneyPattern(review.expected.money.netSal)
	);

	const printPreview = await openSlipTab(page, 'Print Preview');
	await expectSlipDocument(page, printPreview, review);

	// Actor: the same reviewer. Action: step back from the Slip to the Payroll
	// Run, open the Slip directory, search for the Employee, open their Slip,
	// and return. Proof: the directory keeps the month and the search text.
	await page
		.getByRole('link', { name: 'Back to Payroll Run', exact: true })
		.click();
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === '/admin/payroll' &&
			url.searchParams.get('month') === review.monthSlug &&
			url.searchParams.get('stream') === 'payroll' &&
			url.searchParams.get('view') === 'employees'
	);
	await expect(
		page
			.getByRole('tablist', { name: 'Payroll Run' })
			.getByRole('tab', { name: 'Employees', exact: true })
	).toHaveAttribute('aria-selected', 'true');
	await expect(sheet).toBeVisible();
	await page.getByRole('link', { name: 'Payroll Slips', exact: true }).click();
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === '/admin/payroll/slips' &&
			url.searchParams.get('month') === review.monthSlug &&
			url.searchParams.get('stream') === 'payroll'
	);
	const directorySearch = page.getByRole('searchbox', {
		name: 'Search employees',
	});
	await directorySearch.fill(review.employee.fullName);
	await expect(directorySearch).toHaveValue(review.employee.fullName);
	await expect(page).toHaveURL(
		(url) => url.searchParams.get('q') === review.employee.fullName
	);
	const employeeSlipRow = page
		.getByRole('row')
		.filter({ hasText: review.employee.fullName });
	await employeeSlipRow
		.getByRole('link', {
			name: `View slip for ${review.employee.fullName}`,
		})
		.click();
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === `/admin/payroll/slips/${review.employee.slip.id}` &&
			url.searchParams.get('from') === 'slips' &&
			url.searchParams.get('month') === review.monthSlug &&
			url.searchParams.get('stream') === 'payroll' &&
			url.searchParams.get('q') === review.employee.fullName
	);
	await page.getByRole('link', { name: 'Back to Payroll Slips' }).click();
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === '/admin/payroll/slips' &&
			url.searchParams.get('month') === review.monthSlug &&
			url.searchParams.get('stream') === 'payroll' &&
			url.searchParams.get('q') === review.employee.fullName
	);
	await expect(page.getByLabel('Month:', { exact: true })).toHaveValue(
		review.monthSlug
	);
	await expect(
		page
			.getByRole('group', { name: 'Pay stream' })
			.getByRole('button', { name: 'Payroll', exact: true })
	).toHaveAttribute('aria-pressed', 'true');
	await expect(directorySearch).toHaveValue(review.employee.fullName);
	await expect(employeeSlipRow).toBeVisible();

	const after = await readPayrollReviewState(db, review);
	expect(after).toEqual(before);
	expect(payrollWrites.violations).toEqual([]);
});
