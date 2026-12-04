import { randomUUID } from 'node:crypto';
import type { APIResponse } from '@playwright/test';
import type { RowDataPacket } from 'mysql2/promise';
import {
	readWorkPeriodProjection,
	readWorkPeriods,
	seedEmployeeWorkPeriodFixture,
} from '../fixtures/employee-time.ts';
import { connectFixtureReader } from '../support/runtime.ts';
import { expect, test } from '../support/test.ts';

function istMs(local: string): number {
	return Date.parse(`${local}:00+05:30`);
}

test('independent Employees can save Work Periods concurrently', async ({
	db,
	runtime,
	namespace,
	playwright,
}) => {
	const [rows] = await db.query<RowDataPacket[]>(
		'SELECT id FROM work_periods LIMIT 1'
	);
	// The owned single-spec group gives both Employees the same empty index gap.
	expect(rows).toHaveLength(0);
	const a = await seedEmployeeWorkPeriodFixture(db, `${namespace}-a`);
	const b = await seedEmployeeWorkPeriodFixture(db, `${namespace}-b`);
	const client = await playwright.request.newContext({
		baseURL: runtime.baseUrl,
	});
	const locker = await connectFixtureReader(runtime);
	let saving: Promise<APIResponse> | undefined;
	try {
		const login = await client.post('/api/login', {
			data: { username: a.login.username, password: a.login.password },
		});
		expect(login.status()).toBe(200);

		await locker.query('SET SESSION innodb_lock_wait_timeout = 10');
		await locker.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
		await locker.beginTransaction();
		await locker.execute('SELECT id FROM employees WHERE id = ? FOR UPDATE', [
			b.employee.id,
		]);
		const [existing] = await locker.execute<RowDataPacket[]>(
			`SELECT id FROM work_periods
			 WHERE employee_id = ? AND start_ms < ? AND end_ms > ?
			 LIMIT 1 FOR UPDATE`,
			[b.employee.id, istMs(b.self.end), istMs(b.self.start)]
		);
		expect(existing).toHaveLength(0);

		saving = client.post('/api/work-periods', {
			data: {
				projectId: a.primary.project.id,
				disciplineId: a.discipline.id,
				activityId: a.primary.id,
				subActivityId: null,
				start: a.self.start,
				end: a.self.end,
				dateCompleted: a.self.dateCompleted,
				quantity: 2.5,
				remarks: a.self.remarks,
			},
			timeout: 45_000,
		});
		// Confirm A reached the write before attempting B's insert. Old code
		// takes a second gap lock before inserting, so one transaction deadlocks.
		await expect
			.poll(
				async () => {
					const [[waiting]] = await db.query<RowDataPacket[]>(
						`SELECT COUNT(*) AS count FROM information_schema.INNODB_TRX
				 WHERE trx_state = 'LOCK WAIT'
				   AND LTRIM(trx_query) LIKE 'INSERT INTO work_periods%'`
					);
					return Number(waiting?.count);
				},
				{
					timeout: 20_000,
					message: 'The first save must wait at the Work Period insert',
				}
			)
			.toBe(1);

		let insertOutcome = 'inserted';
		try {
			await locker.execute(
				`INSERT INTO work_periods
				 (id, assignment_id, employee_id, start_ms, end_ms, date_completed, quantity)
				 VALUES (?, ?, ?, ?, ?, ?, 1)`,
				[
					randomUUID(),
					b.primary.assignmentId,
					b.employee.id,
					istMs(b.self.start),
					istMs(b.self.end),
					b.self.dateCompleted,
				]
			);
		} catch (error) {
			const code =
				error && typeof error === 'object' && 'code' in error
					? error.code
					: undefined;
			insertOutcome =
				code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT'
					? code
					: 'unexpected database error';
		}
		await locker.rollback();
		const saved = await saving;
		expect({
			httpStatus: saved.status(),
			independentInsert: insertOutcome,
		}).toEqual({ httpStatus: 200, independentInsert: 'inserted' });
		const body = await saved.json();
		expect(body.success).toBe(true);
		const persisted = await readWorkPeriods(db, { employeeId: a.employee.id });
		expect(persisted).toMatchObject([
			{
				id: body.data.id,
				assignmentId: a.primary.assignmentId,
				startMs: istMs(a.self.start),
				endMs: istMs(a.self.end),
				quantity: 2.5,
			},
		]);
		expect(
			await readWorkPeriodProjection(db, a.primary.assignmentId)
		).toMatchObject([
			{
				date: a.self.dateCompleted,
				qty_done: 2.5,
			},
		]);
	} finally {
		locker.destroy();
		await saving?.catch(() => {});
		await client.dispose();
		await b.dispose();
		await a.dispose();
	}
});
