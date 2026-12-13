import { test, expect } from '../support/test.ts';
import type { RowDataPacket } from 'mysql2/promise';
import {
	readPayrollGenerationState,
	seedPaidPreviousMonthSlip,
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
	adjustments?: Array<{
		amount?: number;
		adjustment_id?: number | null;
		original_slip_id?: number | null;
		reason?: string | null;
	}>;
	totals?: { total_earnings?: number; adjustment_amount?: number };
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
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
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
		// An eligibility refusal names its blocker in code/reason; only
		// draft-seam blocks (time, statutory, tax evidence) carry a
		// blockers[] array, so `pay_basis_missing` is proved here directly.
		expect(failures[0].code).toBe('pay_basis_missing');
		expect(failures[0].reason).toBe(failures[0].code);
		expect(failures[0].message).toContain('Pay Basis');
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
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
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
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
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
			snapshotOf(regeneratedSlips[0]).monthly_preview?.monthly_earnings_prorated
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
		// The eligibility refusal names the blocker at the top level
		// (code + review_reason, empty blockers[]), unlike a draft-seam
		// block which carries blockers[]; either way the saved slip below
		// must survive byte-for-byte.
		expect(blocked.body.code).toBe('monthly_earnings_missing');
		expect(blocked.body.review_reason).toBe('monthly_earnings_missing');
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

interface AdjustmentPostBody {
	success: boolean;
	replayed?: boolean;
	data?: {
		id?: number;
		amount?: number;
		applied_slip_id?: number | null;
		destination?: { status?: string; code?: string | null };
	};
	error?: string;
	code?: string;
}

/** POST /api/payroll/adjustments through the signed-in browser session. */
async function postAdjustment(
	page: Parameters<typeof postGenerate>[0],
	body: Record<string, unknown>
): Promise<{ status: number; body: AdjustmentPostBody }> {
	return page.evaluate(async (payload: Record<string, unknown>) => {
		const response = await fetch('/api/payroll/adjustments', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		});
		// Same tolerant parse as the generation journey: never let an
		// empty/non-JSON body mask the real HTTP status as a SyntaxError.
		const text = await response.text();
		let parsed: AdjustmentPostBody;
		try {
			parsed =
				text.trim() === ''
					? { success: false, error: 'Empty response body' }
					: (JSON.parse(text) as AdjustmentPostBody);
		} catch {
			parsed = { success: false, error: text.slice(0, 500) };
		}
		return { status: response.status, body: parsed };
	}, body);
}

// Actor: Payroll operator with payroll read/create/update (never super-admin).
// Starting state: The mixed month above, plus one existing PAID Payroll Slip
// for the monthly Employee in the month before it, arranged the way a
// settled earlier month exists in MariaDB: that month's time evidence, the
// agreement's provenance and explicit zero statutory/TDS amounts on the
// slip, a version-1 snapshot, and the fixture's explicit tax opening and
// statutory eligibility evidence covering both months.
// Action: Record a signed correction from that paid slip into this later open
// month (replaying the same idempotency key once), generate the monthly slip,
// then record a second opposite-sign correction, read readiness, and
// explicitly regenerate.
// Proof: The later slip carries each adjustmentAmount once inside its recorded
// earnings with the trace on its snapshot; replay creates no second row;
// regeneration re-prices both adjustments once (never twice) and marks them
// applied to the replacement slip; the original paid slip is byte-unchanged.
test('a later correction from an existing paid slip lands once in the mixed month (#515)', async ({
	page,
	db,
	namespace,
}) => {
	const fixture: PayrollGenerationFixture = await seedPayrollGenerationFixture(
		db,
		namespace
	);
	let originalSlipId: number | null = null;
	try {
		page.setDefaultNavigationTimeout(60_000);

		originalSlipId = await seedPaidPreviousMonthSlip(db, fixture);

		await signInAsGenerationOperator(page, fixture);

		const firstKey = `payroll-adjustment-${namespace}`;
		const correction = {
			original_slip_id: originalSlipId,
			target_month: fixture.month,
			amount: 1000,
			reason: 'Overtime missed in the paid month',
			idempotency_key: firstKey,
		};
		const created = await postAdjustment(page, correction);
		expect(created.status).toBe(201);
		expect(created.body.data?.destination?.status).toBe('available');
		expect(created.body.data?.applied_slip_id ?? null).toBeNull();
		const adjustmentId = created.body.data?.id;
		expect(adjustmentId).toBeGreaterThan(0);

		// A retry with the same key returns the same row, never a second one.
		const replay = await postAdjustment(page, correction);
		expect(replay.status).toBe(200);
		expect(replay.body.replayed).toBe(true);
		expect(replay.body.data?.id).toBe(adjustmentId);

		const generated = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
		});
		expect(generated.status).toBe(201);

		const state = await readPayrollGenerationState(db, fixture);
		// The paid previous-month slip shares this employee; the generated
		// slip is the one in the fixture month.
		const monthlySlip = state.slips.find(
			(slip) =>
				slip.employeeId === fixture.monthly.id &&
				slip.month === fixture.month
		);
		expect(monthlySlip?.adjustmentAmount).toBe(1000);
		expect(monthlySlip?.totalEarnings).toBe(GENERATION_MONTHLY_EARNINGS + 1000);
		const snapshot = snapshotOf(monthlySlip);
		expect(snapshot.adjustments).toHaveLength(1);
		expect(snapshot.adjustments?.[0]).toMatchObject({
			adjustment_id: adjustmentId,
			original_slip_id: originalSlipId,
			amount: 1000,
		});
		expect(snapshot.totals?.adjustment_amount).toBe(1000);

		interface AdjustmentReadRow extends RowDataPacket {
			id: number;
			amount: string | number | null;
			applied_slip_id: number | null;
		}
		const readAdjustments = async () => {
			const [rows] = await db.execute<AdjustmentReadRow[]>(
				`SELECT id, amount, applied_slip_id FROM payroll_adjustments
				  WHERE employee_id = ? ORDER BY id`,
				[fixture.monthly.id]
			);
			return rows;
		};
		const applied = await readAdjustments();
		expect(applied).toHaveLength(1);
		expect(Number(applied[0].amount)).toBe(1000);
		expect(applied[0].applied_slip_id).toBe(monthlySlip?.id);

		// A second, opposite-sign correction for the same later month makes
		// the priced draft stale until it is explicitly regenerated.
		const second = await postAdjustment(page, {
			...correction,
			amount: -250,
			reason: 'Advance recovered twice in the paid month',
			idempotency_key: `${firstKey}-second`,
		});
		expect(second.status).toBe(201);

		const staleReadiness = await readReadiness(page, fixture.month);
		expect(staleReadiness.data?.readiness?.stale_employees).toContainEqual({
			employee_id: fixture.monthly.id,
			employee_name: fixture.monthly.name,
			reason: 'adjustments_changed',
		});

		const regenerated = await postGenerate(page, {
			employee_id: fixture.monthly.id,
			month: fixture.month,
			regenerate: true,
		});
		expect(regenerated.status).toBe(201);
		expect(regenerated.body.regenerated).toBe(true);

		const afterRegenerate = await readPayrollGenerationState(db, fixture);
		const regeneratedSlips = afterRegenerate.slips.filter(
			(slip) =>
				slip.employeeId === fixture.monthly.id &&
				slip.month === fixture.month
		);
		expect(regeneratedSlips).toHaveLength(1);
		expect(regeneratedSlips[0].adjustmentAmount).toBe(750);
		expect(regeneratedSlips[0].totalEarnings).toBe(
			GENERATION_MONTHLY_EARNINGS + 750
		);
		const regeneratedSnapshot = snapshotOf(regeneratedSlips[0]);
		expect(
			(regeneratedSnapshot.adjustments ?? []).map((item) => item.amount)
		).toEqual([1000, -250]);

		const rowsAfterRegenerate = await readAdjustments();
		expect(rowsAfterRegenerate).toHaveLength(2);
		expect(
			rowsAfterRegenerate.every(
				(row) => row.applied_slip_id === regeneratedSlips[0].id
			)
		).toBe(true);

		// The original paid slip was never rewritten.
		interface OriginalReadRow extends RowDataPacket {
			payment_status: string | null;
			net_pay: string | number | null;
			tds: string | number | null;
			salary_profile_id: number | null;
		}
		const [originalRows] = await db.execute<OriginalReadRow[]>(
			`SELECT payment_status, net_pay, tds, salary_profile_id
			  FROM payroll_slips WHERE id = ?`,
			[originalSlipId]
		);
		expect(originalRows).toHaveLength(1);
		expect(originalRows[0].payment_status).toBe('paid');
		expect(Number(originalRows[0].net_pay)).toBe(GENERATION_MONTHLY_EARNINGS);
		expect(Number(originalRows[0].tds)).toBe(0);
		expect(originalRows[0].salary_profile_id).toBe(fixture.monthly.profileId);

		await expectSlipListedOnPayrollRun(page, fixture, fixture.monthly.name);
	} finally {
		if (originalSlipId !== null) {
			await db.execute(
				`DELETE FROM payroll_adjustments WHERE employee_id = ?`,
				[fixture.monthly.id]
			);
			await db.execute(`DELETE FROM payroll_slips WHERE id = ?`, [
				originalSlipId,
			]);
		}
		await fixture.dispose();
	}
});
