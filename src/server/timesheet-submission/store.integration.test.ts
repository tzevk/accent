import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb } from '@/utils/database';
import {
	loadLatestTimesheetSubmission,
	loadMonthTimesheetSubmissions,
	markTimesheetPayrolled,
	submitTimesheet,
} from '@/server/timesheet-submission/store';

/**
 * Real MariaDB proof for #491 persistence, versioning, zero, ambiguity, and the
 * payrolled transition. Run only against the owned disposable database:
 *
 *   DEV_DB_NAME=accent_486_t491 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   TIMESHEET_SUBMISSION_DB_TEST=1 \
 *   npm test -- src/server/timesheet-submission/store.integration.test.ts --run
 *
 * The ordinary unit suite skips it; CI does not own this disposable target.
 */
const enabled =
	process.env.TIMESHEET_SUBMISSION_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t491' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const EMPLOYEE_CODE = `T491${suffix}`;
const USERNAME = `t491-${suffix}`;
const EMAIL = `t491-${suffix}@example.com`;
const ASSIGNMENT_ID = randomUUID();

let employeeId = 0;
let userId = 0;
let projectId = 0;
let payrollSlipId = 0;

async function run(sql: string, params: unknown[] = []) {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [
			Array<{ insertId?: number }>,
			unknown,
		];
		return rows;
	});
}

describeDb('Timesheet submission persistence (#491)', () => {
	beforeAll(async () => {
		await run(
			`INSERT INTO employees
			 (employee_id, first_name, last_name, email, status, isDelete)
			 VALUES (?, 'Timesheet', 'Fixture', ?, 'active', 0)`,
			[EMPLOYEE_CODE, EMAIL]
		);
		const [employee] = await run(
			'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
			[EMPLOYEE_CODE]
		);
		employeeId = Number(employee.id);
		await run(
			`INSERT INTO users
			 (username, password_hash, email, full_name, status, employee_id,
			  is_active, isDelete, is_super_admin)
			 VALUES (?, 'x', ?, 'Timesheet Fixture', 'active', ?, 1, 0, 0)`,
			[USERNAME, `${USERNAME}@example.com`, employeeId]
		);
		const [user] = await run(
			'SELECT id FROM users WHERE username = ? LIMIT 1',
			[USERNAME]
		);
		userId = Number(user.id);
		await run(
			`INSERT INTO projects (project_title, project_code, status)
			 VALUES ('Timesheet submission fixture', ?, 'ONGOING')`,
			[`T491-${suffix}`]
		);
		const [project] = await run(
			'SELECT project_id FROM projects WHERE project_code = ? LIMIT 1',
			[`T491-${suffix}`]
		);
		projectId = Number(project.project_id);
		await run(
			`INSERT INTO user_activity_assignments
			 (id, user_id, employee_id, project_id, activity_name, status, daily_entries)
			 VALUES (?, ?, ?, ?, 'Development', 'In Progress', ?)`,
			[
				ASSIGNMENT_ID,
				userId,
				employeeId,
				projectId,
				JSON.stringify([
					{ date: '2026-05-04', hours: '8.5' },
					{ date: '2026-05-05', hours: '4.25' },
					{ date: '2026-04-29', hours: '2' },
				]),
			]
		);
		await run(
			`INSERT INTO payroll_slips
			 (month, employee_id, gross, basic, hra, conveyance, call_allowance,
			  total_earnings, total_deductions, net_pay, employer_cost)
			 VALUES ('2026-05-01', ?, '1000.00', '600.00', '200.00', '100.00',
			         '100.00', '1000.00', '0.00', '1000.00', '1000.00')`,
			[employeeId]
		);
		const [slip] = await run(
			'SELECT id FROM payroll_slips WHERE employee_id = ? ORDER BY id DESC LIMIT 1',
			[employeeId]
		);
		payrollSlipId = Number(slip.id);
	});

	afterAll(async () => {
		await run(
			'DELETE FROM employee_timesheet_submissions WHERE employee_id = ?',
			[employeeId]
		);
		await run('DELETE FROM user_activity_assignments WHERE id = ?', [
			ASSIGNMENT_ID,
		]);
		await run('DELETE FROM payroll_slips WHERE id = ?', [payrollSlipId]);
		await run('DELETE FROM users WHERE id = ?', [userId]);
		await run('DELETE FROM projects WHERE project_id = ?', [projectId]);
		await run('DELETE FROM employees WHERE id = ?', [employeeId]);
	});

	it('persists the exact recorded hours, evidence, actor, and version', async () => {
		const result = await submitTimesheet({
			employeeId,
			userId,
			month: '2026-05',
			now: new Date('2026-06-01T04:00:00.000Z'),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.submission.version).toBe(1);
		expect(result.submission.status).toBe('submitted');
		expect(result.submission.payable_hours).toBe('12.7500');
		expect(result.submission.submitted_by).toBe(userId);
		expect(result.submission.submitted_at).toBe('2026-06-01 04:00:00');
		// 2026-04-29 stays in April: only the submitted month is frozen.
		expect(result.submission.evidence?.entries).toEqual([
			{ date: '2026-05-04', hours: 8.5 },
			{ date: '2026-05-05', hours: 4.25 },
		]);
		const stored = await loadLatestTimesheetSubmission(employeeId, '2026-05');
		expect(stored).toMatchObject({
			id: result.submission.id,
			version: 1,
			status: 'submitted',
			payable_hours: '12.7500',
			evidence: { month: '2026-05', payable_hours: '12.7500' },
		});
	});

	it('records a genuine zero as an explicit submitted version', async () => {
		const result = await submitTimesheet({
			employeeId,
			userId,
			month: '2026-03',
			now: new Date('2026-04-01T04:00:00.000Z'),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.submission.status).toBe('submitted');
		expect(result.submission.payable_hours).toBe('0.0000');
		expect(result.submission.evidence?.entries).toEqual([]);
		expect(
			await loadLatestTimesheetSubmission(employeeId, '2026-03')
		).toMatchObject({ version: 1, payable_hours: '0.0000' });
	});

	it('blocks an ambiguous evidence payload with a named problem', async () => {
		await run(
			'UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?',
			['{"unexpected": true}', ASSIGNMENT_ID]
		);

		const result = await submitTimesheet({
			employeeId,
			userId,
			month: '2026-06',
			now: new Date('2026-07-01T04:00:00.000Z'),
		});

		expect(result).toMatchObject({
			ok: false,
			problem: 'work_evidence_invalid',
		});
		expect(
			await loadLatestTimesheetSubmission(employeeId, '2026-06')
		).toBeNull();
		await run(
			'UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?',
			[
				JSON.stringify([
					{ date: '2026-05-04', hours: '8.5' },
					{ date: '2026-05-05', hours: '4.25' },
					{ date: '2026-04-29', hours: '2' },
				]),
				ASSIGNMENT_ID,
			]
		);
	});

	it('keeps a payrolled version while a correction appends a new submitted version', async () => {
		const first = await loadLatestTimesheetSubmission(employeeId, '2026-05');
		expect(first).not.toBeNull();
		if (!first) return;

		const payrolled = await markTimesheetPayrolled({
			submissionId: first.id,
			payrollSlipId,
			now: new Date('2026-06-05T04:00:00.000Z'),
		});
		expect(payrolled.ok).toBe(true);
		if (!payrolled.ok) return;
		expect(payrolled.submission).toMatchObject({
			status: 'payrolled',
			payroll_slip_id: payrollSlipId,
		});

		const correction = await submitTimesheet({
			employeeId,
			userId,
			month: '2026-05',
			now: new Date('2026-06-06T04:00:00.000Z'),
		});
		expect(correction.ok).toBe(true);
		if (!correction.ok) return;
		expect(correction.submission.version).toBe(2);
		expect(correction.submission.status).toBe('submitted');

		// The submitted Payroll Slip's version never changes.
		const recorded = await loadLatestTimesheetSubmission(employeeId, '2026-05');
		expect(recorded).toMatchObject({ version: 2, status: 'submitted' });
		const current = await loadMonthTimesheetSubmissions('2026-05');
		expect(current).toHaveLength(1);
		expect(current[0]).toMatchObject({ version: 2, status: 'submitted' });

		const retry = await markTimesheetPayrolled({
			submissionId: first.id,
			payrollSlipId,
		});
		expect(retry.ok).toBe(true);
		const differentSlip = await markTimesheetPayrolled({
			submissionId: first.id,
			payrollSlipId: payrollSlipId + 999_999,
		});
		expect(differentSlip).toMatchObject({
			ok: false,
			reason: 'already_payrolled',
		});
	});

	it('supersedes only the unpayrolled current version', async () => {
		await run(
			'UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?',
			[
				JSON.stringify([
					{ date: '2026-05-04', hours: '8.5' },
					{ date: '2026-05-05', hours: '4.25' },
					{ date: '2026-05-06', hours: '2' },
					{ date: '2026-04-29', hours: '2' },
				]),
				ASSIGNMENT_ID,
			]
		);
		const third = await submitTimesheet({
			employeeId,
			userId,
			month: '2026-05',
			now: new Date('2026-06-07T04:00:00.000Z'),
		});
		expect(third.ok).toBe(true);
		if (!third.ok) return;
		expect(third.submission).toMatchObject({
			version: 3,
			status: 'submitted',
			payable_hours: '14.7500',
		});

		const stored = await withDb(async (db) => {
			const [rows] = (await db.execute(
				`SELECT id, version, status, payroll_slip_id
				 FROM employee_timesheet_submissions
				 WHERE employee_id = ? AND month = '2026-05-01'
				 ORDER BY version`,
				[employeeId]
			)) as [Array<Record<string, unknown>>, unknown];
			return rows;
		});

		expect(stored).toEqual([
			expect.objectContaining({ version: 1, status: 'payrolled' }),
			expect.objectContaining({ version: 2, status: 'superseded' }),
			expect.objectContaining({ version: 3, status: 'submitted' }),
		]);
	});
});
