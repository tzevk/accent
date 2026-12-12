import { test, expect } from '../support/test.ts';
import {
	readSalaryProfilesState,
	type SalaryProfilesFixture,
} from '../fixtures/salary-profiles.ts';
import {
	expectNoSalaryWrites,
	expectExplicitZeroAgreement,
	expectReadOnlySalaryHistory,
	expectSeededUsedAgreementState,
	expectZeroAgreementState,
	openSalaryProfileEditor,
	signInAsEditor,
	signInAsReader,
} from '../support/salary-profile-journey.ts';

// The owned Next dev server compiles routes on first visit. Every assertion
// still waits for its observable result; this only bounds compilation time.
test.setTimeout(300_000);

// Actor: Payroll reader whose role grants exactly payroll:read.
// Starting state: Fixture Employee with one current agreement already recorded as used by payroll.
// Action: Sign in through /signin and open that Employee's salary editor.
// Proof: Salary history shows the exact persisted agreement as used and read-only, no write control exists, and every salary row is unchanged.
test('a read-only payroll role sees used salary history without write controls', async ({
	page,
	db,
	runtime,
	salaryProfiles,
}) => {
	const fixture: SalaryProfilesFixture = salaryProfiles;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	const before = await readSalaryProfilesState(db, fixture);
	expectSeededUsedAgreementState(before, fixture);

	await signInAsReader(page, fixture);
	await expectReadOnlySalaryHistory(page, fixture, runtime.artifactsDir);

	const after = await readSalaryProfilesState(db, fixture);
	expectNoSalaryWrites(before, after);
});

// Actor: Payroll editor with payroll read/create/update/delete and no employees:*.
// Starting state: Fixture Employee with a stored monthly agreement whose CTC is exactly zero and whose legacy amounts are unset.
// Action: Sign in through /signin and open that Employee's salary editor at the seeded zero month.
// Proof: The estimate reads ₹0.00 as a recorded CTC rather than "not recorded", and the stored zero row stays exact with no use or slip.
test('a stored zero CTC reads as a recorded amount, not missing terms', async ({
	page,
	db,
	salaryProfiles,
}) => {
	const fixture: SalaryProfilesFixture = salaryProfiles;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	const before = await readSalaryProfilesState(db, fixture);
	expectZeroAgreementState(before, fixture);

	await signInAsEditor(page, fixture);
	await expectExplicitZeroAgreement(page, fixture);

	const after = await readSalaryProfilesState(db, fixture);
	expectNoSalaryWrites(before, after);
});

// Actor: Payroll editor with payroll read/create/update/delete.
// Starting state: Fixture Employee with a current agreement already used by payroll.
// Action: Sign in through /signin, open the salary editor by deep link, and
// submit the previous editor's correct command through the real route.
// Proof: The legacy editor is read-only for every caller — no create, edit,
// revision or cancel control exists, the route answers 409
// legacy_salary_profile_read_only for the editor identity, and no agreement,
// audit, use, slip or timeline row changes. (The unsaved-draft guard belonged
// to the writable legacy editor; with legacy writes refused by construction
// there is no draft left to guard, so this test pins the read-only outcome
// instead of driving a revision form that no longer exists.)
test('a payroll editor sees the previous salary profile as read-only and the route refuses writes', async ({
	page,
	db,
	salaryProfiles,
}) => {
	const fixture: SalaryProfilesFixture = salaryProfiles;
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });

	const before = await readSalaryProfilesState(db, fixture);
	expectSeededUsedAgreementState(before, fixture);

	await signInAsEditor(page, fixture);
	await openSalaryProfileEditor(
		page,
		fixture,
		fixture.employees.used,
		fixture.asOfDate
	);
	await expect(
		page.getByText(
			'Your role can read salary profiles but cannot change them.',
			{ exact: true }
		)
	).toBeVisible();
	for (const label of [
		'Create Salary Profile',
		'Edit agreement',
		'New Salary Revision',
		'Cancel scheduled agreement',
	]) {
		await expect(
			page.getByRole('button', { name: label, exact: true })
		).toHaveCount(0);
	}

	// The previous editor's command surface is refused by the real handler
	// in this signed-in session, with the named read-only code.
	const refused = await page.evaluate(async () => {
		const response = await fetch('/api/payroll/salary-profile', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'correct' }),
		});
		return {
			status: response.status,
			body: (await response.json()) as {
				success?: boolean;
				error?: string;
				code?: string;
			},
		};
	});
	expect(refused.status).toBe(409);
	expect(refused.body.success).toBe(false);
	expect(refused.body.code).toBe('legacy_salary_profile_read_only');
	expect(refused.body.error).toContain(
		'Previous Salary Profiles are read-only'
	);

	const after = await readSalaryProfilesState(db, fixture);
	expectNoSalaryWrites(before, after);
});
