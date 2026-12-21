import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createWorkPeriod,
	deleteLegacyDailyEntry,
	deleteWorkPeriodCommand,
	listManagerAssignments,
	parseWorkPeriodInput,
	resolveWorkPeriodWorker,
	updateLegacyDailyEntry,
	updateWorkPeriodCommand,
	WorkPeriodCommandError,
} from '@/server/work-periods/commands';
import { legacyEntriesRevision } from '@/server/work-periods/deleted-entries';
import type { WorkPeriodRecord } from '@/server/work-periods/store';

const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	beginTransaction: vi.fn(),
	commit: vi.fn(),
	rollback: vi.fn(),
	lockWorkPeriodOwner: vi.fn(),
	assertNoWorkPeriodOverlap: vi.fn(),
	insertWorkPeriod: vi.fn(),
	updateWorkPeriod: vi.fn(),
	deleteWorkPeriod: vi.fn(),
	getWorkPeriod: vi.fn(),
}));

vi.mock('@/server/work-periods/store', () => ({
	lockWorkPeriodOwner: mocks.lockWorkPeriodOwner,
	assertNoWorkPeriodOverlap: mocks.assertNoWorkPeriodOverlap,
	insertWorkPeriod: mocks.insertWorkPeriod,
	updateWorkPeriod: mocks.updateWorkPeriod,
	deleteWorkPeriod: mocks.deleteWorkPeriod,
	getWorkPeriod: mocks.getWorkPeriod,
}));

const db = {
	query: (query: unknown, values?: unknown) =>
		typeof query === 'string'
			? Promise.resolve()
			: mocks.execute(query, values),
	beginTransaction: mocks.beginTransaction,
	commit: mocks.commit,
	rollback: mocks.rollback,
} as unknown as PoolConnection;

const actor = { id: 1, email: 'manager@example.com' };
const project = { project_id: 7 };
const input = {
	startMs: Date.parse('2026-10-01T09:00:00+05:30'),
	endMs: Date.parse('2026-10-01T11:00:00+05:30'),
	quantity: '2',
	dateCompleted: '2026-10-01',
	remarks: 'Correction',
};

function assignment(employeeId = 9) {
	return {
		id: 'assignment-1',
		user_id: 42,
		employee_id: employeeId,
		project_id: 7,
		activity_id: 'activity-1',
		activity_name: 'Structural design',
		discipline_id: 'discipline-1',
		discipline_name: 'Structures',
		catalog_activity_id: 'activity-1',
		catalog_sub_activity_id: null,
		sub_activity_name: null,
		default_manhours: '8',
		linked_user_email: 'asha@example.com',
		linked_user_name: 'Asha Rao',
		first_name: 'Asha',
		last_name: 'Rao',
		daily_entries: '[]',
		work_period_entries: null,
	};
}

function period(): WorkPeriodRecord {
	return {
		id: 'period-1',
		assignmentId: 'assignment-1',
		employeeId: 9,
		externalUserId: null,
		startMs: input.startMs,
		endMs: input.endMs,
		quantity: input.quantity,
		dateCompleted: input.dateCompleted,
		remarks: input.remarks,
	};
}

const lockedProject = {
	project_team: JSON.stringify([{ user_id: 42 }]),
	project_activities_list: '[]',
};

function queueSelfCreateReads() {
	const selected = assignment();
	mocks.execute
		.mockResolvedValueOnce([[{ id: 42 }]])
		.mockResolvedValueOnce([[lockedProject]])
		.mockResolvedValueOnce([
			[
				{
					discipline_id: 'discipline-1',
					discipline_name: 'Structures',
					activity_id: 'activity-1',
					activity_name: 'Structural design',
					default_manhours: '8',
				},
			],
		])
		.mockResolvedValueOnce([[]])
		.mockResolvedValueOnce([[selected]])
		.mockResolvedValueOnce([[selected]])
		.mockResolvedValueOnce([{ affectedRows: 1 }])
		.mockResolvedValueOnce([{ affectedRows: 1 }]);
}

function queueCreateReads(
	linkedEmployeeId = 9,
	assignmentEmployeeId: number | null = null
) {
	const selected = { ...assignment(), employee_id: assignmentEmployeeId };
	mocks.execute
		.mockResolvedValueOnce([[{ ...selected, linked_employee_id: 9 }]])
		.mockResolvedValueOnce([
			[
				{
					project_team: JSON.stringify([{ user_id: 42 }]),
					project_activities_list: '[]',
				},
			],
		])
		.mockResolvedValueOnce([
			[{ ...selected, linked_employee_id: linkedEmployeeId }],
		]);
	if (assignmentEmployeeId === null) {
		mocks.execute.mockResolvedValueOnce([{ affectedRows: 1 }]);
	}
	mocks.execute
		.mockResolvedValueOnce([[assignment(linkedEmployeeId)]])
		.mockResolvedValueOnce([{ affectedRows: 1 }]);
}

const combinedLegacyActivityId = 'project-activity-uuid-1';
const combinedLegacyAssignmentId = 'legacy-assignment-1';

function combinedLegacySelfAssignment(activityId = combinedLegacyActivityId) {
	return {
		...assignment(),
		id: combinedLegacyAssignmentId,
		activity_id: activityId,
		activity_name: 'Piping Isometric - Isometric Extractions',
		discipline_id: null,
		discipline_name: 'PIPING ENGINEERING',
		catalog_activity_id: null,
		catalog_sub_activity_id: null,
		sub_activity_name: 'Isometric Extractions',
	};
}

const combinedLegacyProject = {
	project_team: JSON.stringify([{ user_id: 42 }]),
	project_activities_list: JSON.stringify([
		{
			id: combinedLegacyActivityId,
			discipline_id: null,
			catalog_activity_id: null,
			catalog_sub_activity_id: null,
			activity_name: 'Piping Isometric',
			function_name: 'PIPING ENGINEERING',
			discipline: 'PIPING ENGINEERING',
			sub_activity_name: 'Isometric Extractions',
			default_manhours: '8',
			assigned_users: [],
		},
	]),
};

function queueCombinedLegacySelfCreateReads(
	legacyActivityId = combinedLegacyActivityId
) {
	const legacy = combinedLegacySelfAssignment(legacyActivityId);
	const loaded =
		legacyActivityId === combinedLegacyActivityId
			? {
					...legacy,
					discipline_id: 'discipline-piping',
					catalog_activity_id: 'activity-piping',
					catalog_sub_activity_id: 'sub-isometric',
				}
			: {
					...assignment(),
					id: 'new-assignment-1',
					activity_id: combinedLegacyActivityId,
					activity_name: 'Piping Isometric',
					discipline_id: 'discipline-piping',
					discipline_name: 'PIPING ENGINEERING',
					catalog_activity_id: 'activity-piping',
					catalog_sub_activity_id: 'sub-isometric',
					sub_activity_name: 'Isometric Extractions',
				};
	mocks.execute
		.mockResolvedValueOnce([[{ id: 42 }]])
		.mockResolvedValueOnce([[combinedLegacyProject]])
		.mockResolvedValueOnce([
			[
				{
					discipline_id: 'discipline-piping',
					discipline_name: 'PIPING ENGINEERING',
					activity_id: 'activity-piping',
					activity_name: 'Piping Isometric',
					default_manhours: '8',
				},
			],
		])
		.mockResolvedValueOnce([
			[{ id: 'sub-isometric', name: 'Isometric Extractions' }],
		])
		.mockResolvedValueOnce([[legacy]])
		.mockResolvedValueOnce([{ affectedRows: 1 }])
		.mockResolvedValueOnce([[loaded]])
		.mockResolvedValueOnce([[loaded]])
		.mockResolvedValueOnce([{ affectedRows: 1 }])
		.mockResolvedValueOnce([{ affectedRows: 1 }]);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.execute.mockReset();
	mocks.beginTransaction.mockResolvedValue(undefined);
	mocks.commit.mockResolvedValue(undefined);
	mocks.rollback.mockResolvedValue(undefined);
	mocks.lockWorkPeriodOwner.mockResolvedValue(true);
	mocks.assertNoWorkPeriodOverlap.mockResolvedValue(true);
	mocks.getWorkPeriod.mockResolvedValue(period());
	mocks.insertWorkPeriod.mockImplementation(async (_db, data) => ({
		...period(),
		id: data.id,
	}));
	mocks.updateWorkPeriod.mockImplementation(async (_db, data) => ({
		...period(),
		...data,
	}));
	mocks.deleteWorkPeriod.mockResolvedValue(true);
});

describe('Work Period self-service date policy', () => {
	const selfOptions = {
		db,
		actor: { id: 42, email: 'asha@example.com' },
		project,
		projectId: 7,
		manager: false,
		employeeId: 9,
	};
	const historicalInput = {
		...input,
		startMs: Date.parse('2026-09-26T09:00:00+05:30'),
		endMs: Date.parse('2026-09-26T11:00:00+05:30'),
		dateCompleted: '2026-09-26',
	};

	it('lets an employee log work on an earlier IST work date', async () => {
		queueSelfCreateReads();

		await expect(
			createWorkPeriod({
				...selfOptions,
				input: historicalInput,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
			})
		).resolves.toEqual({ id: expect.any(String) });

		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				employeeId: 9,
				startMs: historicalInput.startMs,
				endMs: historicalInput.endMs,
				dateCompleted: '2026-09-26',
			})
		);
	});

	it('lets an employee correct a past-dated period to a new date', async () => {
		const stored = {
			...period(),
			startMs: historicalInput.startMs,
			endMs: historicalInput.endMs,
			dateCompleted: historicalInput.dateCompleted,
		};
		mocks.getWorkPeriod.mockResolvedValue(stored);
		const corrected = {
			...input,
			startMs: Date.parse('2026-09-27T09:00:00+05:30'),
			endMs: Date.parse('2026-09-27T11:30:00+05:30'),
			quantity: '3',
			dateCompleted: '2026-09-27',
		};
		mocks.execute
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			updateWorkPeriodCommand({
				...selfOptions,
				id: 'period-1',
				input: corrected,
			})
		).resolves.toEqual({ id: 'period-1' });

		expect(mocks.updateWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: 'period-1',
				employeeId: 9,
				startMs: corrected.startMs,
				endMs: corrected.endMs,
				quantity: '3',
				dateCompleted: '2026-09-27',
			})
		);
	});

	it('does not let an employee change another employee’s period', async () => {
		mocks.getWorkPeriod.mockResolvedValue({ ...period(), employeeId: 10 });
		mocks.execute.mockResolvedValueOnce([[assignment(10)]]);

		await expect(
			updateWorkPeriodCommand({ ...selfOptions, id: 'period-1', input })
		).rejects.toMatchObject({ code: 'WORK_PERIOD_NOT_FOUND' });
		expect(mocks.beginTransaction).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriod).not.toHaveBeenCalled();
	});

	it('lets the owner delete yesterday’s period and retains it before removal', async () => {
		mocks.execute
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			deleteWorkPeriodCommand({ ...selfOptions, id: 'period-1' })
		).resolves.toEqual({ id: 'period-1' });
		const archiveWrite = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('INSERT INTO deleted_project_activity_entries')
		);
		expect(archiveWrite?.[1]).toContain(
			JSON.stringify({
				activityName: 'Structural design',
				subActivityName: null,
				entry: period(),
			})
		);
		expect(mocks.deleteWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			'period-1'
		);
	});
});

describe('parseWorkPeriodInput', () => {
	const body = {
		start: '2026-09-26T09:00',
		end: '2026-09-26T11:00',
		quantity: 2,
		dateCompleted: '2026-09-26',
		remarks: ' Missed activity ',
	};

	it('accepts historical work on its actual IST work date', () => {
		expect(
			parseWorkPeriodInput(body, Date.parse('2026-10-02T12:00:00+05:30'))
		).toEqual({
			startMs: Date.parse('2026-09-26T09:00:00+05:30'),
			endMs: Date.parse('2026-09-26T11:00:00+05:30'),
			quantity: '2',
			dateCompleted: '2026-09-26',
			remarks: 'Missed activity',
		});
	});

	it('accepts an end at the current instant and rejects a later end', () => {
		const nowMs = Date.parse('2026-10-01T18:30:00Z'); // 2026-10-02 00:00 IST
		const boundary = {
			start: '2026-10-01T23:00',
			end: '2026-10-02T00:00',
			quantity: 1,
			dateCompleted: '2026-10-02',
			remarks: 'Boundary',
		};

		expect(parseWorkPeriodInput(boundary, nowMs)).toMatchObject({
			startMs: Date.parse('2026-10-01T23:00:00+05:30'),
			endMs: nowMs,
			dateCompleted: '2026-10-02',
		});
		expect(() =>
			parseWorkPeriodInput({ ...boundary, end: '2026-10-02T00:01' }, nowMs)
		).toThrow(/later than now/);
	});

	it('rejects a Date Completed after the current IST date', () => {
		const nowMs = Date.parse('2026-10-01T18:30:00Z'); // 2026-10-02 00:00 IST

		expect(() =>
			parseWorkPeriodInput({ ...body, dateCompleted: '2026-10-03' }, nowMs)
		).toThrow('Date Completed cannot be in the future.');
		expect(
			parseWorkPeriodInput(
				{
					start: '2026-10-01T23:00',
					end: '2026-10-02T00:00',
					quantity: 1,
					dateCompleted: '2026-10-02',
					remarks: 'Boundary',
				},
				nowMs
			).dateCompleted
		).toBe('2026-10-02');
	});

	it('rejects an end that is not after the start', () => {
		const nowMs = Date.parse('2026-10-02T12:00:00+05:30');

		for (const end of ['2026-09-26T09:00', '2026-09-26T08:59']) {
			expect(() => parseWorkPeriodInput({ ...body, end }, nowMs)).toThrow(
				'End must be after Start.'
			);
		}
	});
});

describe('Legacy daily entry delete', () => {
	it('deletes an owned legacy entry without an Employee link and archives it', async () => {
		const entries = [
			{ date: '2026-09-26', hours: 2, qty_done: 0, remarks: '' },
		];
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([
				[
					{
						activity_name: 'Structural design',
						sub_activity_name: null,
						employee_id: null,
						daily_entries: JSON.stringify(entries),
					},
				],
			])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			deleteLegacyDailyEntry({
				db,
				actor: { id: 42, email: 'asha@example.com' },
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
			})
		).resolves.toEqual({ id: expect.any(String) });

		const archiveWrite = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('INSERT INTO deleted_project_activity_entries')
		);
		expect(archiveWrite?.[1]?.[1]).toBe('legacy_daily_entry');
		expect(archiveWrite?.[1]?.[5]).toBeNull();
		const entryUpdate = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('UPDATE user_activity_assignments')
		);
		expect(entryUpdate?.[1]).toContain('[]');
	});

	it('rejects a stale revision without archiving or removing the entry', async () => {
		const entries = [
			{ date: '2026-09-26', hours: 2, qty_done: 0, remarks: '' },
		];
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([
				[
					{
						activity_name: 'Structural design',
						sub_activity_name: null,
						employee_id: 9,
						daily_entries: JSON.stringify(entries),
					},
				],
			]);

		await expect(
			deleteLegacyDailyEntry({
				db,
				actor: { id: 42, email: 'asha@example.com' },
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision([{ ...entries[0], hours: 3 }]),
			})
		).rejects.toMatchObject({ code: 'WORK_PERIOD_WRITE_FAILED' });

		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('INSERT INTO deleted_project_activity_entries')
			)
		).toBe(false);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('UPDATE user_activity_assignments')
			)
		).toBe(false);
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});
});

describe('Legacy daily entry update', () => {
	const entries = [
		{
			date: '2026-09-20',
			hours: 2,
			qty_done: 1,
			remarks: 'old',
			source: 'legacy',
		},
		{ date: '2026-09-21', hours: 3, qty_done: 0, remarks: 'keep' },
	];
	const legacyActor = { id: 42, email: 'asha@example.com' };

	function legacyAssignmentRow(dailyEntries: unknown) {
		return {
			employee_id: null,
			daily_entries: JSON.stringify(dailyEntries),
		};
	}

	function assignmentUpdate() {
		return mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('UPDATE user_activity_assignments')
		);
	}

	it('edits only the selected entry and aggregates the duration delta', async () => {
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[legacyAssignmentRow(entries)]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			updateLegacyDailyEntry({
				db,
				actor: legacyActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
				date: '2020-01-01',
				hours: 4,
				qtyDone: 2,
				remarks: 'new',
			})
		).resolves.toEqual({ id: 'assignment-1' });

		const update = assignmentUpdate();
		expect(update?.[0]?.sql).toContain('GREATEST(0');
		expect(JSON.parse(update?.[1]?.[0] as string)).toEqual([
			{
				date: '2020-01-01',
				hours: 4,
				qty_done: 2,
				remarks: 'new',
				source: 'legacy',
			},
			{ date: '2026-09-21', hours: 3, qty_done: 0, remarks: 'keep' },
		]);
		expect(update?.[1]?.[1]).toBe(2);
		expect(update?.[1]?.[2]).toBe(1);
		const evidence = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('INSERT INTO user_activity_logs')
		);
		expect(evidence?.[1]?.[1]).toBe('update');
	});

	it('subtracts a reduced duration and quantity from the aggregates', async () => {
		const reduced = [{ date: '2026-09-20', hours: 5, qty_done: 3 }];
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[legacyAssignmentRow(reduced)]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await updateLegacyDailyEntry({
			db,
			actor: legacyActor,
			project,
			assignmentId: 'assignment-1',
			entryIndex: 0,
			revision: legacyEntriesRevision(reduced),
			date: '2020-01-01',
			hours: 1,
			qtyDone: 0,
		});

		const update = assignmentUpdate();
		expect(update?.[1]?.[1]).toBe(-4);
		expect(update?.[1]?.[2]).toBe(-3);
		expect(JSON.parse(update?.[1]?.[0] as string)).toEqual([
			{ date: '2020-01-01', hours: 1, qty_done: 0, remarks: '' },
		]);
	});

	it('rejects a stale revision without writing', async () => {
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[legacyAssignmentRow(entries)]]);

		await expect(
			updateLegacyDailyEntry({
				db,
				actor: legacyActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision([{ ...entries[0], hours: 9 }]),
				date: '2020-01-01',
				hours: 4,
				qtyDone: 2,
			})
		).rejects.toMatchObject({
			code: 'WORK_PERIOD_WRITE_FAILED',
			message:
				'The Daily Activity Entry changed. Refresh the list and try again.',
		});

		expect(assignmentUpdate()).toBeUndefined();
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('INSERT INTO user_activity_logs')
			)
		).toBe(false);
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});

	it.each([
		['a future date', '2999-01-01', 1, 0, 'Date cannot be in the future.'],
		[
			'an invalid date',
			'2026-02-31',
			1,
			0,
			'Date must be a valid IST date in YYYY-MM-DD format.',
		],
		[
			'a negative duration',
			'2020-01-01',
			-1,
			0,
			'Hours must be a non-negative number.',
		],
		[
			'a negative quantity',
			'2020-01-01',
			1,
			-1,
			'Quantity must be a non-negative number.',
		],
		[
			'a non-finite duration',
			'2020-01-01',
			Number.NaN,
			0,
			'Hours must be a non-negative number.',
		],
		[
			'a non-finite quantity',
			'2020-01-01',
			1,
			Number.POSITIVE_INFINITY,
			'Quantity must be a non-negative number.',
		],
	] as const)(
		'rejects %s without writing',
		async (_case, date, hours, qtyDone, message) => {
			mocks.execute
				.mockResolvedValueOnce([[lockedProject]])
				.mockResolvedValueOnce([[legacyAssignmentRow(entries)]]);

			await expect(
				updateLegacyDailyEntry({
					db,
					actor: legacyActor,
					project,
					assignmentId: 'assignment-1',
					entryIndex: 0,
					revision: legacyEntriesRevision(entries),
					date,
					hours,
					qtyDone,
				})
			).rejects.toMatchObject({ code: 'INVALID_WORK_PERIOD', message });

			expect(assignmentUpdate()).toBeUndefined();
			expect(mocks.rollback).toHaveBeenCalledOnce();
		}
	);

	it('refuses an assignment owned by another user without writing', async () => {
		mocks.execute
			.mockResolvedValueOnce([[lockedProject]])
			.mockResolvedValueOnce([[]]);

		await expect(
			updateLegacyDailyEntry({
				db,
				actor: legacyActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
				date: '2020-01-01',
				hours: 4,
				qtyDone: 2,
			})
		).rejects.toMatchObject({ code: 'ASSIGNMENT_NOT_AVAILABLE' });

		expect(assignmentUpdate()).toBeUndefined();
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});

	it('refuses an actor outside the current Project Team without writing', async () => {
		mocks.execute.mockResolvedValueOnce([
			[
				{
					...lockedProject,
					project_team: JSON.stringify([{ user_id: 99 }]),
				},
			],
		]);

		await expect(
			updateLegacyDailyEntry({
				db,
				actor: legacyActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
				date: '2020-01-01',
				hours: 4,
				qtyDone: 2,
			})
		).rejects.toMatchObject({ code: 'PROJECT_ACCESS_DENIED' });

		expect(mocks.execute).toHaveBeenCalledTimes(1);
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});
});

describe('Work Period manager attribution', () => {
	it('backfills older work for the linked Employee when the assignment has no Employee ID', async () => {
		queueCreateReads();

		await expect(
			createWorkPeriod({
				db,
				actor,
				project,
				projectId: 7,
				input,
				manager: true,
				assignmentId: 'assignment-1',
			})
		).resolves.toEqual({ id: expect.any(String) });

		expect(mocks.lockWorkPeriodOwner).toHaveBeenCalledWith(expect.anything(), {
			kind: 'employee',
			employeeId: 9,
		});
		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				assignmentId: 'assignment-1',
				employeeId: 9,
			})
		);
	});

	it('rejects a stale manager create when the User Account link changed', async () => {
		queueCreateReads(10);

		await expect(
			createWorkPeriod({
				db,
				actor,
				project,
				projectId: 7,
				input,
				manager: true,
				assignmentId: 'assignment-1',
			})
		).rejects.toMatchObject({
			name: 'WorkPeriodCommandError',
			status: 409,
			code: 'WORK_PERIOD_WRITE_FAILED',
		});

		expect(mocks.insertWorkPeriod).not.toHaveBeenCalled();
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});

	it('keeps corrections and deletions on the recorded period Employee', async () => {
		mocks.execute
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([
				[
					{
						project_team: JSON.stringify([{ user_id: 42 }]),
						project_activities_list: '[]',
					},
				],
			])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([
				[
					{
						project_team: JSON.stringify([{ user_id: 42 }]),
						project_activities_list: '[]',
					},
				],
			])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[assignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		const options = {
			db,
			actor,
			project,
			projectId: 7,
			id: 'period-1',
			manager: true,
		};
		await updateWorkPeriodCommand({ ...options, input });
		await deleteWorkPeriodCommand(options);

		expect(mocks.lockWorkPeriodOwner).toHaveBeenNthCalledWith(
			1,
			expect.anything(),
			{ kind: 'employee', employeeId: 9 }
		);
		expect(mocks.lockWorkPeriodOwner).toHaveBeenNthCalledWith(
			2,
			expect.anything(),
			{ kind: 'employee', employeeId: 9 }
		);
		expect(mocks.updateWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ employeeId: 9, assignmentId: 'assignment-1' })
		);
	});

	it('does not move a historical period to a mismatched assignment Employee', async () => {
		mocks.execute.mockResolvedValueOnce([[assignment(10)]]);

		await expect(
			updateWorkPeriodCommand({
				db,
				actor,
				project,
				projectId: 7,
				id: 'period-1',
				manager: true,
				input,
			})
		).rejects.toEqual(expect.any(WorkPeriodCommandError));

		expect(mocks.beginTransaction).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriod).not.toHaveBeenCalled();
	});
});

describe('Work Period self-service legacy assignment reuse', () => {
	const selfOptions = {
		db,
		actor: { id: 42, email: 'asha@example.com' },
		project,
		projectId: 7,
		manager: false,
		employeeId: 9,
		input,
		disciplineId: 'discipline-piping',
		activityId: 'activity-piping',
		subActivityId: 'sub-isometric',
	};

	it('reuses and backfills a combined legacy assignment for the matching project activity', async () => {
		queueCombinedLegacySelfCreateReads();

		await expect(createWorkPeriod(selfOptions)).resolves.toEqual({
			id: expect.any(String),
		});

		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				assignmentId: combinedLegacyAssignmentId,
				employeeId: 9,
			})
		);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('INSERT INTO user_activity_assignments')
			)
		).toBe(false);
		const backfill = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('UPDATE user_activity_assignments')
		);
		expect(backfill?.[1]).toEqual(
			expect.arrayContaining([
				'discipline-piping',
				'activity-piping',
				'sub-isometric',
				combinedLegacyAssignmentId,
			])
		);
		const projectUpdate = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('UPDATE projects')
		);
		const activities = JSON.parse(String(projectUpdate?.[1]?.[0])) as Array<
			Record<string, unknown>
		>;
		expect(activities).toEqual([
			expect.objectContaining({
				id: combinedLegacyActivityId,
				activity_name: 'Piping Isometric',
				sub_activity_name: 'Isometric Extractions',
				catalog_activity_id: 'activity-piping',
				catalog_sub_activity_id: 'sub-isometric',
			}),
		]);
	});

	it('reuses a pre-patch assignment whose activity_id is the Activity Master id', async () => {
		const legacyId = 'legacy-master-assignment-1';
		const legacy = {
			...assignment(),
			id: legacyId,
			activity_id: 'activity-piping',
			activity_name: 'Piping Isometric',
			discipline_id: null,
			discipline_name: 'PIPING ENGINEERING',
			catalog_activity_id: null,
			catalog_sub_activity_id: null,
			sub_activity_name: 'Isometric Extractions',
		};
		const loaded = {
			...legacy,
			discipline_id: 'discipline-piping',
			catalog_activity_id: 'activity-piping',
			catalog_sub_activity_id: 'sub-isometric',
		};
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[combinedLegacyProject]])
			.mockResolvedValueOnce([
				[
					{
						discipline_id: 'discipline-piping',
						discipline_name: 'PIPING ENGINEERING',
						activity_id: 'activity-piping',
						activity_name: 'Piping Isometric',
						default_manhours: '8',
					},
				],
			])
			.mockResolvedValueOnce([
				[{ id: 'sub-isometric', name: 'Isometric Extractions' }],
			])
			.mockResolvedValueOnce([[legacy]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[loaded]])
			.mockResolvedValueOnce([[loaded]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(createWorkPeriod(selfOptions)).resolves.toEqual({
			id: expect.any(String),
		});

		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ assignmentId: legacyId, employeeId: 9 })
		);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('INSERT INTO user_activity_assignments')
			)
		).toBe(false);
		const backfill = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('UPDATE user_activity_assignments')
		);
		expect(backfill?.[1]).toEqual(
			expect.arrayContaining([
				'discipline-piping',
				'activity-piping',
				'sub-isometric',
				legacyId,
			])
		);
	});

	it('does not bind a combined legacy assignment with a different project activity id', async () => {
		queueCombinedLegacySelfCreateReads('other-project-activity-uuid');

		await expect(createWorkPeriod(selfOptions)).resolves.toEqual({
			id: expect.any(String),
		});

		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ assignmentId: 'new-assignment-1' })
		);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('INSERT INTO user_activity_assignments')
			)
		).toBe(true);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				query.sql.includes('UPDATE user_activity_assignments')
			)
		).toBe(false);
	});
});

describe('External Team Member Work Period commands', () => {
	const externalActor = { id: 42, email: 'vendor@example.com' };
	const externalProject = {
		project_team: JSON.stringify([
			{
				user_id: 42,
				member_kind: 'external',
				vendor_id: 5,
				vendor_name: 'Acme External',
				role: 'Team Member',
			},
		]),
		project_activities_list: '[]',
	};
	const externalSelfOptions = {
		db,
		actor: externalActor,
		project,
		projectId: 7,
		manager: false,
		externalUserId: 42,
	};

	function externalAssignment(overrides: Record<string, unknown> = {}) {
		return {
			...assignment(),
			employee_id: null,
			linked_employee_id: null,
			linked_user_employee_id: null,
			linked_user_vendor_id: 5,
			linked_vendor_id: 5,
			linked_vendor_name: 'Acme External',
			linked_user_active: 1,
			linked_user_status: 'active',
			...overrides,
		};
	}

	function externalPeriod(overrides: Record<string, unknown> = {}) {
		return {
			...period(),
			employeeId: null,
			externalUserId: 42,
			...overrides,
		};
	}

	it('resolves an active vendor-linked User Account as the worker identity', async () => {
		mocks.execute.mockResolvedValueOnce([
			[
				{
					id: 42,
					full_name: 'External Person',
					username: 'external',
					email: 'vendor@example.com',
					employee_id: null,
					vendor_id: 5,
					linked_employee_id: null,
					linked_vendor_id: 5,
					vendor_name: 'Acme External',
					is_active: 1,
					status: 'active',
				},
			],
		]);

		await expect(resolveWorkPeriodWorker(db, 42)).resolves.toEqual({
			kind: 'external',
			externalUserId: 42,
			vendorId: 5,
			vendorName: 'Acme External',
			name: 'External Person',
			active: true,
		});
	});

	it('resolves an inactive vendor-linked account only when history asks for it', async () => {
		const row = {
			id: 42,
			full_name: 'External Person',
			username: 'external',
			email: 'vendor@example.com',
			employee_id: null,
			vendor_id: 5,
			linked_employee_id: null,
			linked_vendor_id: 5,
			vendor_name: 'Acme External',
			is_active: 0,
			status: 'active',
			isDelete: 0,
		};
		mocks.execute.mockResolvedValueOnce([[row]]).mockResolvedValueOnce([[row]]);

		await expect(resolveWorkPeriodWorker(db, 42)).resolves.toBeNull();
		await expect(
			resolveWorkPeriodWorker(db, 42, { includeInactive: true })
		).resolves.toMatchObject({
			kind: 'external',
			externalUserId: 42,
			active: false,
		});
	});

	it('labels external manager assignments with their vendor and no Employee id', async () => {
		mocks.execute.mockResolvedValueOnce([
			[
				{
					id: 'assignment-internal',
					activity_name: 'Design',
					sub_activity_name: null,
					user_id: 1,
					linked_user_email: 'internal@example.com',
					first_name: 'Internal',
					last_name: 'Person',
					full_name: 'Internal Person',
					username: 'internal',
					employee_id: 9,
					linked_user_employee_id: 9,
					linked_user_vendor_id: null,
					linked_user_active: 1,
					linked_user_status: 'active',
					linked_employee_id: 9,
					linked_vendor_id: null,
					linked_vendor_name: null,
					can_create: 1,
				},
				{
					id: 'assignment-external',
					activity_name: 'Design',
					sub_activity_name: null,
					user_id: 42,
					linked_user_email: 'vendor@example.com',
					first_name: null,
					last_name: null,
					full_name: 'External Person',
					username: 'external',
					employee_id: null,
					linked_user_employee_id: null,
					linked_user_vendor_id: 5,
					linked_user_active: 1,
					linked_user_status: 'active',
					linked_employee_id: null,
					linked_vendor_id: 5,
					linked_vendor_name: 'Acme External',
					can_create: 1,
				},
				{
					id: 'assignment-disabled',
					activity_name: 'Review',
					sub_activity_name: null,
					user_id: 43,
					linked_user_email: 'disabled@example.com',
					first_name: null,
					last_name: null,
					full_name: 'Disabled External',
					username: 'disabled',
					employee_id: null,
					linked_user_employee_id: null,
					linked_user_vendor_id: 6,
					linked_user_active: 0,
					linked_user_status: 'active',
					linked_employee_id: null,
					linked_vendor_id: 6,
					linked_vendor_name: 'Other Vendor',
					can_create: 0,
				},
			],
		]);

		const result = await listManagerAssignments(
			db,
			7,
			JSON.stringify([{ user_id: 1 }, { user_id: 42 }, { user_id: 43 }])
		);

		expect(result.assignments).toEqual([
			expect.objectContaining({
				id: 'assignment-internal',
				memberKind: 'employee',
				employeeId: 9,
				externalUserId: null,
				vendorId: null,
				vendorName: null,
			}),
			expect.objectContaining({
				id: 'assignment-external',
				memberKind: 'external',
				employeeId: null,
				externalUserId: 42,
				vendorId: 5,
				vendorName: 'Acme External',
				employeeName: 'External Person',
			}),
		]);
		expect(result.correctionEmployeeIds.get('assignment-internal')).toBe(9);
		expect(result.correctionExternalUserIds.get('assignment-external')).toBe(
			42
		);
		expect(result.correctionExternalUserIds.has('assignment-disabled')).toBe(
			false
		);
	});

	it('reuses an existing vendor-linked assignment with no Employee link on self create', async () => {
		const existing = externalAssignment();
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([
				[
					{
						discipline_id: 'discipline-1',
						discipline_name: 'Structures',
						activity_id: 'activity-1',
						activity_name: 'Structural design',
						default_manhours: '8',
					},
				],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[existing]])
			.mockResolvedValueOnce([[existing]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			createWorkPeriod({
				...externalSelfOptions,
				input,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
			})
		).resolves.toEqual({ id: expect.any(String) });

		expect(mocks.lockWorkPeriodOwner).toHaveBeenCalledWith(expect.anything(), {
			kind: 'external',
			externalUserId: 42,
		});
		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				assignmentId: 'assignment-1',
				employeeId: null,
				externalUserId: 42,
			})
		);
		expect(mocks.assertNoWorkPeriodOverlap).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				externalUserId: 42,
				startMs: input.startMs,
				endMs: input.endMs,
			})
		);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				/UPDATE\s+user_activity_assignments\s+SET\s+employee_id/i.test(
					String(query.sql)
				)
			)
		).toBe(false);
	});

	it('creates a new external assignment with no Employee link when none exists', async () => {
		const inserted = externalAssignment({ id: 'new-external-assignment' });
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([
				[
					{
						discipline_id: 'discipline-1',
						discipline_name: 'Structures',
						activity_id: 'activity-1',
						activity_name: 'Structural design',
						default_manhours: '8',
					},
				],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[inserted]])
			.mockResolvedValueOnce([[inserted]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			createWorkPeriod({
				...externalSelfOptions,
				input,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
			})
		).resolves.toEqual({ id: expect.any(String) });

		const insert = mocks.execute.mock.calls.find(([query]) =>
			String(query.sql).includes('INSERT INTO user_activity_assignments')
		);
		expect(insert).toBeDefined();
		expect(insert?.[1]).toContain(null);
		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				employeeId: null,
				externalUserId: 42,
			})
		);
	});

	it('refuses a disabled or non-vendor external self create', async () => {
		mocks.execute.mockResolvedValueOnce([[]]);

		await expect(
			createWorkPeriod({
				...externalSelfOptions,
				input,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
			})
		).rejects.toMatchObject({
			status: 403,
			code: 'EXTERNAL_ACCOUNT_REQUIRED',
		});

		expect(mocks.insertWorkPeriod).not.toHaveBeenCalled();
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});

	it('rejects a caller-supplied external identity that is not the session actor', async () => {
		await expect(
			createWorkPeriod({
				...externalSelfOptions,
				externalUserId: 99,
				input,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
			})
		).rejects.toMatchObject({
			status: 403,
			code: 'EXTERNAL_ACCOUNT_REQUIRED',
		});

		expect(mocks.insertWorkPeriod).not.toHaveBeenCalled();
		expect(mocks.beginTransaction).not.toHaveBeenCalled();
	});

	it('corrects an external period while keeping the recorded External Team Member', async () => {
		mocks.getWorkPeriod.mockResolvedValue(externalPeriod());
		mocks.execute
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			updateWorkPeriodCommand({
				...externalSelfOptions,
				id: 'period-1',
				input,
			})
		).resolves.toEqual({ id: 'period-1' });

		expect(mocks.lockWorkPeriodOwner).toHaveBeenCalledWith(expect.anything(), {
			kind: 'external',
			externalUserId: 42,
		});
		expect(mocks.updateWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: 'period-1',
				assignmentId: 'assignment-1',
				employeeId: null,
				externalUserId: 42,
			})
		);
	});

	it('does not let an external member change another worker’s period', async () => {
		mocks.getWorkPeriod.mockResolvedValue(
			externalPeriod({ externalUserId: 99 })
		);
		mocks.execute.mockResolvedValueOnce([
			[externalAssignment({ user_id: 99 })],
		]);

		await expect(
			updateWorkPeriodCommand({
				...externalSelfOptions,
				id: 'period-1',
				input,
			})
		).rejects.toMatchObject({ code: 'WORK_PERIOD_NOT_FOUND' });

		expect(mocks.beginTransaction).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriod).not.toHaveBeenCalled();
	});

	it('deletes an external period and archives it with no Employee link', async () => {
		mocks.getWorkPeriod.mockResolvedValue(externalPeriod());
		mocks.execute
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			deleteWorkPeriodCommand({ ...externalSelfOptions, id: 'period-1' })
		).resolves.toEqual({ id: 'period-1' });

		const archive = mocks.execute.mock.calls.find(([query]) =>
			String(query.sql).includes('INSERT INTO deleted_project_activity_entries')
		);
		expect(archive?.[1]?.[5]).toBeNull();
		expect(mocks.deleteWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			'period-1'
		);
	});

	function managerExternalAssignment(overrides: Record<string, unknown> = {}) {
		return {
			id: 'assignment-1',
			user_id: 42,
			employee_id: null,
			linked_user_email: 'vendor@example.com',
			linked_user_name: 'External Person',
			linked_user_employee_id: null,
			linked_user_vendor_id: 5,
			linked_user_active: 1,
			linked_user_status: 'active',
			linked_employee_id: null,
			linked_employee_status: null,
			linked_vendor_id: 5,
			linked_vendor_name: 'Acme External',
			first_name: null,
			last_name: null,
			...overrides,
		};
	}

	it('records manager work for an active External Team Member assignment', async () => {
		const row = managerExternalAssignment();
		mocks.execute
			.mockResolvedValueOnce([[row]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[row]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		await expect(
			createWorkPeriod({
				db,
				actor,
				project,
				projectId: 7,
				input,
				manager: true,
				assignmentId: 'assignment-1',
			})
		).resolves.toEqual({ id: expect.any(String) });

		expect(mocks.lockWorkPeriodOwner).toHaveBeenCalledWith(expect.anything(), {
			kind: 'external',
			externalUserId: 42,
		});
		expect(mocks.insertWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				assignmentId: 'assignment-1',
				employeeId: null,
				externalUserId: 42,
			})
		);
		expect(
			mocks.execute.mock.calls.some(([query]) =>
				/UPDATE\s+user_activity_assignments\s+SET\s+employee_id/i.test(
					String(query.sql)
				)
			)
		).toBe(false);
	});

	it('refuses manager creation when the external account is inactive or not vendor-linked', async () => {
		mocks.execute.mockResolvedValueOnce([[]]);

		await expect(
			createWorkPeriod({
				db,
				actor,
				project,
				projectId: 7,
				input,
				manager: true,
				assignmentId: 'assignment-1',
			})
		).rejects.toMatchObject({
			status: 404,
			code: 'ASSIGNMENT_NOT_AVAILABLE',
		});

		expect(mocks.beginTransaction).not.toHaveBeenCalled();
		expect(mocks.insertWorkPeriod).not.toHaveBeenCalled();
	});

	it('refuses a stale manager create when the assignment worker changed', async () => {
		const before = managerExternalAssignment({ user_id: 42 });
		const after = managerExternalAssignment({
			id: 'assignment-1',
			user_id: 43,
			linked_user_email: 'other@example.com',
		});
		const team = {
			project_team: JSON.stringify([{ user_id: 42 }, { user_id: 43 }]),
			project_activities_list: '[]',
		};
		mocks.execute
			.mockResolvedValueOnce([[before]])
			.mockResolvedValueOnce([[team]])
			.mockResolvedValueOnce([[after]]);

		await expect(
			createWorkPeriod({
				db,
				actor,
				project,
				projectId: 7,
				input,
				manager: true,
				assignmentId: 'assignment-1',
			})
		).rejects.toMatchObject({
			status: 409,
			code: 'WORK_PERIOD_WRITE_FAILED',
		});

		expect(mocks.insertWorkPeriod).not.toHaveBeenCalled();
		expect(mocks.rollback).toHaveBeenCalledOnce();
	});

	it('keeps manager corrections and deletions on the recorded External Team Member', async () => {
		mocks.getWorkPeriod.mockResolvedValue(externalPeriod());
		mocks.execute
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		const options = {
			db,
			actor,
			project,
			projectId: 7,
			id: 'period-1',
			manager: true,
		};
		await updateWorkPeriodCommand({ ...options, input });
		await deleteWorkPeriodCommand(options);

		expect(mocks.updateWorkPeriod).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				employeeId: null,
				externalUserId: 42,
				assignmentId: 'assignment-1',
			})
		);
		expect(mocks.lockWorkPeriodOwner).toHaveBeenNthCalledWith(
			1,
			expect.anything(),
			{ kind: 'external', externalUserId: 42 }
		);
		expect(mocks.lockWorkPeriodOwner).toHaveBeenNthCalledWith(
			2,
			expect.anything(),
			{ kind: 'external', externalUserId: 42 }
		);
	});

	it('does not move a recorded external period to another assignment worker', async () => {
		mocks.getWorkPeriod.mockResolvedValue(externalPeriod());
		mocks.execute.mockResolvedValueOnce([
			[externalAssignment({ user_id: 43 })],
		]);

		await expect(
			updateWorkPeriodCommand({
				db,
				actor,
				project,
				projectId: 7,
				id: 'period-1',
				manager: true,
				input,
			})
		).rejects.toMatchObject({ code: 'WORK_PERIOD_NOT_FOUND' });

		expect(mocks.beginTransaction).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriod).not.toHaveBeenCalled();
	});

	it('edits and deletes an active External Team Member legacy entry without an Employee link', async () => {
		const entries = [{ date: '2026-09-26', hours: 2, qty_done: 0 }];
		const activeRow = {
			activity_name: 'Design',
			sub_activity_name: null,
			employee_id: null,
			linked_user_employee_id: null,
			linked_user_vendor_id: 5,
			linked_user_active: 1,
			linked_user_status: 'active',
			linked_vendor_id: 5,
			daily_entries: JSON.stringify(entries),
		};

		mocks.execute
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[activeRow]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);
		await expect(
			updateLegacyDailyEntry({
				db,
				actor: externalActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
				date: '2026-09-27',
				hours: 3,
				qtyDone: 1,
			})
		).resolves.toEqual({ id: 'assignment-1' });

		mocks.execute
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([[activeRow]])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[externalAssignment()]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);
		await expect(
			deleteLegacyDailyEntry({
				db,
				actor: externalActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
			})
		).resolves.toEqual({ id: expect.any(String) });

		const archive = mocks.execute.mock.calls.find(([query]) =>
			query.sql.includes('INSERT INTO deleted_project_activity_entries')
		);
		expect(archive?.[1]?.[5]).toBeNull();
	});

	it('refuses legacy entry writes for a disabled external account', async () => {
		const entries = [{ date: '2026-09-26', hours: 2, qty_done: 0 }];
		mocks.execute
			.mockResolvedValueOnce([[externalProject]])
			.mockResolvedValueOnce([
				[
					{
						employee_id: null,
						linked_user_vendor_id: 5,
						linked_vendor_id: null,
						linked_user_active: 0,
						linked_user_status: 'active',
						daily_entries: JSON.stringify(entries),
					},
				],
			]);

		await expect(
			updateLegacyDailyEntry({
				db,
				actor: externalActor,
				project,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: legacyEntriesRevision(entries),
				date: '2026-09-26',
				hours: 3,
				qtyDone: 0,
			})
		).rejects.toMatchObject({ code: 'EXTERNAL_ACCOUNT_REQUIRED' });

		expect(
			mocks.execute.mock.calls.some(([query]) =>
				String(query.sql).includes('UPDATE user_activity_assignments')
			)
		).toBe(false);
	});
});
