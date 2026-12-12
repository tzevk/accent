import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb, withTransaction } from '@/utils/database';
import { submitPayrollRun } from '@/app/api/payroll/_lib/payroll-submit';
import {
	findPayrollRun,
	payrollPeriod,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	generateMonthlyPayroll,
	generatePayrollSlip,
} from '@/utils/payroll-calculator';
import {
	loadDraftReview,
	recalculateDraftSlip,
} from '@/lib/payroll-draft-review';
import {
	loadLatestTimesheetSubmission,
	loadMonthTimesheetSubmissions,
} from '@/server/timesheet-submission/store';

/**
 * Real MariaDB proof for #494's per-slip savepoints: one slip's required audit
 * failure rolls back only that slip, while the slip that already committed its
 * savepoint stays submitted, allocated, protected, and audited. The second
 * attempt finishes the remaining slip and finalizes the run.
 *
 * Skipped unless the owned disposable database is explicitly targeted:
 *
 *   DEV_DB_NAME=accent_486_t494 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   PAYROLL_SUBMIT_DB_TEST=1 \
 *   npm test -- src/app/api/payroll/_lib/payroll-submit.integration.test.ts --run
 */
const enabled =
	process.env.PAYROLL_SUBMIT_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t494' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const MONTH = '2031-08-01';
const HOURLY_MONTH = '2031-07-01';

let userId = 0;
let employeeA = 0;
let employeeB = 0;
let slipA = 0;
let slipB = 0;
let runId = 0;
let submissionId = 0;
let hourlyEmployee = 0;
let hourlyRunId = 0;
let hourlySubmissionV1 = 0;
let hourlySubmissionV2 = 0;

async function run(sql: string, params: unknown[] = []) {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [
			Array<Record<string, unknown>>,
			unknown,
		];
		return rows;
	});
}

/**
 * Test-scoped agreed-pay activation. The singleton is global, so every test
 * file that needs agreed terms sets the month it is about to price and restores
 * the previous state in cleanup. No production cutover command is exercised.
 */
async function setCutoverMonth(month: string | null, actorId: number | null) {
	await run(
		`UPDATE payroll_cutover
        SET cutover_month = ?, reviewed_by = ?, reviewed_at = ?, reason = ?
      WHERE id = 1`,
		[
			month,
			month ? actorId : null,
			month ? '2031-09-01 00:00:00' : null,
			month ? 'Integration fixture activation' : null,
		]
	);
}

async function insertEmployee(code: string, name: string) {
	await run(
		`INSERT INTO employees
       (employee_id, first_name, last_name, email, status, isDelete,
        employee_type, joining_date, hire_date)
     VALUES (?, ?, 'Fixture', ?, 'active', 0, 'Payroll', '2020-01-01', '2020-01-01')`,
		[code, name, `${code}@example.com`]
	);
	const [row] = await run(
		'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
		[code]
	);
	return Number(row.id);
}

async function insertMonthlyProfile(employeeId: number, gross: string) {
	await run(
		`INSERT INTO employee_salary_profile
       (employee_id, effective_from, da_year, is_active, pay_basis,
        agreed_monthly_gross, gross, employer_cost, salary_type)
     VALUES (?, '2020-01-01', 2026, 1, 'monthly', ?, ?, ?, 'monthly')`,
		[employeeId, gross, gross, gross]
	);
}

async function insertSlip(
	employeeId: number,
	gross: string,
	netPay: string,
	deductions: string
) {
	await run(
		`INSERT INTO payroll_slips
       (month, employee_id, gross, basic, hra, conveyance, call_allowance,
        total_earnings, total_deductions, net_pay, employer_cost,
        payment_status, pay_basis)
     VALUES (?, ?, ?, ?, '0.00', '0.00', '0.00', ?, ?, ?, ?,
             'pending', 'monthly')`,
		[MONTH, employeeId, gross, gross, gross, deductions, netPay, gross]
	);
	const [row] = await run(
		'SELECT id FROM payroll_slips WHERE month = ? AND employee_id = ? LIMIT 1',
		[MONTH, employeeId]
	);
	return Number(row.id);
}

describeDb('Payroll per-slip submission transaction (#494)', () => {
	beforeAll(async () => {
		await run('DROP TRIGGER IF EXISTS payroll_submit_audit_gate');
		employeeA = await insertEmployee(`T494A${suffix}`, 'Asha');
		employeeB = await insertEmployee(`T494B${suffix}`, 'Ravi');
		await insertMonthlyProfile(employeeA, '100.00');
		await insertMonthlyProfile(employeeB, '200.00');

		await run(
			`INSERT INTO users
       (username, password_hash, email, full_name, status, employee_id,
        is_active, isDelete, is_super_admin)
       VALUES (?, 'x', ?, 'Payroll Submitter', 'active', ?, 1, 0, 1)`,
			[`t494-${suffix}`, `t494-${suffix}@example.com`, employeeA]
		);
		const [user] = await run(
			'SELECT id FROM users WHERE username = ? LIMIT 1',
			[`t494-${suffix}`]
		);
		userId = Number(user.id);

		// These fixtures carry explicit agreed terms, so the synthetic month must
		// be priced under the agreed-pay cutover rather than projected to legacy.
		await setCutoverMonth(HOURLY_MONTH, userId);
		hourlyEmployee = await insertEmployee(`T494H${suffix}`, 'Hana');
		await run(`UPDATE employees SET exit_date = '2031-07-31' WHERE id = ?`, [
			hourlyEmployee,
		]);
		await run(
			`INSERT INTO employee_salary_profile
       (employee_id, effective_from, effective_to, da_year, is_active, pay_basis,
        agreed_hourly_wage, salary_type)
     VALUES (?, '2020-01-01', '2031-07-31', 2026, 1, 'hourly', '275.50', 'hourly')`,
			[hourlyEmployee]
		);
		await run(
			`INSERT INTO payroll_runs (month, year, run_number, status)
       VALUES (7, 2031, 1, 'draft')`
		);
		const [hourlyRun] = await run(
			'SELECT id FROM payroll_runs WHERE month = 7 AND year = 2031 LIMIT 1'
		);
		hourlyRunId = Number(hourlyRun.id);
		await run(
			`INSERT INTO employee_timesheet_submissions
       (employee_id, month, version, status, payable_hours, revision, evidence,
        submitted_by, submitted_at, submitted_at_ms)
       VALUES (?, ?, 1, 'submitted', 10.0000, REPEAT('a', 64), '{}', ?, '2031-07-31 10:00:00', 0)`,
			[hourlyEmployee, HOURLY_MONTH, userId]
		);
		const [hourlySubmission] = await run(
			`SELECT id FROM employee_timesheet_submissions
        WHERE employee_id = ? AND month = ? AND version = 1 LIMIT 1`,
			[hourlyEmployee, HOURLY_MONTH]
		);
		hourlySubmissionV1 = Number(hourlySubmission.id);

		await run(
			`INSERT INTO payroll_runs (month, year, run_number, status)
       VALUES (8, 2031, 1, 'draft')`
		);
		const [payrollRun] = await run(
			'SELECT id FROM payroll_runs WHERE month = 8 AND year = 2031 LIMIT 1'
		);
		runId = Number(payrollRun.id);

		slipA = await insertSlip(employeeA, '100.00', '100.00', '0.00');
		slipB = await insertSlip(employeeB, '200.00', '200.00', '0.00');

		// Slip B consumes a submitted Timesheet version, so the same savepoint
		// proves the caller-connection `payrolled` transition rolls back too.
		await run(
			`INSERT INTO employee_timesheet_submissions
       (employee_id, month, version, status, payable_hours, revision, evidence,
        submitted_by, submitted_at, submitted_at_ms)
       VALUES (?, ?, 1, 'submitted', 10.0000, REPEAT('a', 64), '{}', ?, '2031-08-31 10:00:00', 0)`,
			[employeeB, MONTH, userId]
		);
		const [submission] = await run(
			`SELECT id FROM employee_timesheet_submissions
        WHERE employee_id = ? AND month = ? LIMIT 1`,
			[employeeB, MONTH]
		);
		submissionId = Number(submission.id);
		await run(
			'UPDATE payroll_slips SET timesheet_submission_id = ? WHERE id = ?',
			[submissionId, slipB]
		);
	});

	afterAll(async () => {
		await run('DROP TRIGGER IF EXISTS payroll_submit_audit_gate');
		await setCutoverMonth(null, null);
		const months = ['2031-07-01', '2031-08-01', '2031-10-01'];
		const monthList = months.map(() => '?').join(',');
		// Clean the dedicated fixture range even when beforeAll failed part-way:
		// the NEXT run on this disposable database must start from an empty month.
		await run(
			`DELETE s FROM payroll_employee_allocation_shares s
         JOIN payroll_employee_allocations a ON a.id = s.allocation_id
         JOIN payroll_slips ps ON ps.id = a.payroll_slip_id
        WHERE ps.month IN (${monthList})`,
			months
		);
		await run(
			`DELETE FROM payroll_employee_allocations
        WHERE payroll_slip_id IN (SELECT id FROM payroll_slips WHERE month IN (${monthList}))`,
			months
		);
		await run(
			`DELETE FROM payroll_allocation_events
        WHERE source_id IN (SELECT id FROM payroll_slips WHERE month IN (${monthList}))`,
			months
		);
		await run(
			`DELETE FROM employee_salary_payroll_use
        WHERE employee_id IN (
          SELECT id FROM employees WHERE employee_id LIKE 'T494%' OR employee_id LIKE 'T486%')`
		);
		await run(
			`DELETE FROM payroll_audit_logs
        WHERE employee_id IN (
          SELECT id FROM employees WHERE employee_id LIKE 'T494%' OR employee_id LIKE 'T486%')
           OR payroll_run_id IN (SELECT id FROM payroll_runs WHERE year = 2031)`
		);
		await run(
			`DELETE FROM employee_timesheet_submissions
        WHERE employee_id IN (
          SELECT id FROM employees WHERE employee_id LIKE 'T494%' OR employee_id LIKE 'T486%')`
		);
		await run(
			`DELETE FROM payroll_slips WHERE month IN (${monthList})`,
			months
		);
		await run(
			`DELETE FROM payroll_run_rosters
        WHERE run_id IN (SELECT id FROM payroll_runs WHERE year = 2031)`
		);
		await run('DELETE FROM payroll_runs WHERE year = 2031');
		await run(
			"DELETE FROM users WHERE username LIKE 't494-%' OR username LIKE 't486-%'"
		);
		await run(
			`DELETE FROM employee_salary_profile
        WHERE employee_id IN (
          SELECT id FROM employees WHERE employee_id LIKE 'T494%' OR employee_id LIKE 'T486%')`
		);
		await run(
			"DELETE FROM employees WHERE employee_id LIKE 'T494%' OR employee_id LIKE 'T486%'"
		);
	});

	it('rolls back only the slip whose required submit audit fails', async () => {
		// A database-level trigger is the most faithful forced postcondition
		// failure: the slip row, its allocation, and its use evidence have already
		// been written inside the savepoint when the audit INSERT fails.
		await run(
			`CREATE TRIGGER payroll_submit_audit_gate
       BEFORE INSERT ON payroll_audit_logs FOR EACH ROW
       BEGIN
         IF NEW.entity_type = 'payroll_slip' AND NEW.action = 'submit'
            AND NEW.entity_id = ${slipB} THEN
           SIGNAL SQLSTATE '45000'
             SET MESSAGE_TEXT = 'forced submit audit failure';
         END IF;
       END`
		);

		const outcome = await withTransaction((db) =>
			submitPayrollRun({
				db,
				month: MONTH,
				actorId: userId,
				now: new Date('2031-09-01T04:00:00.000Z'),
			})
		);

		expect(outcome.status).toBe(200);
		expect(outcome.body.data).toMatchObject({
			status: 'processing',
			complete: false,
			eligible_count: 2,
		});
		expect(
			outcome.body.data.submitted.map(
				(entry: { slip_id: number }) => entry.slip_id
			)
		).toEqual([slipA]);
		expect(outcome.body.data.unsubmitted).toEqual([
			expect.objectContaining({
				slip_id: slipB,
				reason: 'submission_failed',
			}),
		]);
		expect(outcome.body.data.unsubmitted[0].reason_label).toMatch(
			/forced submit audit failure/
		);

		const [slipARow] = await run(
			'SELECT submitted_at, submitted_by FROM payroll_slips WHERE id = ?',
			[slipA]
		);
		const [slipBRow] = await run(
			'SELECT submitted_at, submitted_by FROM payroll_slips WHERE id = ?',
			[slipB]
		);
		expect(slipARow.submitted_at).not.toBeNull();
		expect(Number(slipARow.submitted_by)).toBe(userId);
		// The failed slip's UPDATE, allocation, and use evidence all rolled back.
		expect(slipBRow.submitted_at).toBeNull();
		expect(slipBRow.submitted_by).toBeNull();

		const allocations = await run(
			`SELECT payroll_slip_id, version, kind
         FROM payroll_employee_allocations
        WHERE payroll_slip_id IN (?, ?) ORDER BY payroll_slip_id`,
			[slipA, slipB]
		);
		expect(allocations).toHaveLength(1);
		expect(Number(allocations[0].payroll_slip_id)).toBe(slipA);
		expect(allocations[0].kind).toBe('finalization');

		const useRows = await run(
			`SELECT employee_id FROM employee_salary_payroll_use
        WHERE month = ? AND employee_id IN (?, ?)`,
			[MONTH, employeeA, employeeB]
		);
		expect(useRows.map((row) => Number(row.employee_id))).toEqual([employeeA]);

		const audits = await run(
			`SELECT entity_id FROM payroll_audit_logs
        WHERE action = 'submit' AND entity_type = 'payroll_slip'
          AND payroll_run_id = ?`,
			[runId]
		);
		expect(audits.map((row) => Number(row.entity_id))).toEqual([slipA]);

		// The Timesheet transition ran on the caller's connection and rolled back
		// with the failed slip's savepoint.
		const [submissionRow] = await run(
			'SELECT status, payroll_slip_id FROM employee_timesheet_submissions WHERE id = ?',
			[submissionId]
		);
		expect(submissionRow.status).toBe('submitted');
		expect(submissionRow.payroll_slip_id).toBeNull();

		const [runRow] = await run(
			'SELECT status, processed_by FROM payroll_runs WHERE id = ?',
			[runId]
		);
		expect(runRow.status).toBe('processing');
		expect(Number(runRow.processed_by)).toBe(userId);
	});

	it('prices an hourly draft from the submitted 10-hour Timesheet at the payroll month', async () => {
		const latest = await withDb((db) =>
			loadLatestTimesheetSubmission(hourlyEmployee, '2031-07', { db })
		);
		expect(latest?.payable_hours).toBe('10.0000');
		const monthRows = await withDb((db) =>
			loadMonthTimesheetSubmissions('2031-07', { db })
		);
		expect(monthRows.map((row) => Number(row.employee_id))).toContain(
			hourlyEmployee
		);

		const payroll = await withTransaction((db) =>
			generatePayrollSlip(hourlyEmployee, HOURLY_MONTH, {
				db,
				payrollRunId: hourlyRunId,
				actorId: userId,
			})
		);
		expect(payroll).toMatchObject({
			pay_basis: 'hourly',
			agreed_hourly_wage: 275.5,
			payable_hours: '10.0000',
			gross: 2755,
			total_earnings: 2755,
			timesheet_submission_id: hourlySubmissionV1,
			timesheet_submission_version: 1,
		});

		// A resubmission is a named stale reason on the same draft.
		await run(
			`INSERT INTO employee_timesheet_submissions
         (employee_id, month, version, status, payable_hours, revision, evidence,
          submitted_by, submitted_at, submitted_at_ms)
         VALUES (?, ?, 2, 'submitted', 12.0000, REPEAT('a', 64), '{}', ?, '2031-07-31 11:00:00', 0)`,
			[hourlyEmployee, HOURLY_MONTH, userId]
		);
		const [v2] = await run(
			`SELECT id FROM employee_timesheet_submissions
          WHERE employee_id = ? AND month = ? AND version = 2 LIMIT 1`,
			[hourlyEmployee, HOURLY_MONTH]
		);
		hourlySubmissionV2 = Number(v2.id);
		await run(
			`UPDATE employee_timesheet_submissions SET status = 'superseded'
        WHERE id = ?`,
			[hourlySubmissionV1]
		);
		const [slipRow] = await run(
			'SELECT * FROM payroll_slips WHERE employee_id = ? AND month = ? LIMIT 1',
			[hourlyEmployee, HOURLY_MONTH]
		);
		const stale = await withDb((db) =>
			loadDraftReview(db, HOURLY_MONTH, [slipRow])
		);
		expect(stale.slips[0]?.stale).toBe(true);
		expect(stale.slips[0]?.reasons.map((reason) => reason.code)).toContain(
			'timesheet_resubmitted'
		);

		// Recalculation prices the new 12-hour version; submission consumes it
		// exactly once, on the caller's transaction.
		const recalculated = await withTransaction((db) =>
			recalculateDraftSlip(db, {
				slipId: Number(slipRow.id),
				reason: 'Use the resubmitted Timesheet version',
				performedBy: userId,
			})
		);
		expect(recalculated.ok).toBe(true);
		const [repriced] = await run(
			'SELECT * FROM payroll_slips WHERE id = ? LIMIT 1',
			[slipRow.id]
		);
		expect(repriced).toMatchObject({
			payable_hours: '12.0000',
			timesheet_submission_version: 2,
		});
		expect(Number(repriced.total_earnings)).toBe(3306);

		const outcome = await withTransaction((db) =>
			submitPayrollRun({
				db,
				month: HOURLY_MONTH,
				actorId: userId,
				now: new Date('2031-08-01T04:00:00.000Z'),
			})
		);
		expect(outcome.status).toBe(200);
		const [submitted] = await run(
			'SELECT submitted_at, timesheet_submission_id FROM payroll_slips WHERE id = ?',
			[slipRow.id]
		);
		expect(submitted.submitted_at).not.toBeNull();
		expect(Number(submitted.timesheet_submission_id)).toBe(hourlySubmissionV2);
		const [payrolled] = await run(
			'SELECT status, payroll_slip_id FROM employee_timesheet_submissions WHERE id = ?',
			[hourlySubmissionV2]
		);
		expect(payrolled.status).toBe('payrolled');
		expect(Number(payrolled.payroll_slip_id)).toBe(Number(slipRow.id));
	});

	it('finishes the remaining slip and finalizes the run only when every eligible slip is submitted', async () => {
		await run('DROP TRIGGER IF EXISTS payroll_submit_audit_gate');
		await run(
			`UPDATE payroll_slips
          SET net_pay = '150.00', total_deductions = '50.00'
        WHERE id = ? AND submitted_at IS NULL`,
			[slipB]
		);

		const outcome = await withTransaction((db) =>
			submitPayrollRun({
				db,
				month: MONTH,
				actorId: userId,
				now: new Date('2031-09-01T05:00:00.000Z'),
			})
		);

		expect(outcome.body.data).toMatchObject({
			status: 'finalized',
			complete: true,
			counts: { submitted: 2, unsubmitted: 0 },
		});
		expect(outcome.body.data.submitted).toHaveLength(2);
		expect(outcome.body.data.roster_version).toEqual(expect.any(Number));

		const [runRow] = await run(
			'SELECT status, finalized_by, total_employees FROM payroll_runs WHERE id = ?',
			[runId]
		);
		expect(runRow.status).toBe('finalized');
		expect(Number(runRow.finalized_by)).toBe(userId);
		expect(Number(runRow.total_employees)).toBe(2);

		const slipRows = await run(
			`SELECT submitted_at FROM payroll_slips
        WHERE month = ? AND employee_id IN (?, ?) ORDER BY employee_id`,
			[MONTH, employeeA, employeeB]
		);
		expect(slipRows.every((row) => row.submitted_at !== null)).toBe(true);

		// The second attempt consumed the submitted Timesheet version once.
		const [submissionRow] = await run(
			'SELECT status, payroll_slip_id FROM employee_timesheet_submissions WHERE id = ?',
			[submissionId]
		);
		expect(submissionRow.status).toBe('payrolled');
		expect(Number(submissionRow.payroll_slip_id)).toBe(slipB);

		const rosterRows = await run(
			'SELECT version, members FROM payroll_run_rosters WHERE run_id = ?',
			[runId]
		);
		expect(rosterRows).toHaveLength(1);
		const savedMembers =
			typeof rosterRows[0].members === 'string'
				? JSON.parse(rosterRows[0].members)
				: rosterRows[0].members;
		expect(savedMembers).toHaveLength(2);
	});

	it('recovers a partial run when a missing agreement is fixed and only the missing draft is generated (#486)', async () => {
		const recoveryMonth = '2031-10-01';
		const [year, monthNumber] = recoveryMonth.split('-').map(Number);
		let employeeE = 0;
		let employeeF = 0;
		let recoveryRunId = 0;
		let slipF = 0;

		try {
			// The other fixtures are active Employees with profiles from 2020, so
			// they would otherwise join this month's expected roster. End their
			// employment before the recovery month and restore it after.
			await run(
				`UPDATE employees SET exit_date = '2031-09-30' WHERE id IN (?, ?)`,
				[employeeA, employeeB]
			);
			await setCutoverMonth(recoveryMonth, userId);
			employeeE = await insertEmployee(`T486E${suffix}`, 'Meera');
			employeeF = await insertEmployee(`T486F${suffix}`, 'Vikram');
			await insertMonthlyProfile(employeeF, '200.00');

			await run(
				`INSERT INTO payroll_runs (month, year, run_number, status)
         VALUES (?, ?, 1, 'draft')`,
				[monthNumber, year]
			);
			const [recoveryRun] = await run(
				`SELECT id FROM payroll_runs
          WHERE month = ? AND year = ? AND run_number = 1 LIMIT 1`,
				[monthNumber, year]
			);
			recoveryRunId = Number(recoveryRun.id);

			await run(
				`INSERT INTO payroll_slips
           (month, employee_id, gross, basic, hra, conveyance, call_allowance,
            total_earnings, total_deductions, net_pay, employer_cost,
            payment_status, pay_basis)
         VALUES (?, ?, '200.00', '200.00', '0.00', '0.00', '0.00', '200.00',
                 '0.00', '200.00', '200.00', 'pending', 'monthly')`,
				[recoveryMonth, employeeF]
			);
			const [slipRow] = await run(
				`SELECT id FROM payroll_slips
          WHERE month = ? AND employee_id = ? LIMIT 1`,
				[recoveryMonth, employeeF]
			);
			slipF = Number(slipRow.id);

			// Employee E has no covering agreement yet, so this attempt can
			// record only F. The run must stay partial and name E.
			const partial = await withTransaction((db) =>
				submitPayrollRun({
					db,
					month: recoveryMonth,
					actorId: userId,
					now: new Date('2031-11-01T04:00:00.000Z'),
				})
			);
			expect(partial.body.data).toMatchObject({
				status: 'processing',
				complete: false,
				eligible_count: 1,
			});
			expect(partial.body.data.unsubmitted).toEqual([
				expect.objectContaining({
					employee_id: employeeE,
					slip_id: null,
					reason: 'salary_profile_missing',
				}),
			]);

			const [beforeGeneration] = await run(
				'SELECT submitted_at FROM payroll_slips WHERE id = ?',
				[slipF]
			);

			// The operator fixes the agreement, then Generate adds only E's draft.
			await insertMonthlyProfile(employeeE, '100.00');
			const generated = await withTransaction(async (db) => {
				const period = payrollPeriod(recoveryMonth);
				const lockedRun = await findPayrollRun(db, period, {
					forUpdate: true,
				});
				return generateMonthlyPayroll(recoveryMonth, null, false, null, {
					db,
					payrollRunId: Number(lockedRun.id),
					actorId: userId,
				});
			});
			expect(generated).toMatchObject({ success: 1, skipped: 1 });
			expect(
				generated.created.map(
					(entry: { employee_id: number }) => entry.employee_id
				)
			).toEqual([employeeE]);

			const monthRows = await run(
				`SELECT id, employee_id, submitted_at FROM payroll_slips
          WHERE month = ? ORDER BY employee_id`,
				[recoveryMonth]
			);
			expect(monthRows).toHaveLength(2);
			const employeeFRow = monthRows.find(
				(row) => Number(row.employee_id) === employeeF
			);
			const employeeERow = monthRows.find(
				(row) => Number(row.employee_id) === employeeE
			);
			const slipE = Number(employeeERow.id);
			// The submitted snapshot was skipped, never repriced or re-recorded.
			expect(employeeFRow.submitted_at).toEqual(beforeGeneration.submitted_at);
			expect(employeeERow.submitted_at).toBeNull();

			const completed = await withTransaction((db) =>
				submitPayrollRun({
					db,
					month: recoveryMonth,
					actorId: userId,
					now: new Date('2031-11-01T05:00:00.000Z'),
				})
			);
			expect(completed.body.data).toMatchObject({
				status: 'finalized',
				complete: true,
				counts: {
					submitted: 2,
					unsubmitted: 0,
					attempted: 1,
					already_submitted: 1,
				},
			});
			const [afterCompletion] = await run(
				'SELECT submitted_at FROM payroll_slips WHERE id = ?',
				[slipF]
			);
			expect(afterCompletion.submitted_at).toEqual(
				beforeGeneration.submitted_at
			);

			// One frozen allocation and one use row per submitted Employee;
			// re-submitting F did not allocate or protect it twice.
			const allocations = await run(
				`SELECT payroll_slip_id, version FROM payroll_employee_allocations
          WHERE payroll_slip_id IN (?, ?) ORDER BY payroll_slip_id`,
				[slipF, slipE]
			);
			expect(allocations).toHaveLength(2);
			const allocationVersions = new Map(
				allocations.map((row) => [
					Number(row.payroll_slip_id),
					Number(row.version),
				])
			);
			expect(allocationVersions.get(slipF)).toBe(1);
			expect(allocationVersions.get(slipE)).toBe(1);

			const useRows = await run(
				`SELECT employee_id FROM employee_salary_payroll_use
          WHERE month = ? AND employee_id IN (?, ?)`,
				[recoveryMonth, employeeE, employeeF]
			);
			expect(useRows).toHaveLength(2);
			expect(
				useRows
					.map((row) => Number(row.employee_id))
					.sort((left, right) => left - right)
			).toEqual([employeeE, employeeF].sort((left, right) => left - right));
		} finally {
			await setCutoverMonth(MONTH, userId);
			if (employeeA || employeeB) {
				await run('UPDATE employees SET exit_date = NULL WHERE id IN (?, ?)', [
					employeeA,
					employeeB,
				]);
			}
			if (recoveryRunId) {
				await run('DELETE FROM payroll_audit_logs WHERE payroll_run_id = ?', [
					recoveryRunId,
				]);
			}
			if (employeeE || employeeF) {
				await run(
					`DELETE s FROM payroll_employee_allocation_shares s
             JOIN payroll_employee_allocations a ON a.id = s.allocation_id
            WHERE a.employee_id IN (?, ?)`,
					[employeeE, employeeF]
				);
			}
			await run(
				`DELETE FROM payroll_allocation_events
          WHERE source_id IN (SELECT id FROM payroll_slips WHERE month = ?)`,
				[recoveryMonth]
			);
			if (employeeE || employeeF) {
				await run(
					'DELETE FROM payroll_employee_allocations WHERE employee_id IN (?, ?)',
					[employeeE, employeeF]
				);
				await run(
					'DELETE FROM employee_salary_payroll_use WHERE employee_id IN (?, ?)',
					[employeeE, employeeF]
				);
				await run(
					'DELETE FROM employee_timesheet_submissions WHERE employee_id IN (?, ?)',
					[employeeE, employeeF]
				);
			}
			await run('DELETE FROM payroll_slips WHERE month = ?', [recoveryMonth]);
			if (employeeE || employeeF) {
				await run(
					'DELETE FROM employee_salary_profile WHERE employee_id IN (?, ?)',
					[employeeE, employeeF]
				);
			}
			if (recoveryRunId) {
				await run('DELETE FROM payroll_run_rosters WHERE run_id = ?', [
					recoveryRunId,
				]);
				await run('DELETE FROM payroll_runs WHERE id = ?', [recoveryRunId]);
			}
			if (employeeE || employeeF) {
				await run('DELETE FROM employees WHERE id IN (?, ?)', [
					employeeE,
					employeeF,
				]);
			}
		}
	});
});
