/**
 * Issue #468 — authenticated Work Period contention on the owned MariaDB.
 * Issue #528 extends the same evidence to External Team Members: worker
 * identity locks, overlap, touching endpoints, and exclusive ownership.
 *
 * The HTTP requests use real /api/login sessions. The race is coordinated by
 * an independently owned InnoDB worker row lock and observed lock waits, not
 * by sleeps or by hoping two promises overlap.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { expect, test } from '../support/test.ts';
import { connectFixtureReader } from '../support/runtime.ts';
import {
	AUTHORED_OVERNIGHT_PERIOD,
	readWorkPeriodProjection,
	readWorkPeriods,
	readWorkPeriodAssignmentIdentity,
	seedEmployeeWorkPeriodFixture,
	type EmployeeWorkPeriodFixture,
	type TimeLogin,
} from '../fixtures/employee-time.ts';
import {
	readExternalWorkPeriods,
	seedExternalWorkPeriodContentionFixture,
} from '../fixtures/external-team-members.ts';

const LOCK_WAIT_TIMEOUT_MS = 20_000;
const LOCK_WAIT_POLL_MS = 20;

test.setTimeout(180_000);

async function signIn(
	client: APIRequestContext,
	login: TimeLogin
): Promise<void> {
	const response = await client.post('/api/login', {
		data: { username: login.username, password: login.password },
	});
	expect(response.status()).toBe(200);
	expect((await response.json()).success).toBe(true);
}

async function expectMutation(response: APIResponse): Promise<string> {
	expect(response.status()).toBe(200);
	const body = await response.json();
	expect(body.success).toBe(true);
	expect(body.affected_rows).toBe(1);
	const id: unknown = body.data.id;
	expect(typeof id).toBe('string');
	if (typeof id !== 'string') {
		throw new Error('[work-period-contention] mutation returned no id');
	}
	return id;
}

type SelfPayloadWorker = {
	discipline: { id: string };
};
type SelfPayloadActivity = {
	id: string;
	project: { id: number };
};
type SelfPayloadPeriod = {
	start: string;
	end: string;
	quantity: number;
	dateCompleted: string;
	remarks: string;
};

function selfPayload(
	worker: SelfPayloadWorker,
	activity: SelfPayloadActivity,
	period: SelfPayloadPeriod
) {
	return {
		projectId: activity.project.id,
		disciplineId: worker.discipline.id,
		activityId: activity.id,
		subActivityId: null,
		...period,
	};
}

const TRIGGER_NAME_PATTERN = /^[A-Za-z0-9_]+$/;

async function installSaveMarkerFailure(
	db: Connection,
	fixture: EmployeeWorkPeriodFixture
): Promise<string> {
	const hash = createHash('sha256').update(fixture.namespace).digest('hex');
	const name = `WP468_${hash.slice(0, 20)}_marker`;
	if (!TRIGGER_NAME_PATTERN.test(name)) {
		throw new Error(`[work-period-contention] unsafe trigger name ${name}`);
	}
	await db.query(`DROP TRIGGER IF EXISTS \`${name}\``);
	await db.query(
		`CREATE TRIGGER \`${name}\` BEFORE INSERT ON user_activity_logs
         FOR EACH ROW
         BEGIN
           IF NEW.user_id = ${fixture.login.userId}
              AND NEW.resource_type = 'project_activity_save' THEN
             SIGNAL SQLSTATE '45000'
               SET MESSAGE_TEXT = 'owned work-period marker rejection';
           END IF;
         END`
	);
	return name;
}

async function dropSaveMarkerFailure(
	db: Connection,
	name: string
): Promise<void> {
	if (TRIGGER_NAME_PATTERN.test(name)) {
		await db.query(`DROP TRIGGER IF EXISTS \`${name}\``);
	}
}

async function saveMarkerCount(
	db: Connection,
	userId: number
): Promise<number> {
	const [rows] = await db.execute<RowDataPacket[]>(
		`SELECT COUNT(*) AS count FROM user_activity_logs
		 WHERE user_id = ? AND resource_type = 'project_activity_save'`,
		[userId]
	);
	return Number(rows[0]?.count ?? 0);
}

function transactionBlocks(status: unknown): string[] {
	return String(status ?? '')
		.split('---TRANSACTION ')
		.slice(1);
}

function blockThreadId(block: string): number | null {
	const id = Number(/MariaDB thread id (\d+),/.exec(block)?.[1]);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function workerLockWaitThreads(
	status: unknown,
	table: 'employees' | 'users',
	workerId: number
): number[] {
	const workerPredicate = new RegExp(
		`\\bWHERE\\s+\`?id\`?\\s*=\\s*${workerId}(?:\\D|$)`,
		'i'
	);
	const tablePattern = new RegExp(`\\bFROM\\s+\`?${table}\`?\\b`, 'i');
	const threads: number[] = [];
	for (const block of transactionBlocks(status)) {
		const threadId = blockThreadId(block);
		if (threadId === null) continue;
		if (!/(^|\n)LOCK WAIT\b/.test(block)) continue;
		if (!tablePattern.test(block)) continue;
		if (!workerPredicate.test(block)) continue;
		if (!/\bFOR\s+UPDATE\b/i.test(block)) continue;
		threads.push(threadId);
	}
	return threads;
}

async function holderTransaction(
	observer: Connection,
	holderThreadId: number
): Promise<RowDataPacket | null> {
	const [rows] = await observer.query<RowDataPacket[]>(
		`SELECT trx_id
		   FROM information_schema.INNODB_TRX
		  WHERE trx_mysql_thread_id = ?
		  LIMIT 1`,
		[holderThreadId]
	);
	const row = rows[0];
	return row && Number(row.trx_id) > 0 ? row : null;
}

async function waitForWorkerLockWaits(
	observer: Connection,
	holderThreadId: number,
	table: 'employees' | 'users',
	workerId: number,
	expectedWaiters: number,
	label: string
): Promise<void> {
	const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
	const workerLabel = table === 'employees' ? 'Employee' : 'User Account';
	for (;;) {
		const [rows] = await observer.query<RowDataPacket[]>(
			'SHOW ENGINE INNODB STATUS'
		);
		const status = rows[0]?.Status;
		const waiters = workerLockWaitThreads(status, table, workerId);
		if (waiters.length >= expectedWaiters) {
			// The fixture locker executed this exact worker FOR UPDATE and keeps
			// its transaction open. A live holder transaction plus waiters whose
			// statements name the same fixture worker proves the row ownership
			// without relying on optional RECORD LOCKS monitor detail.
			const holder = await holderTransaction(observer, holderThreadId);
			if (holder) {
				console.log(
					`[work-period-contention] ${label}: holder ${holderThreadId} transaction ${String(holder.trx_id)}; ${workerLabel} ${workerId} FOR UPDATE waiters ${waiters.join(', ')}`
				);
				return;
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`[work-period-contention] ${label}: did not observe ${expectedWaiters} ${workerLabel} ${workerId} lock wait(s) held by transaction ${holderThreadId}`
			);
		}
		const tick = Promise.withResolvers<void>();
		setTimeout(tick.resolve, LOCK_WAIT_POLL_MS);
		await tick.promise;
	}
}

async function readWorkPeriodOwnership(
	db: Connection,
	id: string
): Promise<{ employeeId: number | null; externalUserId: number | null }> {
	const [rows] = await db.execute<RowDataPacket[]>(
		`SELECT employee_id, external_user_id FROM work_periods WHERE id = ?`,
		[id]
	);
	const row = rows[0];
	return {
		employeeId: row?.employee_id == null ? null : Number(row.employee_id),
		externalUserId:
			row?.external_user_id == null ? null : Number(row.external_user_id),
	};
}

function scheduleRows(value: unknown): Record<string, unknown>[] {
	if (Array.isArray(value)) {
		return value.filter(
			(row): row is Record<string, unknown> =>
				Boolean(row) && typeof row === 'object'
		);
	}
	if (value && typeof value === 'object' && 'rows' in value) {
		const rows = value.rows;
		if (Array.isArray(rows)) return scheduleRows(rows);
	}
	return [];
}

test('concurrent cross-project overlap leaves exactly one persisted Work Period', async ({
	db,
	runtime,
	namespace,
	playwright,
}) => {
	const fixture = await seedEmployeeWorkPeriodFixture(db, namespace);
	const client = await playwright.request.newContext({
		baseURL: runtime.baseUrl,
	});
	let locker: Connection | null = null;
	let observer: Connection | null = null;
	const pending: Promise<APIResponse>[] = [];
	try {
		await signIn(client, fixture.login);
		locker = await connectFixtureReader(runtime);
		observer = await connectFixtureReader(runtime);
		await locker.beginTransaction();
		await locker.execute('SELECT id FROM employees WHERE id = ? FOR UPDATE', [
			fixture.employee.id,
		]);
		const [holderRows] = await locker.query<RowDataPacket[]>(
			'SELECT CONNECTION_ID() AS id'
		);
		const holderThreadId = Number(holderRows[0]?.id);
		expect(holderThreadId).toBeGreaterThan(0);

		const firstPayload = selfPayload(fixture, fixture.primary, {
			start: fixture.self.start,
			end: fixture.self.end,
			quantity: 2,
			dateCompleted: fixture.self.dateCompleted,
			remarks: `${fixture.namespace} first overlapping save`,
		});
		const secondPayload = selfPayload(fixture, fixture.secondary, {
			start: fixture.self.start,
			end: fixture.self.end,
			quantity: 3,
			dateCompleted: fixture.self.dateCompleted,
			remarks: `${fixture.namespace} second overlapping save`,
		});
		pending.push(client.post('/api/work-periods', { data: firstPayload }));
		await waitForWorkerLockWaits(
			observer,
			holderThreadId,
			'employees',
			fixture.employee.id,
			1,
			'first cross-project save'
		);
		pending.push(client.post('/api/work-periods', { data: secondPayload }));
		await waitForWorkerLockWaits(
			observer,
			holderThreadId,
			'employees',
			fixture.employee.id,
			2,
			'second cross-project save'
		);

		await locker.commit();
		locker.destroy();
		locker = null;
		const responses = await Promise.all(pending);
		const outcomes = await Promise.all(
			responses.map(async (response) => ({
				status: response.status(),
				body: await response.json(),
			}))
		);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			200, 409,
		]);
		const winner = outcomes.find(
			(outcome) => outcome.status === 200 && outcome.body.success === true
		);
		const loser = outcomes.find((outcome) => outcome.status === 409);
		if (!winner || !loser) {
			throw new Error(
				'[work-period-contention] expected one successful and one overlapping save'
			);
		}
		const winnerIndex = outcomes.indexOf(winner);
		expect(winner.body.affected_rows).toBe(1);
		expect(loser.body.code).toBe('WORK_PERIOD_OVERLAP');
		expect(String(loser.body.error)).toMatch(/overlap/i);

		const persisted = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
		});
		expect(persisted).toHaveLength(1);
		const expectedPayload = winnerIndex === 0 ? firstPayload : secondPayload;
		const expectedActivity =
			winnerIndex === 0 ? fixture.primary : fixture.secondary;
		expect(persisted[0]).toMatchObject({
			id: winner.body.data.id,
			assignmentId: expectedActivity.assignmentId,
			employeeId: fixture.employee.id,
			startMs: Date.parse(`${expectedPayload.start}:00+05:30`),
			endMs: Date.parse(`${expectedPayload.end}:00+05:30`),
			quantity: expectedPayload.quantity,
			dateCompleted: expectedPayload.dateCompleted,
			remarks: expectedPayload.remarks,
		});
		expect(
			await readWorkPeriodOwnership(db, String(winner.body.data.id))
		).toEqual({
			employeeId: fixture.employee.id,
			externalUserId: null,
		});
	} finally {
		locker?.destroy();
		observer?.destroy();
		await Promise.allSettled(pending);
		await client.dispose();
		await fixture.dispose();
	}
});

test('manager correction is scoped, stale Project save preserves self-service work, and catalog and marker contracts hold', async ({
	db,
	runtime,
	namespace,
	playwright,
}) => {
	const fixture = await seedEmployeeWorkPeriodFixture(db, namespace);
	const managerClient = await playwright.request.newContext({
		baseURL: runtime.baseUrl,
	});
	const employeeClient = await playwright.request.newContext({
		baseURL: runtime.baseUrl,
	});
	let triggerName: string | null = null;
	let catalogActivityId: string | null = null;
	let createdAssignmentId: string | null = null;
	try {
		await signIn(managerClient, fixture.manager);
		await signIn(employeeClient, fixture.login);

		const snapshotResponse = await managerClient.get(
			`/api/projects/${fixture.primary.project.id}`
		);
		expect(snapshotResponse.status()).toBe(200);
		const snapshot = await snapshotResponse.json();
		expect(snapshot.success).toBe(true);
		const staleSchedule: unknown = snapshot.data.project_schedule_list;
		const staleRows = scheduleRows(staleSchedule);

		const selfId = await expectMutation(
			await employeeClient.post('/api/work-periods', {
				data: selfPayload(fixture, fixture.primary, {
					start: fixture.self.start,
					end: fixture.self.end,
					quantity: 2.5,
					dateCompleted: fixture.self.dateCompleted,
					remarks: `${fixture.namespace} survives stale Project save`,
				}),
			})
		);
		const projectionBeforeStaleSave = await readWorkPeriodProjection(
			db,
			fixture.primary.assignmentId
		);

		const changedSchedule = {
			locked: false,
			rows: [
				...staleRows,
				{
					id: `${fixture.namespace}-newer-schedule-row`,
					sr_no: String(staleRows.length + 1),
					activity_description: 'Schedule changed after the stale read',
					legend: 'accent_activities',
					status_completed: 'Ongoing',
					remarks: 'Owned concurrent Project edit',
				},
			],
		};
		const changedResponse = await managerClient.put(
			`/api/projects/${fixture.primary.project.id}`,
			{
				data: {
					section: 'project_schedule',
					values: { project_schedule_list: changedSchedule },
				},
			}
		);
		expect(changedResponse.status()).toBe(200);
		expect((await changedResponse.json()).success).toBe(true);
		const staleResponse = await managerClient.put(
			`/api/projects/${fixture.primary.project.id}`,
			{
				data: {
					section: 'project_schedule',
					values: { project_schedule_list: staleSchedule },
				},
			}
		);
		expect(staleResponse.status()).toBe(200);
		expect((await staleResponse.json()).success).toBe(true);

		const preserved = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
		});
		expect(preserved).toHaveLength(1);
		expect(preserved[0]).toMatchObject({
			id: selfId,
			assignmentId: fixture.primary.assignmentId,
			quantity: 2.5,
			dateCompleted: fixture.self.dateCompleted,
			remarks: `${fixture.namespace} survives stale Project save`,
		});
		expect(
			await readWorkPeriodProjection(db, fixture.primary.assignmentId)
		).toEqual(projectionBeforeStaleSave);

		const olderId = await expectMutation(
			await managerClient.post('/api/work-periods', {
				data: {
					manager: true,
					projectId: fixture.primary.project.id,
					assignmentId: fixture.primary.assignmentId,
					...AUTHORED_OVERNIGHT_PERIOD,
				},
			})
		);
		const correctedFields = {
			start: AUTHORED_OVERNIGHT_PERIOD.start,
			end: '2024-07-01T02:00',
			quantity: 4,
			dateCompleted: '2024-07-01',
			remarks: `${fixture.namespace} manager correction`,
		};
		expectMutation(
			await managerClient.put('/api/work-periods', {
				data: {
					id: olderId,
					projectId: fixture.primary.project.id,
					manager: true,
					...correctedFields,
				},
			})
		);

		const denied = await employeeClient.put('/api/work-periods', {
			data: {
				id: olderId,
				projectId: fixture.primary.project.id,
				manager: true,
				...correctedFields,
				end: '2024-07-01T03:00',
				quantity: 9,
				remarks: `${fixture.namespace} denied correction`,
			},
		});
		expect(denied.status()).toBe(403);
		const deniedBody = await denied.json();
		expect(deniedBody.success).toBe(false);
		expect(deniedBody.code).toBe('PROJECT_ACCESS_DENIED');
		const afterDenied = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
		});
		expect(afterDenied).toHaveLength(2);
		expect(afterDenied.find((period) => period.id === olderId)).toMatchObject({
			assignmentId: fixture.primary.assignmentId,
			startMs: Date.parse(`${correctedFields.start}:00+05:30`),
			endMs: Date.parse(`${correctedFields.end}:00+05:30`),
			quantity: 4,
			dateCompleted: '2024-07-01',
			remarks: correctedFields.remarks,
		});

		catalogActivityId = randomUUID();
		const catalogRemarks = `${fixture.namespace} separate catalog identity`;
		const catalogPeriod = {
			start: '2024-07-04T09:00',
			end: '2024-07-04T10:00',
			quantity: 1,
			dateCompleted: '2024-07-04',
			remarks: catalogRemarks,
		};
		await db.execute(
			`INSERT INTO activities_master (id, function_id, activity_name, default_manhours)
			 VALUES (?, ?, ?, 0)`,
			[
				catalogActivityId,
				fixture.discipline.id,
				`${fixture.namespace} catalog identity`,
			]
		);
		await expectMutation(
			await employeeClient.post('/api/work-periods', {
				data: selfPayload(
					fixture,
					{ ...fixture.primary, id: catalogActivityId },
					catalogPeriod
				),
			})
		);
		const catalogSaved = (
			await readWorkPeriods(db, { employeeId: fixture.employee.id })
		).find((period) => period.remarks === catalogRemarks);
		expect(catalogSaved).toBeDefined();
		createdAssignmentId = catalogSaved?.assignmentId ?? null;
		expect(createdAssignmentId).not.toBeNull();
		const identity = await readWorkPeriodAssignmentIdentity(
			db,
			createdAssignmentId as string
		);
		expect(identity.projectActivityId).not.toBe(catalogActivityId);
		expect(identity).toMatchObject({
			disciplineId: fixture.discipline.id,
			catalogActivityId,
			catalogSubActivityId: null,
		});

		const periodsBeforeMarker = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
		});
		const projectionBeforeMarker = await readWorkPeriodProjection(
			db,
			fixture.primary.assignmentId
		);
		const markersBefore = await saveMarkerCount(db, fixture.login.userId);
		triggerName = await installSaveMarkerFailure(db, fixture);
		const markerResponse = await employeeClient.post('/api/work-periods', {
			data: selfPayload(fixture, fixture.primary, {
				start: '2024-07-05T09:00',
				end: '2024-07-05T10:00',
				quantity: 2.5,
				dateCompleted: '2024-07-05',
				remarks: `${fixture.namespace} marker failure must roll back`,
			}),
		});
		expect(markerResponse.status()).toBe(500);
		expect(await markerResponse.json()).toMatchObject({
			success: false,
			error: 'Failed to save Work Period',
		});
		expect(
			await readWorkPeriods(db, { employeeId: fixture.employee.id })
		).toEqual(periodsBeforeMarker);
		expect(
			await readWorkPeriodProjection(db, fixture.primary.assignmentId)
		).toEqual(projectionBeforeMarker);
		expect(await saveMarkerCount(db, fixture.login.userId)).toBe(markersBefore);
	} finally {
		if (triggerName) await dropSaveMarkerFailure(db, triggerName);
		if (catalogActivityId && !createdAssignmentId) {
			const [rows] = await db.execute<RowDataPacket[]>(
				'SELECT id FROM user_activity_assignments WHERE catalog_activity_id = ?',
				[catalogActivityId]
			);
			createdAssignmentId = rows[0]?.id ? String(rows[0].id) : null;
		}
		if (createdAssignmentId) {
			await db.execute('DELETE FROM work_periods WHERE assignment_id = ?', [
				createdAssignmentId,
			]);
			await db.execute('DELETE FROM user_activity_assignments WHERE id = ?', [
				createdAssignmentId,
			]);
		}
		if (catalogActivityId) {
			await db.execute('DELETE FROM activities_master WHERE id = ?', [
				catalogActivityId,
			]);
		}
		await managerClient.dispose();
		await employeeClient.dispose();
		await fixture.dispose();
	}
});

test('external Work Periods serialize on the vendor-linked User Account, reject overlap, and accept touching endpoints', async ({
	db,
	runtime,
	namespace,
	playwright,
}) => {
	const fixture = await seedExternalWorkPeriodContentionFixture(db, namespace);
	const client = await playwright.request.newContext({
		baseURL: runtime.baseUrl,
	});
	let locker: Connection | null = null;
	let observer: Connection | null = null;
	const pending: Promise<APIResponse>[] = [];
	try {
		await signIn(client, fixture.login);
		locker = await connectFixtureReader(runtime);
		observer = await connectFixtureReader(runtime);
		await locker.beginTransaction();
		await locker.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [
			fixture.external.userId,
		]);
		const [holderRows] = await locker.query<RowDataPacket[]>(
			'SELECT CONNECTION_ID() AS id'
		);
		const holderThreadId = Number(holderRows[0]?.id);
		expect(holderThreadId).toBeGreaterThan(0);

		const racePeriod = {
			start: '2024-07-10T09:00',
			end: '2024-07-10T10:00',
			dateCompleted: '2024-07-10',
		};
		// Caller-supplied worker ids must never redirect self-service ownership.
		const firstPayload = {
			...selfPayload(fixture, fixture.primary, {
				...racePeriod,
				quantity: 2,
				remarks: `${namespace} external first overlapping save`,
			}),
			employeeId: fixture.internalEmployee.id,
			externalUserId: fixture.internalEmployee.id,
		};
		const secondPayload = selfPayload(fixture, fixture.secondary, {
			...racePeriod,
			quantity: 3,
			remarks: `${namespace} external second overlapping save`,
		});
		pending.push(client.post('/api/work-periods', { data: firstPayload }));
		await waitForWorkerLockWaits(
			observer,
			holderThreadId,
			'users',
			fixture.external.userId,
			1,
			'first external cross-project save'
		);
		pending.push(client.post('/api/work-periods', { data: secondPayload }));
		await waitForWorkerLockWaits(
			observer,
			holderThreadId,
			'users',
			fixture.external.userId,
			2,
			'second external cross-project save'
		);

		await locker.commit();
		locker.destroy();
		locker = null;
		const responses = await Promise.all(pending);
		const outcomes = await Promise.all(
			responses.map(async (response) => ({
				status: response.status(),
				body: await response.json(),
			}))
		);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			200, 409,
		]);
		const winnerIndex = outcomes.findIndex(
			(outcome) => outcome.status === 200 && outcome.body.success === true
		);
		const winner = outcomes[winnerIndex];
		const loser = outcomes.find((outcome) => outcome.status === 409);
		if (!winner || !loser) {
			throw new Error(
				'[work-period-contention] expected one successful and one overlapping external save'
			);
		}
		expect(winner.body.affected_rows).toBe(1);
		expect(loser.body.code).toBe('WORK_PERIOD_OVERLAP');
		expect(String(loser.body.error)).toMatch(/overlap/i);

		const expectedPayload = winnerIndex === 0 ? firstPayload : secondPayload;
		const expectedActivity =
			winnerIndex === 0 ? fixture.primary : fixture.secondary;
		const persisted = await readExternalWorkPeriods(db, {
			externalUserId: fixture.external.userId,
		});
		expect(persisted).toHaveLength(1);
		expect(persisted[0]).toMatchObject({
			id: winner.body.data.id,
			assignmentId: expectedActivity.assignmentId,
			employeeId: null,
			externalUserId: fixture.external.userId,
			startMs: Date.parse(`${expectedPayload.start}:00+05:30`),
			endMs: Date.parse(`${expectedPayload.end}:00+05:30`),
			quantity: expectedPayload.quantity,
			dateCompleted: expectedPayload.dateCompleted,
			remarks: expectedPayload.remarks,
		});
		const [userRows] = await db.execute<RowDataPacket[]>(
			'SELECT employee_id, vendor_id FROM users WHERE id = ?',
			[fixture.external.userId]
		);
		expect(userRows[0]?.employee_id ?? null).toBeNull();
		expect(Number(userRows[0]?.vendor_id)).toBe(fixture.vendor.id);

		const firstTouchId = await expectMutation(
			await client.post('/api/work-periods', {
				data: selfPayload(fixture, fixture.primary, {
					start: '2024-07-11T09:00',
					end: '2024-07-11T10:00',
					quantity: 1.5,
					dateCompleted: '2024-07-11',
					remarks: `${namespace} touching first external save`,
				}),
			})
		);
		const secondTouchId = await expectMutation(
			await client.post('/api/work-periods', {
				data: selfPayload(fixture, fixture.secondary, {
					start: '2024-07-11T10:00',
					end: '2024-07-11T11:00',
					quantity: 2,
					dateCompleted: '2024-07-11',
					remarks: `${namespace} touching second external save`,
				}),
			})
		);
		const overlap = await client.post('/api/work-periods', {
			data: selfPayload(fixture, fixture.primary, {
				start: '2024-07-11T09:30',
				end: '2024-07-11T10:30',
				quantity: 1,
				dateCompleted: '2024-07-11',
				remarks: `${namespace} endpoint overlap external save`,
			}),
		});
		expect(overlap.status()).toBe(409);
		expect((await overlap.json()).code).toBe('WORK_PERIOD_OVERLAP');

		const all = await readExternalWorkPeriods(db, {
			externalUserId: fixture.external.userId,
		});
		expect(all).toHaveLength(3);
		expect(all.map((period) => period.id).sort()).toEqual(
			[String(winner.body.data.id), firstTouchId, secondTouchId].sort()
		);
		expect(
			all.every(
				(period) =>
					period.employeeId === null &&
					period.externalUserId === fixture.external.userId
			)
		).toBe(true);
	} finally {
		locker?.destroy();
		observer?.destroy();
		await Promise.allSettled(pending);
		await client.dispose();
		await fixture.dispose();
	}
});

test('work period ownership is exclusive between Employee and External Team Member', async ({
	db,
	namespace,
}) => {
	const fixture = await seedExternalWorkPeriodContentionFixture(db, namespace);
	const insertedIds: string[] = [];
	const startMs = Date.parse('2024-07-06T09:00:00+05:30');
	const endMs = Date.parse('2024-07-06T10:00:00+05:30');
	const insertPeriod = (
		id: string,
		employeeId: number | null,
		externalUserId: number | null
	) =>
		db.execute(
			`INSERT INTO work_periods (
				id, assignment_id, employee_id, external_user_id,
				start_ms, end_ms, date_completed, quantity, remarks
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				id,
				fixture.primary.assignmentId,
				employeeId,
				externalUserId,
				startMs,
				endMs,
				'2024-07-06',
				'1.00',
				`${namespace} ownership check`,
			]
		);
	try {
		const employeeOnlyId = randomUUID();
		await insertPeriod(employeeOnlyId, fixture.internalEmployee.id, null);
		insertedIds.push(employeeOnlyId);
		const externalOnlyId = randomUUID();
		await insertPeriod(externalOnlyId, null, fixture.external.userId);
		insertedIds.push(externalOnlyId);

		expect(await readWorkPeriodOwnership(db, employeeOnlyId)).toEqual({
			employeeId: fixture.internalEmployee.id,
			externalUserId: null,
		});
		expect(await readWorkPeriodOwnership(db, externalOnlyId)).toEqual({
			employeeId: null,
			externalUserId: fixture.external.userId,
		});
		await expect(insertPeriod(randomUUID(), null, null)).rejects.toThrow();
		await expect(
			insertPeriod(
				randomUUID(),
				fixture.internalEmployee.id,
				fixture.external.userId
			)
		).rejects.toThrow();
	} finally {
		for (const id of insertedIds) {
			await db.execute('DELETE FROM work_periods WHERE id = ?', [id]);
		}
		await fixture.dispose();
	}
});
