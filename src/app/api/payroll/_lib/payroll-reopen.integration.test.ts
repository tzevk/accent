import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb, withTransaction } from '@/utils/database';
import { reopenPayrollRun } from '@/app/api/payroll/_lib/payroll-reopen';

/**
 * Real MariaDB proof for #497's cancel-and-redo: the FULL transaction deletes
 * the slips only after un-payrolling Timesheets and journaling the allocation
 * reversal, a paid slip refuses with no writes, a required-audit failure rolls
 * the whole reopen back, and a closed financial month refuses before writing.
 *
 * Skipped unless the owned disposable database is explicitly targeted:
 *
 *   DEV_DB_NAME=accent_486_t497 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   PAYROLL_REOPEN_DB_TEST=1 \
 *   npm test -- src/app/api/payroll/_lib/payroll-reopen.integration.test.ts --run
 */
const enabled =
	process.env.PAYROLL_REOPEN_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t497' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const FINALIZED_MONTH = '2031-08-01';
const PAID_MONTH = '2031-09-01';
const ROLLBACK_MONTH = '2031-10-01';
const CLOSED_MONTH = '2031-11-01';
const REASON = 'August slips priced from the wrong Timesheet version';

let userId = 0;
let employeeId = 0;
let agreementId = 0;

type Row = Record<string, unknown>;

async function run(sql: string, params: unknown[] = []): Promise<Row[]> {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [Row[], unknown];
		return rows;
	});
}

async function insertId(sql: string, params: unknown[] = []) {
	const result = (await run(sql, params)) as unknown as { insertId?: number };
	return Number(result.insertId ?? 0);
}

interface SeededRun {
	runId: number;
	slipId: number;
	submissionId: number;
	allocationId: number;
}

const seededRuns: SeededRun[] = [];

async function seedRun(
	month: string,
	options: { paid?: boolean; closed?: boolean } = {}
): Promise<SeededRun> {
	const runId = await insertId(
		`INSERT INTO payroll_runs
       (month, year, run_number, status, total_employees, total_gross,
        total_deductions, total_net_pay, total_employer_contribution,
        processed_by, processed_at, finalized_by, finalized_at)
     VALUES (?, ?, 1, ?, 1, '1000.00', '100.00', '900.00', '1100.00',
             ?, '2031-09-01 09:00:00', ?, '2031-09-01 10:00:00')`,
		[
			Number(month.slice(5, 7)),
			Number(month.slice(0, 4)),
			'finalized',
			userId,
			userId,
		]
	);

	const submissionId = await insertId(
		`INSERT INTO employee_timesheet_submissions
       (employee_id, month, version, status, payable_hours, revision, evidence,
        submitted_by, submitted_at, submitted_at_ms)
     VALUES (?, ?, 1, 'submitted', '80.0000', REPEAT('a', 64), '{}', ?, '2031-09-01 08:00:00', 0)`,
		[employeeId, month, userId]
	);

	const slipId = await insertId(
		`INSERT INTO payroll_slips
       (month, employee_id, gross, basic, hra, conveyance, call_allowance,
        total_earnings, total_deductions, net_pay, total_employer_contributions,
        employer_cost, payment_status, payment_date, submitted_at, submitted_by,
        pay_basis, priced_from, timesheet_submission_id)
     VALUES (?, ?, '1000.00', '600.00', '200.00', '100.00', '100.00',
             '1000.00', '100.00', '900.00', '100.00', '1100.00', ?, ?,
             '2031-09-01 09:10:00', ?, 'hourly', ?, ?)`,
		[
			month,
			employeeId,
			options.paid ? 'paid' : 'pending',
			options.paid ? '2031-09-02' : null,
			userId,
			JSON.stringify({ timesheet_submission_id: submissionId, version: 1 }),
			submissionId,
		]
	);

	await run(
		`UPDATE employee_timesheet_submissions
        SET status = 'payrolled', payroll_slip_id = ?,
            payrolled_at = '2031-09-01 09:10:00'
      WHERE id = ?`,
		[slipId, submissionId]
	);

	const allocationId = await insertId(
		`INSERT INTO payroll_employee_allocations
       (allocation_uid, payroll_slip_id, month, employee_id, employee_code,
        employee_name, pay_stream, version, kind, recorded_employer_cost,
        currency, total_logged_hours, project_hours, no_project_hours,
        rounding_adjustment, frozen_by)
     VALUES (?, ?, ?, ?, 'EMP-T497', 'Reopen Fixture', 'payroll', 1,
             'finalization', '1100.00', 'INR', '80.00', '80.00', '0.00',
             '0.00', ?)`,
		[`payroll-alloc-${slipId}-v1`, slipId, month, employeeId, userId]
	);
	await run(
		`INSERT INTO payroll_employee_allocation_shares
       (allocation_id, project_id, project_code, project_name, client_name,
        hours, amount, rounding_adjustment, basis)
     VALUES (?, NULL, 'P-T497', 'Reopen Project', 'Acme', '80.00', '1100.00',
             '0.00', 'project')`,
		[allocationId]
	);

	await run(
		`INSERT INTO payroll_run_rosters
       (run_id, month, version, members, frozen_by, frozen_at)
     VALUES (?, ?, 1, ?, ?, '2031-09-01 09:00:00')`,
		[
			runId,
			month,
			JSON.stringify([
				{
					employee_id: employeeId,
					employee_code: 'EMP-T497',
					name: 'Reopen Fixture',
					employment_start: '2020-01-01',
					employment_end: null,
					profile_date: month,
					profile_source: 'employee_salary_profile',
					profile_id: agreementId,
					salary_type: 'monthly',
				},
			]),
			userId,
		]
	);

	await run(
		`INSERT INTO employee_salary_payroll_use
       (employee_id, month, agreement_id, agreement_source, evidence,
        is_ambiguous, evidence_context, first_used_by)
     VALUES (?, ?, ?, 'employee_salary_profile', 'payroll_finalization', 0, ?, ?)`,
		[
			employeeId,
			month,
			agreementId,
			JSON.stringify({ payroll_run_id: runId }),
			userId,
		]
	);

	if (options.closed) {
		await run(
			`INSERT INTO financial_close_snapshots
         (month, close_uid, financial_version, status, snapshot, reviewed_by,
          reviewed_at, review_reason, created_by)
       VALUES (?, ?, 1, 'closed', '{}', ?, '2031-12-01 10:00:00',
               'fixture close', ?)`,
			[
				month.slice(0, 7),
				`close-${suffix}-${month.slice(0, 7)}`,
				userId,
				userId,
			]
		);
	}

	const seeded = { runId, slipId, submissionId, allocationId };
	seededRuns.push(seeded);
	return seeded;
}

async function cleanupMonth(month: string) {
	await run(
		`DELETE FROM payroll_employee_allocation_shares
      WHERE allocation_id IN (
        SELECT id FROM payroll_employee_allocations WHERE month = ?
      )`,
		[month]
	);
	await run('DELETE FROM payroll_employee_allocations WHERE month = ?', [
		month,
	]);
	await run(
		`DELETE FROM payroll_allocation_events
      WHERE source_id IN (SELECT id FROM payroll_slips WHERE month = ?)`,
		[month]
	);
	// A payrolled submission RESTRICTs its slip: unlink/delete it first.
	await run(
		'DELETE FROM employee_timesheet_submissions WHERE employee_id = ? AND month = ?',
		[employeeId, month]
	);
	await run('DELETE FROM payroll_slips WHERE month = ?', [month]);
	await run(
		`DELETE FROM payroll_run_rosters WHERE run_id IN (
        SELECT id FROM payroll_runs
         WHERE month = ? AND year = ?
      )`,
		[Number(month.slice(5, 7)), Number(month.slice(0, 4))]
	);
	await run(
		'DELETE FROM payroll_audit_logs WHERE payroll_run_id IN (SELECT id FROM payroll_runs WHERE month = ? AND year = ?)',
		[Number(month.slice(5, 7)), Number(month.slice(0, 4))]
	);
	await run('DELETE FROM payroll_runs WHERE month = ? AND year = ?', [
		Number(month.slice(5, 7)),
		Number(month.slice(0, 4)),
	]);
	await run(
		'DELETE FROM employee_salary_payroll_use WHERE employee_id = ? AND month = ?',
		[employeeId, month]
	);
	await run('DELETE FROM financial_close_snapshots WHERE month = ?', [
		month.slice(0, 7),
	]);
}

describeDb('Payroll reopen cancel-and-redo transaction (#497)', () => {
	beforeAll(async () => {
		for (const month of [
			FINALIZED_MONTH,
			PAID_MONTH,
			ROLLBACK_MONTH,
			CLOSED_MONTH,
		]) {
			await cleanupMonth(month);
		}
		await run('DROP TRIGGER IF EXISTS payroll_reopen_audit_gate');
		employeeId = await insertId(
			`INSERT INTO employees
       (employee_id, first_name, last_name, email, status, isDelete,
        employee_type, joining_date, hire_date)
     VALUES (?, 'Reopen', 'Fixture', ?, 'active', 0, 'Payroll',
             '2020-01-01', '2020-01-01')`,
			[`T497${suffix}`, `t497-${suffix}@example.com`]
		);
		userId = await insertId(
			`INSERT INTO users
       (username, password_hash, email, full_name, status, employee_id,
        is_active, isDelete, is_super_admin)
     VALUES (?, 'x', ?, 'Reopen Fixture', 'active', ?, 1, 0, 1)`,
			[`t497-${suffix}`, `t497-${suffix}@example.com`, employeeId]
		);
		agreementId = await insertId(
			`INSERT INTO employee_salary_profile
       (employee_id, effective_from, da_year, is_active, pay_basis,
        agreed_hourly_wage, gross, employer_cost, salary_type)
     VALUES (?, '2020-01-01', 2031, 1, 'hourly', '13.75', '1000.00',
             '1100.00', 'monthly')`,
			[employeeId]
		);
	});

	afterAll(async () => {
		await run('DROP TRIGGER IF EXISTS payroll_reopen_audit_gate');
		if (seededRuns.length > 0) {
			const placeholders = seededRuns.map(() => '?').join(', ');
			await run(
				`DELETE FROM payroll_allocation_events
          WHERE source_table = 'payroll_slips'
            AND source_id IN (${placeholders})`,
				seededRuns.map((seeded) => seeded.slipId)
			);
		}
		for (const month of [
			FINALIZED_MONTH,
			PAID_MONTH,
			ROLLBACK_MONTH,
			CLOSED_MONTH,
		]) {
			await cleanupMonth(month);
		}
		await run('DELETE FROM employee_salary_profile WHERE id = ?', [
			agreementId,
		]);
		await run('DELETE FROM users WHERE id = ?', [userId]);
		await run('DELETE FROM employees WHERE id = ?', [employeeId]);
	});

	it('cancels and redoes an unpaid finalized run atomically', async () => {
		const seeded = await seedRun(FINALIZED_MONTH);

		const outcome = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month: FINALIZED_MONTH,
				actorId: userId,
				reason: REASON,
			})
		);

		expect(outcome.status).toBe(200);
		expect(outcome.body.data).toMatchObject({
			status: 'draft',
			processed_by: null,
			processed_at: null,
			finalized_by: null,
			finalized_at: null,
			total_employees: 0,
			total_gross: 0,
			total_deductions: 0,
			total_net_pay: 0,
			total_employer_contribution: 0,
			withdrawn_slips: 1,
			unpayrolled_submissions: 1,
			allocation_reversals: 1,
		});

		const [runRow] = await run(
			'SELECT status, total_net_pay, finalized_by FROM payroll_runs WHERE id = ?',
			[seeded.runId]
		);
		expect(runRow.status).toBe('draft');
		expect(Number(runRow.total_net_pay)).toBe(0);
		expect(runRow.finalized_by).toBeNull();

		const slips = await run('SELECT id FROM payroll_slips WHERE month = ?', [
			FINALIZED_MONTH,
		]);
		expect(slips).toHaveLength(0);

		const [submission] = await run(
			`SELECT status, payroll_slip_id, payrolled_at
         FROM employee_timesheet_submissions WHERE id = ?`,
			[seeded.submissionId]
		);
		expect(submission.status).toBe('submitted');
		expect(submission.payroll_slip_id).toBeNull();
		expect(submission.payrolled_at).toBeNull();

		const allocations = await run(
			'SELECT id FROM payroll_employee_allocations WHERE payroll_slip_id = ?',
			[seeded.slipId]
		);
		expect(allocations).toHaveLength(0);
		const shares = await run(
			'SELECT id FROM payroll_employee_allocation_shares WHERE allocation_id = ?',
			[seeded.allocationId]
		);
		expect(shares).toHaveLength(0);

		const [event] = await run(
			`SELECT allocation_uid, command, reason, snapshot
         FROM payroll_allocation_events
        WHERE source_table = 'payroll_slips' AND source_id = ?`,
			[seeded.slipId]
		);
		expect(event.command).toBe('reopened');
		expect(String(event.allocation_uid)).toMatch(/^reopened-payroll-alloc-/);
		expect(event.reason).toBe(REASON);
		const eventSnapshot =
			typeof event.snapshot === 'string'
				? JSON.parse(event.snapshot)
				: event.snapshot;
		expect(eventSnapshot).toMatchObject({
			payroll_slip_id: seeded.slipId,
			month: FINALIZED_MONTH,
			employee_id: employeeId,
			reason: REASON,
			allocations: [
				{
					allocation_uid: `payroll-alloc-${seeded.slipId}-v1`,
					version: 1,
					recorded_employer_cost: '1100.00',
					shares: [
						{
							project_code: 'P-T497',
							hours: '80.00',
							amount: '1100.00',
							basis: 'project',
						},
					],
				},
			],
		});

		const audits = await run(
			`SELECT entity_type, entity_id, action, old_values, new_values
         FROM payroll_audit_logs
        WHERE payroll_run_id = ?
        ORDER BY id`,
			[seeded.runId]
		);
		const runAudit = audits.find((row) => row.entity_type === 'payroll_run');
		const slipAudit = audits.find((row) => row.entity_type === 'payroll_slip');
		expect(runAudit.action).toBe('reopen');
		const oldValues =
			typeof runAudit.old_values === 'string'
				? JSON.parse(runAudit.old_values)
				: runAudit.old_values;
		expect(oldValues).toMatchObject({
			status: 'finalized',
			reason: REASON,
			roster: { version: 1 },
		});
		expect(oldValues.slips[0]).toMatchObject({
			id: seeded.slipId,
			employee_id: employeeId,
			net_pay: '900.00',
			pay_basis: 'hourly',
			timesheet_submission_id: seeded.submissionId,
			allocation_uid: `payroll-alloc-${seeded.slipId}-v1`,
		});
		expect(slipAudit).toMatchObject({
			entity_id: seeded.slipId,
			action: 'reopen',
		});

		// Immutable evidence survives the deleted slips.
		const rosters = await run(
			'SELECT version FROM payroll_run_rosters WHERE run_id = ?',
			[seeded.runId]
		);
		expect(rosters).toHaveLength(1);
		const uses = await run(
			'SELECT id FROM employee_salary_payroll_use WHERE employee_id = ? AND month = ?',
			[employeeId, FINALIZED_MONTH]
		);
		expect(uses).toHaveLength(1);
	});

	it('refuses a paid slip with no writes', async () => {
		const seeded = await seedRun(PAID_MONTH, { paid: true });

		const outcome = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month: PAID_MONTH,
				actorId: userId,
				reason: REASON,
			})
		);

		expect(outcome.status).toBe(409);
		expect(outcome.body.paid_slips).toBe(1);

		const [runRow] = await run('SELECT status FROM payroll_runs WHERE id = ?', [
			seeded.runId,
		]);
		expect(runRow.status).toBe('finalized');
		const [slip] = await run(
			'SELECT payment_status FROM payroll_slips WHERE id = ?',
			[seeded.slipId]
		);
		expect(slip?.payment_status).toBe('paid');
		const allocations = await run(
			'SELECT id FROM payroll_employee_allocations WHERE payroll_slip_id = ?',
			[seeded.slipId]
		);
		expect(allocations).toHaveLength(1);
		const [submission] = await run(
			'SELECT status, payroll_slip_id FROM employee_timesheet_submissions WHERE id = ?',
			[seeded.submissionId]
		);
		expect(submission.status).toBe('payrolled');
		expect(Number(submission.payroll_slip_id)).toBe(seeded.slipId);
		const audits = await run(
			`SELECT id FROM payroll_audit_logs
        WHERE payroll_run_id = ? AND action = 'reopen'`,
			[seeded.runId]
		);
		expect(audits).toHaveLength(0);
	});

	it('rolls the whole reopen back when the required audit write fails', async () => {
		const seeded = await seedRun(ROLLBACK_MONTH);
		await run(
			`CREATE TRIGGER payroll_reopen_audit_gate
       BEFORE INSERT ON payroll_audit_logs FOR EACH ROW
       BEGIN
         IF NEW.entity_type = 'payroll_run' AND NEW.action = 'reopen'
            AND NEW.entity_id = ${seeded.runId} THEN
           SIGNAL SQLSTATE '45000'
             SET MESSAGE_TEXT = 'forced reopen audit failure';
         END IF;
       END`
		);

		await expect(
			withTransaction((db) =>
				reopenPayrollRun({
					db,
					month: ROLLBACK_MONTH,
					actorId: userId,
					reason: REASON,
				})
			)
		).rejects.toThrow(/forced reopen audit failure/i);

		await run('DROP TRIGGER IF EXISTS payroll_reopen_audit_gate');

		const [runRow] = await run(
			'SELECT status, total_net_pay FROM payroll_runs WHERE id = ?',
			[seeded.runId]
		);
		expect(runRow.status).toBe('finalized');
		expect(Number(runRow.total_net_pay)).toBe(900);
		const slips = await run('SELECT id FROM payroll_slips WHERE month = ?', [
			ROLLBACK_MONTH,
		]);
		expect(slips).toHaveLength(1);
		const allocations = await run(
			'SELECT id FROM payroll_employee_allocations WHERE payroll_slip_id = ?',
			[seeded.slipId]
		);
		expect(allocations).toHaveLength(1);
		const [submission] = await run(
			'SELECT status, payroll_slip_id FROM employee_timesheet_submissions WHERE id = ?',
			[seeded.submissionId]
		);
		expect(submission.status).toBe('payrolled');
		expect(Number(submission.payroll_slip_id)).toBe(seeded.slipId);
		const event = await run(
			`SELECT id FROM payroll_allocation_events
        WHERE source_table = 'payroll_slips' AND source_id = ?`,
			[seeded.slipId]
		);
		expect(event).toHaveLength(0);
	});

	it('refuses a financially closed month before writing', async () => {
		const seeded = await seedRun(CLOSED_MONTH, { closed: true });

		const outcome = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month: CLOSED_MONTH,
				actorId: userId,
				reason: REASON,
			})
		);

		expect(outcome.status).toBe(409);
		expect(outcome.body).toMatchObject({ code: 'month_closed' });
		const [runRow] = await run('SELECT status FROM payroll_runs WHERE id = ?', [
			seeded.runId,
		]);
		expect(runRow.status).toBe('finalized');
		const slips = await run('SELECT id FROM payroll_slips WHERE month = ?', [
			CLOSED_MONTH,
		]);
		expect(slips).toHaveLength(1);
		const [submission] = await run(
			'SELECT status FROM employee_timesheet_submissions WHERE id = ?',
			[seeded.submissionId]
		);
		expect(submission.status).toBe('payrolled');
	});
});
