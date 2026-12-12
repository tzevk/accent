import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb } from '@/utils/database';
import {
	readEmployeeProjectWorkReviews,
	readProjectWorkReviewRoster,
	recordProjectWorkReview,
} from '@/server/project-work-reviews/store';

/**
 * Real MariaDB proof for #499: append-only review versions, correction,
 * withdrawal, and Project-scoped roster evidence. Run only against the owned
 * disposable database:
 *
 *   DEV_DB_NAME=accent_486_t499 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   PROJECT_WORK_REVIEW_DB_TEST=1 \
 *   npm test -- src/server/project-work-reviews/store.integration.test.ts --run
 *
 * The ordinary unit suite skips it; CI does not own this disposable target.
 */
const enabled =
	process.env.PROJECT_WORK_REVIEW_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t499' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const EMPLOYEE_CODE = `T499${suffix}`;
const OTHER_EMPLOYEE_CODE = `${EMPLOYEE_CODE}B`;
const USERNAME = `t499-${suffix}`;
const EMAIL = `t499-${suffix}@example.com`;
const ASSIGNMENT_ID = randomUUID();
const OTHER_ASSIGNMENT_ID = randomUUID();

let employeeId = 0;
let otherEmployeeId = 0;
let userId = 0;
let projectId = 0;
let otherProjectId = 0;

async function run(sql: string, params: unknown[] = []) {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [
			Array<Record<string, unknown>>,
			unknown,
		];
		return rows;
	});
}

async function countVersions() {
	const rows = await run(
		`SELECT COUNT(*) AS total FROM project_work_reviews
		 WHERE project_id = ? AND employee_id = ? AND month = '2026-05-01'`,
		[projectId, employeeId]
	);
	return Number(rows[0]?.total ?? 0);
}

describeDb('Project Lead review persistence (#499)', () => {
	beforeAll(async () => {
		await run(
			`INSERT INTO employees
			 (employee_id, first_name, last_name, email, status, isDelete)
			 VALUES (?, 'Review', 'Fixture', ?, 'active', 0)`,
			[EMPLOYEE_CODE, EMAIL]
		);
		const [employee] = await run(
			'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
			[EMPLOYEE_CODE]
		);
		employeeId = Number(employee.id);
		await run(
			`INSERT INTO employees
			 (employee_id, first_name, last_name, email, status, isDelete)
			 VALUES (?, 'Other', 'Fixture', ?, 'active', 0)`,
			[OTHER_EMPLOYEE_CODE, `${suffix}-b@example.com`]
		);
		const [otherEmployee] = await run(
			'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
			[OTHER_EMPLOYEE_CODE]
		);
		otherEmployeeId = Number(otherEmployee.id);
		await run(
			`INSERT INTO users
			 (username, password_hash, email, full_name, status, employee_id,
			  is_active, isDelete, is_super_admin)
			 VALUES (?, 'x', ?, 'Review Lead', 'active', ?, 1, 0, 0)`,
			[USERNAME, `${USERNAME}@example.com`, employeeId]
		);
		const [user] = await run(
			'SELECT id FROM users WHERE username = ? LIMIT 1',
			[USERNAME]
		);
		userId = Number(user.id);
		await run(
			`INSERT INTO projects (project_title, project_code, status)
			 VALUES ('Review fixture', ?, 'ONGOING')`,
			[`T499-${suffix}`]
		);
		const [project] = await run(
			'SELECT project_id FROM projects WHERE project_code = ? LIMIT 1',
			[`T499-${suffix}`]
		);
		projectId = Number(project.project_id);
		await run(
			`INSERT INTO projects (project_title, project_code, status)
			 VALUES ('Other review fixture', ?, 'ONGOING')`,
			[`T499-${suffix}-OTHER`]
		);
		const [otherProject] = await run(
			'SELECT project_id FROM projects WHERE project_code = ? LIMIT 1',
			[`T499-${suffix}-OTHER`]
		);
		otherProjectId = Number(otherProject.project_id);
		await run(
			`INSERT INTO user_activity_assignments
			 (id, user_id, employee_id, project_id, activity_name, status, daily_entries)
			 VALUES (?, ?, ?, ?, 'Development', 'In Progress', ?)`,
			[
				ASSIGNMENT_ID,
				userId,
				employeeId,
				projectId,
				JSON.stringify([{ date: '2026-05-04', hours: '8.5' }]),
			]
		);
		await run(
			`INSERT INTO user_activity_assignments
			 (id, user_id, employee_id, project_id, activity_name, status, daily_entries)
			 VALUES (?, ?, ?, ?, 'Development', 'In Progress', ?)`,
			[
				OTHER_ASSIGNMENT_ID,
				userId,
				otherEmployeeId,
				projectId,
				JSON.stringify([{ date: '2026-05-05', hours: '7.5' }]),
			]
		);
	});

	afterAll(async () => {
		await run('DELETE FROM project_work_reviews WHERE employee_id IN (?, ?)', [
			employeeId,
			otherEmployeeId,
		]);
		await run('DELETE FROM user_activity_assignments WHERE id = ?', [
			OTHER_ASSIGNMENT_ID,
		]);
		await run('DELETE FROM user_activity_assignments WHERE id = ?', [
			ASSIGNMENT_ID,
		]);
		await run('DELETE FROM users WHERE id = ?', [userId]);
		await run('DELETE FROM projects WHERE project_id IN (?, ?)', [
			projectId,
			otherProjectId,
		]);
		await run('DELETE FROM employees WHERE id IN (?, ?)', [
			employeeId,
			otherEmployeeId,
		]);
	});

	it('stores no pay amount, Pay Basis, or Payroll Slip link', async () => {
		const columns = await run(
			`SELECT COLUMN_NAME FROM information_schema.columns
			 WHERE table_schema = DATABASE() AND table_name = 'project_work_reviews'`
		);
		expect(columns.map((column) => column.COLUMN_NAME)).toEqual(
			expect.not.arrayContaining([
				'pay_basis',
				'gross',
				'net_pay',
				'payroll_slip_id',
			])
		);
	});

	it('reads an unreviewed Employee + month as an absence, not an error', async () => {
		expect(await readEmployeeProjectWorkReviews(employeeId, '2026-04')).toEqual(
			[]
		);
	});

	it('lists recorded Project work beside the current review state', async () => {
		const roster = await withDb((db) =>
			readProjectWorkReviewRoster(db, projectId, '2026-05')
		);
		expect(roster).toEqual([
			{
				employee_id: otherEmployeeId,
				employee_code: OTHER_EMPLOYEE_CODE,
				name: 'Other Fixture',
				hours: 7.5,
				review: null,
			},
			{
				employee_id: employeeId,
				employee_code: EMPLOYEE_CODE,
				name: 'Review Fixture',
				hours: 8.5,
				review: null,
			},
		]);
	});

	it('records a review with its reviewer and time', async () => {
		const result = await recordProjectWorkReview({
			projectId,
			employeeId,
			userId,
			month: '2026-05',
			action: 'review',
			note: 'Checked daily entries',
			now: new Date('2026-06-02T04:00:00.000Z'),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.review).toMatchObject({
			project_id: projectId,
			employee_id: employeeId,
			month: '2026-05',
			version: 1,
			status: 'reviewed',
			note: 'Checked daily entries',
			reviewed_by: userId,
			reviewed_by_name: 'Review Lead',
			reviewed_at: '2026-06-02 04:00:00',
		});
	});

	it('keeps the prior version when the Lead corrects the note', async () => {
		const result = await recordProjectWorkReview({
			projectId,
			employeeId,
			userId,
			month: '2026-05',
			action: 'review',
			note: 'Checked the corrected log',
			now: new Date('2026-06-03T04:00:00.000Z'),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.review).toMatchObject({
			version: 2,
			status: 'reviewed',
			note: 'Checked the corrected log',
		});
		expect(await countVersions()).toBe(2);
		const current = await readEmployeeProjectWorkReviews(employeeId, '2026-05');
		expect(current).toHaveLength(1);
		expect(current[0]).toMatchObject({
			version: 2,
			note: 'Checked the corrected log',
		});
	});

	it('withdraws with a new version and refuses a second withdrawal', async () => {
		const result = await recordProjectWorkReview({
			projectId,
			employeeId,
			userId,
			month: '2026-05',
			action: 'withdraw',
			now: new Date('2026-06-04T04:00:00.000Z'),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.review).toMatchObject({
			version: 3,
			status: 'withdrawn',
			reviewed_at: '2026-06-04 04:00:00',
		});
		expect(await countVersions()).toBe(3);

		const second = await recordProjectWorkReview({
			projectId,
			employeeId,
			userId,
			month: '2026-05',
			action: 'withdraw',
		});
		expect(second).toMatchObject({ ok: false, problem: 'review_not_found' });
		expect(await countVersions()).toBe(3);
	});

	it('keeps a current review visible and withdrawable after the source work changes', async () => {
		await run(
			`UPDATE user_activity_assignments SET daily_entries = '[]' WHERE id = ?`,
			[ASSIGNMENT_ID]
		);
		const roster = await withDb((db) =>
			readProjectWorkReviewRoster(db, projectId, '2026-05')
		);
		expect(roster).toHaveLength(2);
		expect(roster).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					employee_id: employeeId,
					hours: 0,
					review: expect.objectContaining({ status: 'withdrawn' }),
				}),
			])
		);
		await run(
			`UPDATE user_activity_assignments SET daily_entries = ? WHERE id = ?`,
			[JSON.stringify([{ date: '2026-05-04', hours: '8.5' }]), ASSIGNMENT_ID]
		);
	});

	it('keeps each Employee current review on one Project roster', async () => {
		const other = await recordProjectWorkReview({
			projectId,
			employeeId: otherEmployeeId,
			userId,
			month: '2026-05',
			action: 'review',
			note: 'Second employee checked',
		});
		expect(other.ok).toBe(true);

		const roster = await withDb((db) =>
			readProjectWorkReviewRoster(db, projectId, '2026-05')
		);
		expect(roster.map((row) => row.employee_id).sort()).toEqual(
			[employeeId, otherEmployeeId].sort()
		);
		const byEmployee = new Map(roster.map((row) => [row.employee_id, row]));
		expect(byEmployee.get(employeeId)).toMatchObject({
			hours: 8.5,
			review: { status: 'withdrawn', version: 3 },
		});
		expect(byEmployee.get(otherEmployeeId)).toMatchObject({
			hours: 7.5,
			review: {
				status: 'reviewed',
				version: 1,
				note: 'Second employee checked',
			},
		});
	});

	it('keeps each Project review separate for the same Employee and month', async () => {
		await recordProjectWorkReview({
			projectId: otherProjectId,
			employeeId,
			userId,
			month: '2026-05',
			action: 'review',
			note: 'Other project',
		});
		const current = await readEmployeeProjectWorkReviews(employeeId, '2026-05');
		expect(current.map((review) => review.project_id).sort()).toEqual(
			[projectId, otherProjectId].sort()
		);
	});
});
