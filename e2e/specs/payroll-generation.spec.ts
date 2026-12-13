import { test, expect } from '../support/test.ts';
import {
	readPayrollGenerationState,
	seedPayrollGenerationFixture,
	setMonthlyEarnings,
	GENERATION_HOURLY_WAGE,
	GENERATION_MONTHLY_EARNINGS,
	GENERATION_OVERTIME_RATE,
	type PayrollGenerationFixture,
	type PayrollGenerationSlipRow,
} from '../fixtures/payroll-generation.ts';
import {
	expectSlipListedOnPayrollRun,
	postGenerate,
	postGenerateConcurrently,
	readReadiness,
	signInAsGenerationOperator,
} from '../support/payroll-generation-journey.ts';

// The owned Next dev server compiles routes on first visit. Every assertion
// still waits for its observable result; this only bounds compilation time.
test.setTimeout(300_000);

function snapshotOf(slip: PayrollGenerationSlipRow | undefined): {
	version?: number;
	pay_terms?: {
		pay_basis?: string;
		monthly_earnings?: number | null;
		hourly_wage?: number | null;
		overtime_rate?: number | null;
	};
	monthly_preview?: { monthly_earnings_prorated?: number | null } | null;
	overtime_preview?: {
		totals?: {
			regular_amount?: number | null;
			overtime_amount?: number | null;
			total_amount?: number | null;
		};
	} | null;
	earnings?: {
		monthly_earnings_prorated?: number | null;
		hourly_regular_amount?: number | null;
		hourly_overtime_amount?: number | null;
		hourly_total_amount?: number | null;
	};
	totals?: { total_earnings?: number };
} {
	return (slip?.calculationSnapshot ?? {}) as never;
}

// Actor: Payroll operator with payroll read/create/update (never super-admin).
// Starting state: One month with a monthly-basis, an hourly-basis and a
// CTC-only Employee, each with explicit profile terms (or none), statutory
// eligibility explicitly not applicable (no Basic/DA PF wage base is
// recorded, so PF must not be marked applicable), and valid attendance +
// project time evidence for every working day.
// Action: Generate the whole month in one request.
// Proof: The two explicit-terms employees get version-1 snapshot drafts
// priced from those terms (never CTC); the CTC-only employee is named in
// results.failures with pay_basis_missing and gets no slip or use row.
test('mixed generation prices explicit terms and names the CTC-only blocker', async ({
	page,
	db,
	namespace,
}) => {
	const fixture: PayrollGenerationFixture =
		await seedPayrollGenerationFixture(db, namespace);
	try {
		page.setDefaultNavigationTimeout(60_000);
		await signInAsGenerationOperator(page, fixture);

		const generated = await postGenerate(page, {
			month: fixture.month,
			all: true,
		});
		expect(generated.status).toBe(200);
		expect(generated.body.success).toBe(true);
		expect(generated.body.results?.success).toBe(2);
		expect(generated.body.results?.failed).toBe(1);
		const failures = generated.body.results?.failures ?? [];
		expect(failures).toHaveLength(1);
		expect(failures[0].employee_id).toBe(fixture.ctcOnly.id);
		expect(failures[0].employee_name).toBe(fixture.ctcOnly.name);
		expect(failures[0].code).toBe('pay_basis_missing');
		expect(failures[0].reason).toBe(failures[0].code);
		expect(failures[0].message).toContain('Pay Basis');
		expect(
			(failures[0].blockers ?? []).map((blocker) => blocker.code)
		).toContain('pay_basis_missing');
		// Legacy errors[] mirror carries the same employee and message.
		expect(generated.body.results?.errors).toHaveLength(1);
		expect(generated.body.results?.errors[0].employee_id).toBe(
			fixture.ctcOnly.id
		);
		expect(generated.body.results?.errors[0].error).toBe(failures[0].message);

		const state = await readPayrollGenerationState(db, fixture);
		const monthlySlip = state.slips.find(
			(slip) => slip.employeeId === fixture.monthly.id
		);
		const hourlySlip = state.slips.find(
			(slip) => slip.employeeId === fixture.hourly.id
		);
		expect(monthlySlip).toBeDefined();
		expect(hourlySlip).toBeDefined();
		expect(
			state.slips.filter((slip) => slip.employeeId === fixture.ctcOnly.id)
		).toEqual([]);
		expect(state.useCountByEmployee.get(fixture.ctcOnly.id) ?? 0).toBe(0);
		expect(state.useCountByEmployee.get(fixture.monthly.id)).toBe(1);
		expect(state.useCountByEmployee.get(fixture.hourly.id)).toBe(1);

		const monthlySnapshot = snapshotOf(monthlySlip);
		expect(monthlySnapshot.version).toBe(1);
		expect(monthlySnapshot.pay_terms?.pay_basis).toBe('monthly');
		expect(monthlySnapshot.pay_terms?.monthly_earnings).toBe(
			GENERATION_MONTHLY_EARNINGS
		);
		expect(monthlySnapshot.pay_terms?.overtime_rate).toBe(
			GENERATION_OVERTIME_RATE
		);
		// Full month employed and present: prorated equals the agreed amount.
		expect(monthlySnapshot.monthly_preview?.monthly_earnings_prorated).toBe(
			GENERATION_MONTHLY_EARNINGS
		);
		expect(monthlySnapshot.earnings?.monthly_earnings_prorated).toBe(
			GENERATION_MONTHLY_EARNINGS
		);
		expect(monthlySnapshot.totals?.total_earnings).toBe(
			monthlySlip?.totalEarnings
		);
		expect(monthlySlip?.ctcUsed).toBe(0);

		const hourlySnapshot = snapshotOf(hourlySlip);
		expect(hourlySnapshot.version).toBe(1);
		expect(hourlySnapshot.pay_terms?.pay_basis).toBe('hourly');
		expect(hourlySnapshot.pay_terms?.hourly_wage).toBe(GENERATION_HOURLY_WAGE);
		expect(hourlySnapshot.pay_terms?.monthly_earnings).toBeNull();
		expect(hourlySnapshot.monthly_preview).toBeNull();
		expect(hourlySnapshot.overtime_preview?.totals?.regular_amount).toBe(
			fixture.hourly.regularAmount
		);
		expect(hourlySnapshot.overtime_preview?.totals?.overtime_amount).toBe(
			fixture.hourly.overtimeAmount
		);
		expect(hourlySnapshot.earnings?.hourly_regular_amount).toBe(
			fixture.hourly.regularAmount
		);
		expect(hourlySnapshot.earnings?.hourly_overtime_amount).toBe(
			fixture.hourly.overtimeAmount
		);
		expect(hourlySnapshot.earnings?.hourly_total_amount).toBe(
			fixture.hourly.regularAmount + fixture.hourly.overtimeAmount
		);
		expect(hourlySnapshot.totals?.total_earnings).toBe(
			hourlySlip?.totalEarnings
		);

		await expectSlipListedOnPayrollRun(page, fixture, fixture.monthly.name);
		await expectSlipListedOnPayrollRun(page, fixture, fixture.hourly.name);
	} finally {
		await fixture.dispose();
	}
});

// Actor: Payroll operator with payroll:create.
// Starting state: The monthly-basis Employee above, with no slip yet.
// Action: Fire the same single generation twice concurrently, then retry it
// once more after success.
// Proof: Exactly one request creates the slip (201) and the retries are
// refused as duplicates (409); MariaDB holds one slip and one use row.
test('concurrent generation retries create exactly one slip', async ({
	page,
	db,
	namespace,
}) => {
	const fixture: PayrollGenerationFixture =
		await seedPayrollGenerationFixture(db, namespace);
	try {
		page.setDefaultNavigationTimeout(60_000);
		await signInAsGenerationOperator(page, fixture);

		const concurrent = await postGenerateConcurrently(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
		});
		expect(concurrent.map((result) => result.status).sort()).toEqual([
			201, 409,
		]);

		const retry = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
		});
		expect(retry.status).toBe(409);
		expect(retry.body.success).toBe(false);
		expect(retry.body.error).toContain('already exists');

		const state = await readPayrollGenerationState(db, fixture);
		const slips = state.slips.filter(
			(slip) => slip.employeeId === fixture.monthly.id
		);
		expect(slips).toHaveLength(1);
		expect(snapshotOf(slips[0]).pay_terms?.monthly_earnings).toBe(
			GENERATION_MONTHLY_EARNINGS
		);
		expect(state.useCountByEmployee.get(fixture.monthly.id)).toBe(1);
	} finally {
		await fixture.dispose();
	}
});

// Actor: Payroll operator with payroll:create/update.
// Starting state: A generated monthly draft priced at the agreed terms.
// Action: Change the agreement's Monthly earnings directly (the input change
// a later correction represents), read readiness, retry generation without
// the regeneration flag, then regenerate explicitly; finally remove the
// terms and try to regenerate again.
// Proof: Readiness names the draft stale (terms_changed) and blocks
// finalization; nothing overwrites silently; explicit regeneration replaces
// the draft once at the new terms; a blocked regeneration preserves the
// last good slip byte-for-byte in MariaDB.
test('stale drafts are flagged and only explicit regeneration replaces them', async ({
	page,
	db,
	namespace,
}) => {
	const fixture: PayrollGenerationFixture =
		await seedPayrollGenerationFixture(db, namespace);
	const regeneratedEarnings = GENERATION_MONTHLY_EARNINGS + 5000;
	try {
		page.setDefaultNavigationTimeout(60_000);
		await signInAsGenerationOperator(page, fixture);

		const first = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
		});
		expect(first.status).toBe(201);
		const beforeStale = await readPayrollGenerationState(db, fixture);
		const original = beforeStale.slips.find(
			(slip) => slip.employeeId === fixture.monthly.id
		);
		expect(original).toBeDefined();
		expect(snapshotOf(original).pay_terms?.monthly_earnings).toBe(
			GENERATION_MONTHLY_EARNINGS
		);

		await setMonthlyEarnings(
			db,
			fixture.monthly.profileId,
			regeneratedEarnings
		);

		const staleReadiness = await readReadiness(page, fixture.month);
		const staleEmployees =
			staleReadiness.data?.readiness?.stale_employees ?? [];
		expect(staleEmployees).toContainEqual({
			employee_id: fixture.monthly.id,
			employee_name: fixture.monthly.name,
			reason: 'terms_changed',
		});
		expect(staleReadiness.data?.readiness?.can_finalize).toBe(false);

		// No silent overwrite: a plain retry is refused and the saved slip
		// keeps its original snapshot and amounts.
		const plainRetry = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
		});
		expect(plainRetry.status).toBe(409);
		const afterPlainRetry = await readPayrollGenerationState(db, fixture);
		expect(
			afterPlainRetry.slips.filter(
				(slip) => slip.employeeId === fixture.monthly.id
			)
		).toEqual([original]);

		// Explicit regeneration replaces the draft once at the new terms.
		const regenerated = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
			regenerate: true,
		});
		expect(regenerated.status).toBe(201);
		expect(regenerated.body.regenerated).toBe(true);
		const afterRegenerate = await readPayrollGenerationState(db, fixture);
		const regeneratedSlips = afterRegenerate.slips.filter(
			(slip) => slip.employeeId === fixture.monthly.id
		);
		expect(regeneratedSlips).toHaveLength(1);
		expect(snapshotOf(regeneratedSlips[0]).pay_terms?.monthly_earnings).toBe(
			regeneratedEarnings
		);
		expect(
			snapshotOf(regeneratedSlips[0]).monthly_preview
				?.monthly_earnings_prorated
		).toBe(regeneratedEarnings);
		expect(afterRegenerate.useCountByEmployee.get(fixture.monthly.id)).toBe(1);

		const freshReadiness = await readReadiness(page, fixture.month);
		expect(
			(freshReadiness.data?.readiness?.stale_employees ?? []).map(
				(entry) => entry.employee_id
			)
		).not.toContain(fixture.monthly.id);

		// A blocked regeneration preserves the last good slip exactly.
		await setMonthlyEarnings(db, fixture.monthly.profileId, null);
		const blocked = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
			regenerate: true,
		});
		expect(blocked.status).toBe(422);
		expect(blocked.body.success).toBe(false);
		expect(
			(blocked.body.blockers ?? []).map((blocker) => blocker.code)
		).toContain('monthly_earnings_missing');
		const afterBlocked = await readPayrollGenerationState(db, fixture);
		expect(
			afterBlocked.slips.filter(
				(slip) => slip.employeeId === fixture.monthly.id
			)
		).toEqual(regeneratedSlips);
	} finally {
		await fixture.dispose();
	}
});
