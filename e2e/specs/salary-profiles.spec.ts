import { test, expect } from '../support/test.ts';
import type { Page } from '@playwright/test';
import {
	ACTIVATED_AS_OF_DATE,
	ACTIVATED_BASIC,
	ACTIVATED_EARLIER_GROSS,
	ACTIVATED_EARLIER_MONTH,
	ACTIVATED_EARLIER_MONTH_SLUG,
	ACTIVATED_EARLIER_NET_PAY,
	ACTIVATED_EARLIER_PF,
	ACTIVATED_EMPLOYER_COST,
	ACTIVATED_GROSS,
	ACTIVATED_GRATUITY,
	ACTIVATED_HRA,
	ACTIVATED_MONTH,
	ACTIVATED_MONTH_SLUG,
	ACTIVATED_NET_PAY,
	ACTIVATED_PF,
	ACTIVATED_PF_EMPLOYER,
	ACTIVATED_REVISION_BASIC,
	ACTIVATED_REVISION_MONTH,
	ACTIVATED_START_MONTH,
	ACTIVATED_TOTAL_DEDUCTIONS,
	readActivatedSalaryProfilesState,
	readSalaryProfilesState,
	seedActivatedSalaryProfilesFixture,
	type ActivatedSalaryProfilesFixture,
	type SalaryProfilesFixture,
} from '../fixtures/salary-profiles.ts';
import { payrollColumnIndexes } from '../support/payroll-review-journey.ts';
import {
	captureDesktopAndMobileEditor,
	expectFixtureDirectory,
	expectInitialState,
	openEmployeeFromDirectory,
	openSalaryProfileEditor,
	openSalaryProfilesThroughPayrollMenu,
	refreshSalarySession,
	signInAsEditor,
} from '../support/salary-profile-journey.ts';

// The owned Next dev server compiles routes on first visit. Every assertion
// still waits for its observable result; this only bounds compilation time.
test.setTimeout(300_000);

/** The monthly fixed components reviewed into the copied agreement. */
const ACTIVATED_COMPONENTS = [
	{ code: 'basic', kind: 'earning', amount: ACTIVATED_BASIC },
	{ code: 'hra', kind: 'earning', amount: ACTIVATED_HRA },
	{ code: 'pf', kind: 'deduction', amount: ACTIVATED_PF },
	{
		code: 'pf_employer',
		kind: 'employer_contribution',
		amount: ACTIVATED_PF_EMPLOYER,
	},
	{
		code: 'gratuity',
		kind: 'employer_contribution',
		amount: ACTIVATED_GRATUITY,
	},
] as const;

interface ActivatedGenerateBody {
	success?: boolean;
	error?: string;
	code?: string;
	data?: { id?: number; employee_id?: number; month?: string };
	run?: { id?: number };
}

/**
 * Generate January 2040 for the activated Employee through the real route
 * handler in the signed-in browser session (the Payroll Run page exposes
 * only all-population Generate; the single-Employee mode is the route's
 * documented contract). The server resolves the reviewed statutory selection.
 */
async function generateActivatedThroughBrowser(
	page: Page,
	activated: ActivatedSalaryProfilesFixture
): Promise<Readonly<{ status: number; body: ActivatedGenerateBody }>> {
	return page.evaluate(
		async (input: { employeeId: number; month: string }) => {
			const response = await fetch('/api/payroll/generate', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					employee_id: input.employeeId,
					month: input.month,
				}),
			});
			return {
				status: response.status,
				body: (await response.json()) as ActivatedGenerateBody,
			};
		},
		{
			employeeId: activated.employee.id,
			month: ACTIVATED_MONTH,
		}
	);
}

async function expectCompanySheetAmounts(
	page: Page,
	activated: ActivatedSalaryProfilesFixture,
	monthSlug: string,
	monthDate: string,
	expected: Readonly<{ gross: string; deductions: string; net: string }>
): Promise<void> {
	// Await the default-month response first so the client is hydrated
	// before the month changes; otherwise the fill can be overwritten.
	const initialResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'GET' &&
			new URL(response.url()).pathname === '/api/payroll/slips'
	);
	await page.goto('/admin/payroll');
	await initialResponse;
	await expect(
		page.getByRole('heading', { name: /^Payroll Run.*$/ })
	).toBeVisible();
	const slipsResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'GET' &&
			new URL(response.url()).pathname === '/api/payroll/slips' &&
			new URL(response.url()).searchParams.get('month') === monthDate
	);
	await page.getByLabel('Month:', { exact: true }).fill(monthSlug);
	await slipsResponse;
	const sheet = page.getByRole('region', { name: 'Company payroll sheet' });
	await expect(sheet).toBeVisible();
	const row = sheet
		.getByRole('row')
		.filter({ hasText: activated.employee.fullName });
	await expect(row).toBeVisible();
	const indexes = await payrollColumnIndexes(sheet, [
		'GROSS',
		'TOTAL DED',
		'NET SAL',
	] as const);
	const cells = row.getByRole('cell');
	await expect(cells.nth(indexes.GROSS)).toHaveText(expected.gross);
	await expect(cells.nth(indexes['TOTAL DED'])).toHaveText(expected.deductions);
	await expect(cells.nth(indexes['NET SAL'])).toHaveText(expected.net);
}

// Actor: Payroll editor with payroll read/create/update/delete and no employees:*.
// Starting state: Legacy fixture plus the activated section — an Employee whose
// only agreement is a legacy monthly profile, one recorded December 2039 slip,
// draft January 2040 Payroll Run, and the seeded settings/selection evidence.
// Action: Directory and missing-editor reads, then in the Payroll Agreements
// panel copy the previous profile (unreviewed), generate (blocked), review
// explicit monthly terms, generate January, record a February revision, and
// regenerate January. Legacy salary-profile commands are read-only (409), so
// no legacy mutation is exercised anywhere in this journey.
// Proof: The copied agreement starts unreviewed and blocks with its named
// blocker; after review January prices exactly from the reviewed terms on the
// pre-existing run row; the revision closes January without repricing it or
// the December slip; independent reads show the legacy rows byte-identical
// throughout and the recorded slips unchanged.
test('salary profiles copy, review and revise into activated payroll without touching legacy rows', async ({
	page,
	db,
	runtime,
	salaryProfiles,
}) => {
	const fixture: SalaryProfilesFixture = salaryProfiles;

	// Fail closed unless the group server pin reached this process: without
	// PAYROLL_FRAPPE_START_MONTH=2040-01 the server prices January through
	// the legacy calculator and every activated assertion below is void.
	// The pin is declared in scripts/e2e/groups.ts (salary-profiles group)
	// and must be merged into the owned server env by cli.ts/environment.ts.
	expect(
		process.env.PAYROLL_FRAPPE_START_MONTH,
		'PAYROLL_FRAPPE_START_MONTH must be pinned to 2040-01 for the salary-profiles group server (see scripts/e2e/groups.ts)'
	).toBe(ACTIVATED_START_MONTH);

	const initial = await readSalaryProfilesState(db, fixture);
	expectInitialState(initial, fixture);

	const activated = await seedActivatedSalaryProfilesFixture(db, fixture);
	const before = await readActivatedSalaryProfilesState(db, fixture);
	expect(before.payrollAgreements).toEqual([]);
	expect(before.legacyAgreements).toHaveLength(1);
	expect(before.legacyAgreements[0]?.id).toBe(activated.legacyProfileId);
	expect(before.legacyAgreements[0]?.employerCost).toBe(
		ACTIVATED_EMPLOYER_COST
	);
	expect(before.legacyAgreements[0]?.effectiveFrom).toBe('2039-01-01');
	expect(before.slips).toHaveLength(1);
	expect(before.slips[0]?.id).toBe(activated.earlierSlipId);
	expect(before.slips[0]?.month).toBe(ACTIVATED_EARLIER_MONTH);
	expect(before.slips[0]?.gross).toBe(ACTIVATED_EARLIER_GROSS);
	expect(before.slips[0]?.netPay).toBe(ACTIVATED_EARLIER_NET_PAY);
	expect(before.slips[0]?.salaryProfileSource).toBe('employee_salary_profile');
	expect(before.run).toMatchObject({
		id: activated.runId,
		month: 1,
		year: 2040,
		status: 'draft',
	});
	expect(before.provenanceCount).toBe(0);

	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await signInAsEditor(page, fixture);
	await openSalaryProfilesThroughPayrollMenu(page);
	await expectFixtureDirectory(page, fixture, runtime.artifactsDir);

	// The missing Employee keeps the "no agreement" read, and the previous
	// editor offers no create/edit control: legacy commands are read-only.
	await openEmployeeFromDirectory(
		page,
		fixture,
		fixture.employees.noProfile.id
	);
	await expect(
		page.getByRole('heading', { name: 'No salary agreement', exact: true })
	).toBeVisible();
	await expect(page.getByText(/No agreement covers/).first()).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Create Salary Profile', exact: true })
	).toHaveCount(0);
	await expect(
		page.getByRole('button', { name: 'Edit agreement', exact: true })
	).toHaveCount(0);
	await expect(page.getByText(/No Payroll Agreements yet/)).toBeVisible();

	// Each phase gets its own session budget; the limiter is per session.
	await refreshSalarySession(page, fixture);
	await openSalaryProfileEditor(
		page,
		fixture,
		activated.employee,
		ACTIVATED_AS_OF_DATE
	);
	await expect(page.getByText(/No Payroll Agreements yet/)).toBeVisible();
	await expect(
		page.getByRole('button', {
			name: 'Create Salary Profile',
			exact: true,
		})
	).toHaveCount(0);

	// Copy: the previous profile becomes one unreviewed Payroll Agreement
	// whose snapshot values stay references, never pay terms.
	await page
		.getByRole('button', {
			name: 'Copy previous Salary Profiles',
			exact: true,
		})
		.click();
	await expect(
		page.getByText(/Copied 1 previous Salary Profile\(s\) as unreviewed/)
	).toBeVisible();
	const afterCopy = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterCopy.legacyAgreements).toEqual(before.legacyAgreements);
	expect(afterCopy.payrollAgreements).toHaveLength(1);
	const copied = afterCopy.payrollAgreements[0];
	if (!copied) throw new Error('Expected the copied Payroll Agreement row.');
	expect(copied.legacyProfileId).toBe(activated.legacyProfileId);
	expect(copied.terms).toBeNull();
	expect(copied.reviewedBy).toBeNull();
	expect(copied.effectiveFrom).toBe('2039-01-01');
	expect(afterCopy.slips).toEqual(before.slips);

	const copiedItem = page.locator('li').filter({
		has: page.getByRole('heading', {
			name: `Agreement #${copied.id}`,
			exact: true,
		}),
	});
	await expect(copiedItem).toContainText('Unreviewed');
	await expect(copiedItem).toContainText(
		`Copied from previous Salary Profile #${activated.legacyProfileId}`
	);
	await expect(copiedItem).toContainText(
		'Recorded references, not reviewed pay terms:'
	);
	await expect(copiedItem).toContainText('₹79,600.00');

	// Blocked first: the unreviewed copy must not price January, and the
	// refusal names the agreement instead of falling back to legacy CTC.
	const blocked = await generateActivatedThroughBrowser(page, activated);
	expect(blocked.status).toBe(422);
	expect(blocked.body.success).toBe(false);
	expect(blocked.body.code).toBe('agreement_unreviewed');
	expect(blocked.body.error).toContain(
		`Review payroll agreement #${copied.id} before calculating pay.`
	);
	const afterBlocked = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterBlocked.legacyAgreements).toEqual(before.legacyAgreements);
	expect(afterBlocked.payrollAgreements).toEqual(afterCopy.payrollAgreements);
	expect(afterBlocked.slips).toEqual(before.slips);
	expect(afterBlocked.provenanceCount).toBe(0);

	// Review: enter the explicit monthly fixed terms in the panel form.
	await copiedItem
		.getByRole('button', {
			name: `Review agreement #${copied.id}`,
			exact: true,
		})
		.click();
	const reviewForm = page.getByRole('form', {
		name: `Review agreement #${copied.id}`,
		exact: true,
	});
	await expect(reviewForm).toBeVisible();
	await expect(
		reviewForm.getByLabel('Effective from', { exact: true })
	).toHaveValue('2039-01-01');
	await expect(reviewForm.getByLabel('Pay basis', { exact: true })).toHaveValue(
		'monthly'
	);
	await expect(
		reviewForm.getByLabel('Pay stream', { exact: true })
	).toHaveValue('payroll');
	for (const [index, component] of ACTIVATED_COMPONENTS.entries()) {
		const n = index + 1;
		await reviewForm
			.getByRole('button', { name: 'Add component', exact: true })
			.click();
		await reviewForm
			.getByLabel(`Component ${n} code`, { exact: true })
			.fill(component.code);
		await reviewForm
			.getByLabel(`Component ${n} kind`, { exact: true })
			.selectOption(component.kind);
		await reviewForm
			.getByLabel(`Component ${n} proration`, { exact: true })
			.selectOption('fixed');
		await reviewForm
			.getByLabel(`Component ${n} amount`, { exact: true })
			.fill(String(component.amount));
	}
	await reviewForm
		.getByRole('button', { name: 'Save reviewed terms', exact: true })
		.click();
	await expect(
		page.getByText('Payroll agreement reviewed and saved.', { exact: true })
	).toBeVisible();
	await expect(copiedItem).toContainText('Reviewed terms:');
	await expect(copiedItem).toContainText('basic (earning)');
	await expect(copiedItem).toContainText('₹50,000.00');

	const afterReview = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterReview.legacyAgreements).toEqual(before.legacyAgreements);
	const reviewed = afterReview.payrollAgreements[0];
	if (!reviewed) throw new Error('Expected the reviewed Payroll Agreement.');
	expect(reviewed.terms).toMatchObject({
		payBasis: 'monthly',
		payStream: 'payroll',
		components: ACTIVATED_COMPONENTS.map((component) => ({
			code: component.code,
			kind: component.kind,
			proration: 'fixed',
		})),
	});
	expect(reviewed.reviewedBy).toBe(fixture.editor.userId);
	expect(afterReview.slips).toEqual(before.slips);

	// Generate January on the pre-existing run row: exact reviewed amounts,
	// sourced to payroll_agreements, with provenance recorded once.
	const created = await generateActivatedThroughBrowser(page, activated);
	expect(created.status).toBe(201);
	expect(created.body.success).toBe(true);
	expect(created.body.data?.employee_id).toBe(activated.employee.id);
	expect(String(created.body.data?.month)).toContain(ACTIVATED_MONTH_SLUG);
	expect(created.body.run?.id).toBe(activated.runId);

	const afterGeneration = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterGeneration.legacyAgreements).toEqual(before.legacyAgreements);
	expect(afterGeneration.slips).toHaveLength(2);
	const januarySlip = afterGeneration.slips.find(
		(slip) => slip.month === ACTIVATED_MONTH
	);
	if (!januarySlip) throw new Error('Expected the January 2040 slip row.');
	expect(januarySlip.gross).toBe(ACTIVATED_GROSS);
	expect(januarySlip.totalEarnings).toBe(ACTIVATED_GROSS);
	expect(januarySlip.totalDeductions).toBe(ACTIVATED_TOTAL_DEDUCTIONS);
	expect(januarySlip.netPay).toBe(ACTIVATED_NET_PAY);
	expect(januarySlip.employerCost).toBe(ACTIVATED_EMPLOYER_COST);
	expect(januarySlip.salaryProfileSource).toBe('payroll_agreements');
	expect(januarySlip.salaryProfileId).toBe(copied.id);
	expect(januarySlip.salaryType).toBe('monthly');
	expect(afterGeneration.provenanceCount).toBe(1);
	expect(
		afterGeneration.slips.filter(
			(slip) => slip.month === ACTIVATED_EARLIER_MONTH
		)
	).toEqual(before.slips);
	expect(afterGeneration.run).toEqual(before.run);

	await expectCompanySheetAmounts(
		page,
		activated,
		ACTIVATED_MONTH_SLUG,
		ACTIVATED_MONTH,
		{
			gross: '₹70,000.00',
			deductions: '₹6,000.00',
			net: '₹64,000.00',
		}
	);

	// Dated revision for February: the reviewed January agreement closes
	// the day before, and January keeps its recorded amounts.
	await openSalaryProfileEditor(
		page,
		fixture,
		activated.employee,
		ACTIVATED_AS_OF_DATE
	);
	await copiedItem
		.getByRole('button', {
			name: `Record dated revision for agreement #${copied.id}`,
			exact: true,
		})
		.click();
	const revisionForm = page.getByRole('form', {
		name: `Record a dated revision from agreement #${copied.id}`,
		exact: true,
	});
	await expect(revisionForm).toBeVisible();
	await revisionForm
		.getByLabel('Effective from', { exact: true })
		.fill(ACTIVATED_REVISION_MONTH);
	await revisionForm
		.getByLabel('Component 1 amount', { exact: true })
		.fill(String(ACTIVATED_REVISION_BASIC));
	await revisionForm
		.getByRole('button', { name: 'Save dated revision', exact: true })
		.click();
	await expect(
		page.getByText('Payroll agreement reviewed and saved.', { exact: true })
	).toBeVisible();

	const afterRevision = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterRevision.legacyAgreements).toEqual(before.legacyAgreements);
	expect(afterRevision.payrollAgreements).toHaveLength(2);
	const januaryAgreement = afterRevision.payrollAgreements.find(
		(row) => row.id === copied.id
	);
	const februaryAgreement = afterRevision.payrollAgreements.find(
		(row) => row.id !== copied.id
	);
	if (!januaryAgreement || !februaryAgreement) {
		throw new Error('Expected January and February Payroll Agreements.');
	}
	expect(januaryAgreement.effectiveTo).toBe('2040-01-31');
	expect(
		(
			januaryAgreement.terms?.components as Array<{
				code: string;
				amount?: string;
			}>
		).map((component) => [component.code, Number(component.amount)])
	).toEqual([
		['basic', ACTIVATED_BASIC],
		['hra', ACTIVATED_HRA],
		['pf', ACTIVATED_PF],
		['pf_employer', ACTIVATED_PF_EMPLOYER],
		['gratuity', ACTIVATED_GRATUITY],
	]);
	expect(februaryAgreement.effectiveFrom).toBe(ACTIVATED_REVISION_MONTH);
	expect(februaryAgreement.legacyProfileId).toBeNull();
	expect(
		(
			februaryAgreement.terms?.components as Array<{
				code: string;
				amount?: string;
			}>
		)[0]
	).toMatchObject({ code: 'basic' });
	expect(
		Number(
			(
				februaryAgreement.terms?.components as Array<{
					amount?: string;
				}>
			)[0]?.amount
		)
	).toBe(ACTIVATED_REVISION_BASIC);
	expect(afterRevision.slips).toEqual(afterGeneration.slips);

	// Regenerating January refuses as already recorded and writes nothing:
	// neither the January slip nor the earlier December slip moves.
	const regenerated = await generateActivatedThroughBrowser(page, activated);
	expect(regenerated.status).toBe(409);
	expect(regenerated.body.error).toContain('already exists');
	const afterRegeneration = await readActivatedSalaryProfilesState(db, fixture);
	expect(afterRegeneration.slips).toEqual(afterRevision.slips);
	expect(afterRegeneration.legacyAgreements).toEqual(before.legacyAgreements);
	expect(afterRegeneration.provenanceCount).toBe(1);

	// The earlier recorded slip stays visible at its stored amounts.
	await expectCompanySheetAmounts(
		page,
		activated,
		ACTIVATED_EARLIER_MONTH_SLUG,
		ACTIVATED_EARLIER_MONTH,
		{
			gross: '₹41,000.00',
			deductions: '₹5,000.00',
			net: '₹36,000.00',
		}
	);
	await page
		.getByRole('link', { name: activated.employee.fullName, exact: true })
		.click();
	await expect(page).toHaveURL(
		new RegExp(`/admin/payroll/slips/${activated.earlierSlipId}$`)
	);
	await expect(
		page.getByRole('heading', { name: 'Payroll Slip', exact: true })
	).toBeVisible();
	await expect(
		page.getByRole('cell', { name: activated.employee.fullName, exact: true })
	).toBeVisible();
	await expect(
		page
			.getByRole('row')
			.filter({
				has: page.getByRole('cell', { name: 'PROVIDENT FUND', exact: true }),
			})
			.getByRole('cell', {
				name: ACTIVATED_EARLIER_PF.toFixed(2),
				exact: true,
			})
	).toBeVisible();
	await expect(
		page
			.getByRole('row')
			.filter({
				has: page.getByRole('cell', {
					name: 'NET SALARY PAYABLE',
					exact: true,
				}),
			})
			.getByRole('cell', {
				name: ACTIVATED_EARLIER_NET_PAY.toFixed(2),
				exact: true,
			})
	).toBeVisible();
	await expect(
		page.getByText(/^CTC :$/).locator('xpath=following-sibling::td[1]')
	).toContainText('46100');

	const final = await readActivatedSalaryProfilesState(db, fixture);
	expect(final.legacyAgreements).toEqual(before.legacyAgreements);
	expect(
		final.slips.filter((slip) => slip.month === ACTIVATED_EARLIER_MONTH)
	).toEqual(before.slips);
	expect(final.slips).toEqual(afterRevision.slips);
	expect(final.run).toEqual(before.run);

	await captureDesktopAndMobileEditor(page, fixture, runtime.artifactsDir);
});
