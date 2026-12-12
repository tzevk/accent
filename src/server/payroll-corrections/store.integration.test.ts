import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb, withTransaction } from '@/utils/database';
import {
	recordPayrollCorrection,
	selectCorrectionDestinationMonth,
} from '@/server/payroll-corrections/store';
import { reopenPayrollRun } from '@/app/api/payroll/_lib/payroll-reopen';

/**
 * Real MariaDB proof for #495: a correction against a published slip creates a
 * pending Additional Salary line for the first later open month, the source
 * slip is untouched, a replay is idempotent, a draft slip is refused, and a
 * former Employee's line waits for finance settlement.
 *
 * Run only against the owned disposable database:
 *
 *   DEV_DB_NAME=accent_486_t495 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   PAYROLL_CORRECTION_DB_TEST=1 \
 *   npm test -- src/server/payroll-corrections/store.integration.test.ts --run
 */
const enabled =
	process.env.PAYROLL_CORRECTION_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t495' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const ACTIVE_CODE = `T495A${suffix}`;
const FORMER_CODE = `T495F${suffix}`;
const USERNAME = `t495-${suffix}`;
const EMAIL = `t495-${suffix}@example.com`;

let activeEmployeeId = 0;
let formerEmployeeId = 0;
let userId = 0;
let activePublishedSlipId = 0;
let activeLegacyPublishedSlipId = 0;
let activeDraftSlipId = 0;
let activeUnpaidSlipId = 0;
let formerPublishedSlipId = 0;

async function run(sql: string, params: unknown[] = []) {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [
			Array<Record<string, unknown>>,
			unknown,
		];
		return rows;
	});
}

const count = async (sql: string, params: unknown[] = []): Promise<number> => {
	const rows = await run(sql, params);
	return Number(rows[0]?.total ?? 0);
};

async function insertSlip(
	employeeId: number,
	month: string,
	submittedAt: string | null,
	paymentStatus: 'pending' | 'paid' = 'paid'
): Promise<number> {
	const rows = await run(
		`INSERT INTO payroll_slips
		 (month, employee_id, gross, basic, hra, conveyance, call_allowance,
		  total_earnings, total_deductions, net_pay, employer_cost,
		  payment_status, submitted_at, submitted_by)
		 VALUES (?, ?, '1000.00', '600.00', '200.00', '100.00', '100.00',
		         '1000.00', '0.00', '1000.00', '1000.00', ?, ?, ?)`,
		[month, employeeId, paymentStatus, submittedAt, submittedAt ? userId : null]
	);
	return Number(rows.insertId);
}

describeDb('Payroll Correction persistence (#495)', () => {
	beforeAll(async () => {
		await run(
			`INSERT INTO employees
			 (employee_id, first_name, last_name, email, status, isDelete)
			 VALUES (?, 'Correction', 'Active', ?, 'active', 0)`,
			[ACTIVE_CODE, EMAIL]
		);
		const [active] = await run(
			'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
			[ACTIVE_CODE]
		);
		activeEmployeeId = Number(active.id);

		await run(
			`INSERT INTO employees
			 (employee_id, first_name, last_name, email, status, exit_date, isDelete)
			 VALUES (?, 'Correction', 'Former', ?, 'inactive', '2026-04-30', 0)`,
			[FORMER_CODE, `former-${EMAIL}`]
		);
		const [former] = await run(
			'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
			[FORMER_CODE]
		);
		formerEmployeeId = Number(former.id);

		await run(
			`INSERT INTO users
			 (username, password_hash, email, full_name, status, employee_id,
			  is_active, isDelete, is_super_admin)
			 VALUES (?, 'x', ?, 'Correction Fixture', 'active', ?, 1, 0, 0)`,
			[USERNAME, `${USERNAME}@example.com`, activeEmployeeId]
		);
		const [user] = await run(
			'SELECT id FROM users WHERE username = ? LIMIT 1',
			[USERNAME]
		);
		userId = Number(user.id);

		activePublishedSlipId = await insertSlip(
			activeEmployeeId,
			'2026-05-01',
			'2026-12-01 09:00:00'
		);
		// A pre-#494 slip in a finalized run: its publication predates
		// `submitted_at`, so the shared predicate keeps it published.
		activeLegacyPublishedSlipId = await insertSlip(
			activeEmployeeId,
			'2026-06-01',
			null
		);
		// A draft in a draft-run month is not published.
		activeDraftSlipId = await insertSlip(activeEmployeeId, '2026-08-01', null);
		// A recorded but unpaid slip in a finalized run. Its month can still be
		// reopened, so a correction must not link to it.
		activeUnpaidSlipId = await insertSlip(
			activeEmployeeId,
			'2026-09-01',
			'2026-12-01 09:00:00',
			'pending'
		);
		formerPublishedSlipId = await insertSlip(
			formerEmployeeId,
			'2026-05-01',
			'2026-12-01 09:00:00'
		);

		// June and September are finalized (not open); July is financially
		// closed; August has a draft run, which remains open for an Additional
		// Salary line.
		await run(
			`INSERT INTO payroll_runs (month, year, run_number, status)
			 VALUES (6, 2026, 1, 'finalized'), (8, 2026, 1, 'draft'),
			        (9, 2026, 1, 'finalized')`
		);
		await run(
			`INSERT INTO financial_close_snapshots (month, close_uid)
			 VALUES ('2026-07', ?)`,
			[`close-${suffix}`]
		);
	});

	afterAll(async () => {
		await run(
			`DELETE FROM payroll_slip_adjustments
			  WHERE payroll_slip_id IN (?, ?, ?, ?)`,
			[
				activePublishedSlipId,
				activeLegacyPublishedSlipId,
				activeDraftSlipId,
				formerPublishedSlipId,
			]
		);
		await run(
			`DELETE FROM payroll_additional_salaries WHERE employee_id IN (?, ?)`,
			[activeEmployeeId, formerEmployeeId]
		);
		await run(`DELETE FROM payroll_audit_logs WHERE employee_id IN (?, ?)`, [
			activeEmployeeId,
			formerEmployeeId,
		]);
		await run(`DELETE FROM payroll_corrections WHERE employee_id IN (?, ?)`, [
			activeEmployeeId,
			formerEmployeeId,
		]);
		await run(`DELETE FROM payroll_slips WHERE id IN (?, ?, ?, ?)`, [
			activePublishedSlipId,
			activeLegacyPublishedSlipId,
			activeDraftSlipId,
			formerPublishedSlipId,
		]);
		await run(`DELETE FROM payroll_runs WHERE month IN (6, 8) AND year = 2026`);
		await run(`DELETE FROM financial_close_snapshots WHERE month = '2026-07'`);
		await run('DELETE FROM users WHERE id = ?', [userId]);
		await run('DELETE FROM employees WHERE id IN (?, ?)', [
			activeEmployeeId,
			formerEmployeeId,
		]);
	});

	it('selects the first later open month, skipping finalized and closed months', async () => {
		const destination = await withDb((db) =>
			selectCorrectionDestinationMonth(db, '2026-05-01')
		);
		expect(destination).toBe('2026-08-01');
	});

	it('records a correction and linked pending line without touching the source slip', async () => {
		const before = await run('SELECT * FROM payroll_slips WHERE id = ?', [
			activePublishedSlipId,
		]);

		const result = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activePublishedSlipId,
				component: 'basic',
				amount: '-500.00',
				reason: 'Basic was overstated in the published slip',
				evidence: 'Finance approval FC-495',
				idempotencyKey: `t495-recovery-${suffix}`,
				performedBy: userId,
				now: new Date('2026-12-08T10:30:00Z'),
			})
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.duplicate).toBe(false);
		expect(result.correction).toMatchObject({
			payroll_slip_id: activePublishedSlipId,
			employee_id: activeEmployeeId,
			source_month: '2026-05-01',
			component: 'basic',
			component_kind: 'earning',
			amount: '-500.00',
			status: 'pending',
			destination_month: '2026-08-01',
		});
		expect(result.additional_salary).toMatchObject({
			status: 'pending',
			settlement_state: 'payroll',
			settlement_reason: null,
			destination_month: '2026-08-01',
			amount: '-500.00',
		});
		expect(result.additional_salary.reserved_slip_id).toBeNull();
		expect(result.additional_salary.applied_slip_id).toBeNull();

		const after = await run('SELECT * FROM payroll_slips WHERE id = ?', [
			activePublishedSlipId,
		]);
		expect(after).toEqual(before);

		const audit = await run(
			`SELECT entity_type, action, new_values
			   FROM payroll_audit_logs
			  WHERE entity_type = 'payroll_correction' AND entity_id = ?`,
			[result.correction.id]
		);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			entity_type: 'payroll_correction',
			action: 'create',
		});
		const snapshot =
			typeof audit[0].new_values === 'string'
				? JSON.parse(audit[0].new_values as string)
				: audit[0].new_values;
		expect(snapshot).toMatchObject({
			amount: '-500.00',
			reason: 'Basic was overstated in the published slip',
			evidence: 'Finance approval FC-495',
			destination_month: '2026-08-01',
		});
	});

	it('replays the same idempotency key instead of recording twice', async () => {
		const key = `t495-replay-${suffix}`;
		const first = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activePublishedSlipId,
				component: 'hra',
				amount: '250.00',
				reason: 'Approved HRA top-up',
				evidence: 'Approval HRA-495',
				idempotencyKey: key,
				performedBy: userId,
			})
		);
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		const replay = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activePublishedSlipId,
				component: 'hra',
				amount: '250.00',
				reason: 'Approved HRA top-up',
				evidence: 'Approval HRA-495',
				idempotencyKey: key,
				performedBy: userId,
			})
		);
		expect(replay.ok).toBe(true);
		if (!replay.ok) return;
		expect(replay.duplicate).toBe(true);
		expect(replay.correction.id).toBe(first.correction.id);
		expect(replay.additional_salary.id).toBe(first.additional_salary.id);

		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_corrections WHERE idempotency_key = ?',
				[key]
			)
		).toBe(1);
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_additional_salaries WHERE payroll_correction_id = ?',
				[first.correction.id]
			)
		).toBe(1);
	});

	it('accepts a pre-#494 finalized slip with no submitted_at as published', async () => {
		const result = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activeLegacyPublishedSlipId,
				component: 'conveyance',
				amount: '-100.00',
				reason: 'Historical conveyance overstatement',
				evidence: 'Legacy approval L-495',
				idempotencyKey: `t495-legacy-${suffix}`,
				performedBy: userId,
			})
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.correction.destination_month).toBe('2026-08-01');
	});

	it('refuses an unpaid recorded slip so its month can still be reopened', async () => {
		const before = await count(
			'SELECT COUNT(*) AS total FROM payroll_corrections WHERE payroll_slip_id = ?',
			[activeUnpaidSlipId]
		);

		const result = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activeUnpaidSlipId,
				component: 'basic',
				amount: '100.00',
				reason: 'Should wait for payment',
				evidence: 'Unpaid month is reopenable',
				idempotencyKey: `t495-unpaid-${suffix}`,
				performedBy: userId,
			})
		);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.problem).toBe('slip_not_paid');
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_corrections WHERE payroll_slip_id = ?',
				[activeUnpaidSlipId]
			)
		).toBe(before);

		// The refusal is what keeps this revert reachable: the unpaid submitted
		// slip is removed normally, with no correction foreign key to release.
		const reopened = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month: '2026-09-01',
				actorId: userId,
				reason: 'Unpaid month redone',
			})
		);
		expect(reopened.status).toBe(200);
		expect(
			await count('SELECT COUNT(*) AS total FROM payroll_slips WHERE id = ?', [
				activeUnpaidSlipId,
			])
		).toBe(0);
	});

	it('refuses a draft slip and writes nothing', async () => {
		const before = await count(
			'SELECT COUNT(*) AS total FROM payroll_corrections WHERE payroll_slip_id = ?',
			[activeDraftSlipId]
		);

		const result = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activeDraftSlipId,
				component: 'basic',
				amount: '100.00',
				reason: 'Should be refused',
				evidence: 'Draft is not published',
				idempotencyKey: `t495-draft-${suffix}`,
				performedBy: userId,
			})
		);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.problem).toBe('slip_not_published');
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_corrections WHERE payroll_slip_id = ?',
				[activeDraftSlipId]
			)
		).toBe(before);
	});

	it('keeps a former Employee line pending for finance settlement', async () => {
		const result = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: formerPublishedSlipId,
				component: 'other_deductions',
				amount: '-300.00',
				reason: 'Deduction was overstated; former Employee',
				evidence: 'Settlement approval FS-495',
				idempotencyKey: `t495-former-${suffix}`,
				performedBy: userId,
			})
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.additional_salary).toMatchObject({
			status: 'pending',
			settlement_state: 'finance_settlement',
			settlement_reason: 'former_employee',
			destination_month: '2026-08-01',
		});
		expect(result.additional_salary.reserved_slip_id).toBeNull();
		expect(result.additional_salary.applied_slip_id).toBeNull();
	});

	it('refuses a zero amount and an unsupported component', async () => {
		const zero = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activePublishedSlipId,
				component: 'basic',
				amount: '0.00',
				reason: 'x',
				evidence: 'x',
				idempotencyKey: `t495-zero-${suffix}`,
				performedBy: userId,
			})
		);
		expect(zero.ok).toBe(false);
		if (!zero.ok) expect(zero.problem).toBe('invalid_amount');

		const unknown = await withTransaction((db) =>
			recordPayrollCorrection({
				db,
				slipId: activePublishedSlipId,
				component: 'loan_recovery',
				amount: '100.00',
				reason: 'x',
				evidence: 'x',
				idempotencyKey: `t495-unknown-${suffix}`,
				performedBy: userId,
			})
		);
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) expect(unknown.problem).toBe('invalid_component');
	});
});
