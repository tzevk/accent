import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET, POST, PUT } from '@/app/api/work-periods/route';
import { WorkPeriodCommandError } from '@/server/work-periods/commands';
import type * as CommandsModule from '@/server/work-periods/commands';

const mocks = vi.hoisted(() => ({
	dbConnect: vi.fn(),
	getCurrentUser: vi.fn(),
	requireProjectAccess: vi.fn(),
	loadLeadPolicy: vi.fn(),
	readWorkPeriods: vi.fn(),
	readDashboardHistory: vi.fn(),
	lockWorkPeriodEmployee: vi.fn(),
	assertNoWorkPeriodOverlap: vi.fn(),
	insertWorkPeriod: vi.fn(),
	updateWorkPeriod: vi.fn(),
	deleteWorkPeriod: vi.fn(),
	getLinkedEmployee: vi.fn(),
	resolveWorkPeriodWorker: vi.fn(),
	listCurrentProjectIds: vi.fn(),
	listManagerAssignments: vi.fn(),
	createWorkPeriod: vi.fn(),
	updateWorkPeriodCommand: vi.fn(),
	deleteWorkPeriodCommand: vi.fn(),
	deleteLegacyDailyEntry: vi.fn(),
	updateLegacyDailyEntry: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.dbConnect }));
vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.getCurrentUser,
}));
vi.mock('@/lib/project-rights', () => ({
	requireProjectAccess: mocks.requireProjectAccess,
	loadLeadPolicy: mocks.loadLeadPolicy,
	PROJECT_ACCESS_DENIED: 'You do not have permission to access this project',
}));
vi.mock('@/server/work-periods/store', () => ({
	readWorkPeriods: mocks.readWorkPeriods,
	lockWorkPeriodEmployee: mocks.lockWorkPeriodEmployee,
	assertNoWorkPeriodOverlap: mocks.assertNoWorkPeriodOverlap,
	insertWorkPeriod: mocks.insertWorkPeriod,
	updateWorkPeriod: mocks.updateWorkPeriod,
	deleteWorkPeriod: mocks.deleteWorkPeriod,
}));
vi.mock('@/server/work-periods/history', () => ({
	readDashboardHistory: mocks.readDashboardHistory,
}));
vi.mock('@/server/work-periods/commands', async (importOriginal) => {
	const actual = await importOriginal<typeof CommandsModule>();
	return {
		...actual,
		getLinkedEmployee: mocks.getLinkedEmployee,
		resolveWorkPeriodWorker: mocks.resolveWorkPeriodWorker,
		listCurrentProjectIds: mocks.listCurrentProjectIds,
		listManagerAssignments: mocks.listManagerAssignments,
		createWorkPeriod: mocks.createWorkPeriod,
		updateWorkPeriodCommand: mocks.updateWorkPeriodCommand,
		deleteWorkPeriodCommand: mocks.deleteWorkPeriodCommand,
		deleteLegacyDailyEntry: mocks.deleteLegacyDailyEntry,
		updateLegacyDailyEntry: mocks.updateLegacyDailyEntry,
	};
});

const db = { release: vi.fn() };
const actor = { id: 42, email: 'employee@example.com' };
const project = {
	project_id: 7,
	project_team: JSON.stringify([{ user_id: 42 }]),
};

function access(edit = false) {
	return {
		user: actor,
		project,
		rights: { sections: { project_activity: { edit } } },
		db,
		ownsDb: false,
	};
}

function request(
	method: string,
	body?: unknown,
	url = 'http://localhost/api/work-periods'
) {
	return new Request(url, {
		method,
		headers:
			body === undefined ? undefined : { 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

function period(overrides: Record<string, unknown> = {}) {
	return {
		id: 'period-1',
		assignmentId: 'assignment-1',
		employeeId: 9,
		externalUserId: null,
		memberKind: 'employee',
		vendorName: null,
		startMs: Date.parse('2026-11-26T10:00:00+05:30'),
		endMs: Date.parse('2026-11-26T11:30:00+05:30'),
		quantity: '2',
		dateCompleted: '2026-11-26',
		remarks: null,
		projectId: 7,
		activityId: 'activity-1',
		userId: 42,
		projectCode: 'PRJ-007',
		projectName: 'Project Seven',
		discipline: 'Engineering',
		activityName: 'Design',
		subActivityName: null,
		employeeName: 'Employee Forty Two',
		defaultManhours: 12.5,
		status: 'In Progress',
		...overrides,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-26T12:00:00.000Z'));
	vi.clearAllMocks();
	mocks.dbConnect.mockResolvedValue(db);
	mocks.getCurrentUser.mockResolvedValue(actor);
	mocks.requireProjectAccess.mockResolvedValue(access());
	mocks.readWorkPeriods.mockResolvedValue([]);
	mocks.getLinkedEmployee.mockResolvedValue({
		employeeId: 9,
		employeeName: 'Employee Forty Two',
	});
	mocks.resolveWorkPeriodWorker.mockImplementation(async (db, userId) => {
		const employee = await mocks.getLinkedEmployee(db, userId);
		return employee
			? {
					kind: 'employee',
					employeeId: employee.employeeId,
					name: employee.employeeName,
					active: true,
				}
			: null;
	});
	mocks.listCurrentProjectIds.mockResolvedValue(new Set([7]));
	mocks.listManagerAssignments.mockResolvedValue({
		assignments: [],
		correctionEmployeeIds: new Map(),
	});
	mocks.createWorkPeriod.mockResolvedValue({ id: 'period-1' });
	mocks.updateWorkPeriodCommand.mockResolvedValue({ id: 'period-1' });
	mocks.deleteWorkPeriodCommand.mockResolvedValue({ id: 'period-1' });
	mocks.deleteLegacyDailyEntry.mockResolvedValue({ id: 'legacy-deleted-1' });
	mocks.updateLegacyDailyEntry.mockResolvedValue({ id: 'assignment-1' });
});

afterEach(() => {
	vi.useRealTimers();
});

describe('work periods route authentication and scope', () => {
	it.each(['GET', 'POST', 'PUT', 'DELETE'])(
		'denies unauthenticated %s before opening the database',
		async (method) => {
			mocks.getCurrentUser.mockResolvedValue(null);
			const response =
				method === 'GET'
					? await GET(request(method))
					: method === 'POST'
						? await POST(
								request(method, {
									projectId: 7,
									disciplineId: 'discipline-1',
									activityId: 'activity-1',
									subActivityId: null,
									start: '2026-11-26T10:00',
									end: '2026-11-26T11:00',
								})
							)
						: method === 'PUT'
							? await PUT(
									request(method, {
										id: 'period-1',
										projectId: 7,
										start: '2026-11-26T10:00',
										end: '2026-11-26T11:00',
									})
								)
							: await DELETE(request(method, { id: 'period-1', projectId: 7 }));

			expect(response.status).toBe(401);
			expect(mocks.dbConnect).not.toHaveBeenCalled();
		}
	);

	it('denies cross-account history to a non-admin', async () => {
		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?userId=99')
		);

		expect(response.status).toBe(403);
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
	});

	it.each([
		{ label: 'an admin', role: { code: 'admin' } },
		{ label: 'a super admin', is_super_admin: true },
	])(
		'lets $label read only the selected Employee’s Work Periods',
		async (admin) => {
			mocks.getCurrentUser.mockResolvedValue({ ...actor, ...admin });
			mocks.getLinkedEmployee.mockImplementationOnce(async (_db, userId) =>
				userId === 99
					? { employeeId: 18, employeeName: 'Selected Employee' }
					: null
			);
			mocks.readWorkPeriods.mockImplementationOnce(async (_db, scope) =>
				scope.employeeId === 18
					? [period({ id: 'selected-period', userId: 99, employeeId: 18 })]
					: []
			);

			const response = await GET(
				request('GET', undefined, 'http://localhost/api/work-periods?userId=99')
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				success: true,
				data: {
					canLog: false,
					readOnly: true,
					periods: [{ id: 'selected-period', employeeId: 18, editable: false }],
				},
			});
		}
	);

	it('returns a non-loggable empty week when the direct Employee link is missing', async () => {
		mocks.getLinkedEmployee.mockResolvedValue(null);

		const response = await GET(request('GET'));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				canLog: false,
				readOnly: false,
				today: '2026-11-26',
				weekStart: '2026-11-23',
				periods: [],
			},
		});
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
	});

	it('requires Project Activity edit authority for manager options and history', async () => {
		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?projectId=7&week=2026-11-23'
			)
		);

		expect(response.status).toBe(403);
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
		expect(mocks.listManagerAssignments).not.toHaveBeenCalled();
	});

	it('returns manager assignments only after the existing Project edit policy passes', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access(true));
		mocks.listManagerAssignments.mockResolvedValue({
			assignments: [
				{
					id: 'assignment-1',
					employeeName: 'Employee Forty Two',
					activityName: 'Design',
					subActivityName: '',
				},
			],
			correctionEmployeeIds: new Map([['assignment-1', 9]]),
		});

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?projectId=7&week=2026-11-23'
			)
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			success: true,
			data: {
				canLog: true,
				assignments: [
					{
						id: 'assignment-1',
						employeeName: 'Employee Forty Two',
						activityName: 'Design',
					},
				],
			},
		});
	});

	it('marks only periods whose recorded Employee matches the correction map', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access(true));
		mocks.listManagerAssignments.mockResolvedValue({
			assignments: [
				{
					id: 'assignment-new',
					employeeName: 'Linked Employee',
					activityName: 'Design',
					subActivityName: '',
				},
			],
			correctionEmployeeIds: new Map([
				['assignment-historic', 17],
				['assignment-mismatch', 9],
			]),
		});
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				id: 'historic',
				assignmentId: 'assignment-historic',
				employeeId: 17,
				startMs: Date.parse('2026-01-05T10:00:00+05:30'),
				endMs: Date.parse('2026-01-05T11:30:00+05:30'),
				dateCompleted: '2026-01-05',
			}),
			period({
				id: 'mismatch',
				assignmentId: 'assignment-mismatch',
				employeeId: 8,
			}),
			period({
				id: 'create-option-only',
				assignmentId: 'assignment-new',
				employeeId: 12,
			}),
		]);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?projectId=7&week=2026-11-23'
			)
		);

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toMatchObject({
			data: {
				assignments: [
					{
						id: 'assignment-new',
						employeeName: 'Linked Employee',
						activityName: 'Design',
					},
				],
				periods: [
					{ id: 'historic', editable: true },
					{ id: 'mismatch', editable: false },
					{ id: 'create-option-only', editable: false },
				],
			},
		});
		expect(
			body.data.periods.every(
				(row: Record<string, unknown>) => !('deletable' in row)
			)
		).toBe(true);
	});
});

describe('work periods route weekly contract', () => {
	it('keeps one identity across a week boundary and clips only its time', async () => {
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				startMs: Date.parse('2026-11-22T23:00:00+05:30'),
				endMs: Date.parse('2026-11-23T01:00:00+05:30'),
				dateCompleted: '2026-11-22',
			}),
		]);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?week=2026-11-23'
			)
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				periods: [
					{
						id: 'period-1',
						start: '2026-11-22T23:00',
						end: '2026-11-23T01:00',
						durationSeconds: 7200,
						weekSeconds: 3600,
						quantity: 2,
						weekQuantity: 0,
						remarks: '',
						editable: true,
					},
				],
			},
		});
	});

	it('attributes quantity once on Date Completed', async () => {
		mocks.readWorkPeriods.mockResolvedValue([period()]);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?week=2026-11-23'
			)
		);

		expect(await response.json()).toMatchObject({
			data: {
				periods: [
					{
						weekQuantity: 2,
						editable: true,
						defaultManhours: 12.5,
						status: 'In Progress',
					},
				],
			},
		});
	});

	it('marks yesterday and overnight work editable for the own current team', async () => {
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				id: 'yesterday',
				startMs: Date.parse('2026-11-25T10:00:00+05:30'),
				endMs: Date.parse('2026-11-25T11:00:00+05:30'),
				dateCompleted: '2026-11-25',
			}),
			period({
				id: 'overnight',
				startMs: Date.parse('2026-11-25T22:00:00+05:30'),
				endMs: Date.parse('2026-11-26T02:00:00+05:30'),
			}),
			period({
				id: 'older-quantity',
				dateCompleted: '2026-11-25',
			}),
		]);

		const response = await GET(request('GET'));

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				periods: [
					{ id: 'yesterday', editable: true, deletable: true },
					{ id: 'overnight', editable: true, deletable: true },
					{ id: 'older-quantity', editable: true, deletable: true },
				],
			},
		});
	});

	it('offers edit and delete only for own current-team rows, independent of the day', async () => {
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				id: 'own-historic',
				dateCompleted: '2026-11-20',
				startMs: Date.parse('2026-11-20T10:00:00+05:30'),
				endMs: Date.parse('2026-11-20T11:00:00+05:30'),
			}),
			period({ id: 'other-user', userId: 99 }),
			period({ id: 'own-other-project', projectId: 8 }),
		]);

		const response = await GET(request('GET'));

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				periods: [
					{ id: 'own-historic', editable: true, deletable: true },
					{ id: 'other-user', editable: false, deletable: false },
					{ id: 'own-other-project', editable: false, deletable: false },
				],
			},
		});
	});

	it('never marks an admin-visible row as deletable', async () => {
		mocks.getCurrentUser.mockResolvedValue({ ...actor, is_super_admin: 1 });
		mocks.readWorkPeriods.mockResolvedValue([
			period({ id: 'someone-else', userId: 99 }),
		]);

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?userId=99')
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				readOnly: true,
				periods: [{ id: 'someone-else', editable: false, deletable: false }],
			},
		});
	});

	it('shows a quantity-only week row without crediting extra time', async () => {
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				startMs: Date.parse('2026-11-20T10:00:00+05:30'),
				endMs: Date.parse('2026-11-20T11:00:00+05:30'),
				dateCompleted: '2026-11-26',
				quantity: '4',
			}),
		]);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?week=2026-11-23'
			)
		);

		expect(await response.json()).toMatchObject({
			data: {
				periods: [{ id: 'period-1', weekSeconds: 0, weekQuantity: 4 }],
			},
		});
	});

	it.each(['week=2026-11-23T00%3A00', 'userId=not-an-id'])(
		'rejects malformed query shapes before reading periods',
		async (query) => {
			const response = await GET(
				request('GET', undefined, `http://localhost/api/work-periods?${query}`)
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: 'INVALID_WORK_PERIOD',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
		}
	);

	it('rejects a week selector that is not a Monday', async () => {
		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?week=2026-11-24'
			)
		);

		expect(response.status).toBe(400);
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
	});
});

describe('work periods route dashboard range contract', () => {
	function rangeRequest(from: string, to: string, extra = '') {
		return request(
			'GET',
			undefined,
			`http://localhost/api/work-periods?userId=42&from=${from}&to=${to}${extra}`
		);
	}

	it('reads one dashboard range ending on the inclusive To date', async () => {
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				id: 'first-week',
				startMs: Date.parse('2026-11-10T10:00:00+05:30'),
				endMs: Date.parse('2026-11-10T11:00:00+05:30'),
				dateCompleted: '2026-11-10',
			}),
			period({
				id: 'inclusive-end',
				startMs: Date.parse('2026-11-30T10:00:00+05:30'),
				endMs: Date.parse('2026-11-30T11:00:00+05:30'),
				dateCompleted: '2026-11-30',
			}),
			period({
				id: 'quantity-only-end',
				startMs: Date.parse('2026-11-01T10:00:00+05:30'),
				endMs: Date.parse('2026-11-01T11:00:00+05:30'),
				quantity: '3',
				dateCompleted: '2026-11-30',
			}),
			period({ id: 'today', dateCompleted: '2026-11-26' }),
		]);

		const response = await GET(rangeRequest('2026-11-09', '2026-11-30'));

		expect(response.status).toBe(200);
		expect(mocks.readWorkPeriods).toHaveBeenCalledTimes(1);
		expect(mocks.readWorkPeriods).toHaveBeenCalledWith(expect.anything(), {
			employeeId: 9,
			weekStart: Date.parse('2026-11-09T00:00:00+05:30'),
			weekEnd: Date.parse('2026-12-01T00:00:00+05:30'),
		});

		const body = await response.json();
		expect(body).toMatchObject({
			success: true,
			data: {
				canLog: true,
				readOnly: false,
				today: '2026-11-26',
				periods: [
					{ id: 'first-week', editable: true },
					{
						id: 'inclusive-end',
						start: '2026-11-30T10:00',
						end: '2026-11-30T11:00',
						quantity: 2,
						dateCompleted: '2026-11-30',
						durationSeconds: 3600,
						editable: true,
					},
					{ id: 'quantity-only-end', quantity: 3, editable: true },
					{ id: 'today', editable: true },
				],
			},
		});
		expect(body.data).not.toHaveProperty('weekStart');
		for (const row of body.data.periods) {
			expect(row).not.toHaveProperty('weekSeconds');
			expect(row).not.toHaveProperty('weekQuantity');
		}
	});

	it('accepts the same From and To as one inclusive IST day', async () => {
		mocks.readWorkPeriods.mockResolvedValue([period()]);

		const response = await GET(rangeRequest('2026-11-26', '2026-11-26'));

		expect(response.status).toBe(200);
		expect(mocks.readWorkPeriods).toHaveBeenCalledWith(expect.anything(), {
			employeeId: 9,
			weekStart: Date.parse('2026-11-26T00:00:00+05:30'),
			weekEnd: Date.parse('2026-11-27T00:00:00+05:30'),
		});
		const body = await response.json();
		expect(body).toMatchObject({
			data: { periods: [{ id: 'period-1', editable: true }] },
		});
		expect(body.data).not.toHaveProperty('weekStart');
	});

	it.each([
		[
			'a date that does not exist',
			'userId=42&from=2026-11-31&to=2026-12-01',
			'from and to must be valid inclusive IST dates in YYYY-MM-DD format.',
		],
		[
			'a malformed date',
			'userId=42&from=09-11-2026&to=2026-11-30',
			'from and to must be valid inclusive IST dates in YYYY-MM-DD format.',
		],
		[
			'an empty range boundary',
			'userId=42&from=&to=2026-11-30',
			'from and to must be valid inclusive IST dates in YYYY-MM-DD format.',
		],
		[
			'a missing To',
			'userId=42&from=2026-11-09',
			'from and to must be provided together.',
		],
		[
			'a missing From',
			'userId=42&to=2026-11-30',
			'from and to must be provided together.',
		],
		[
			'reversed bounds',
			'userId=42&from=2026-11-30&to=2026-11-09',
			'from must be on or before to.',
		],
		[
			'a week selector',
			'userId=42&from=2026-11-09&to=2026-11-30&week=2026-11-23',
			'from and to cannot be combined with week.',
		],
		[
			'a project selector',
			'userId=42&from=2026-11-09&to=2026-11-30&projectId=7',
			'from and to are only available for the dashboard.',
		],
	])('rejects %s without opening the database', async (_case, query, error) => {
		const response = await GET(
			request('GET', undefined, `http://localhost/api/work-periods?${query}`)
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'INVALID_WORK_PERIOD',
			error,
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
	});
});

describe('work periods route activity history contract', () => {
	function emptyHistoryPage(overrides: Record<string, unknown> = {}) {
		return {
			rows: [],
			totalCount: 0,
			totalManhours: 0,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
			...overrides,
		};
	}

	function historyPeriodRow() {
		return {
			kind: 'period',
			key: 'period:period-1',
			period: {
				id: 'period-1',
				assignmentId: 'assignment-1',
				projectId: 7,
				activityId: 'activity-1',
				employeeId: 9,
				userId: 42,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:30',
				quantity: 2,
				dateCompleted: '2026-11-26',
				remarks: '',
				durationSeconds: 5400,
				editable: false,
				deletable: false,
				status: 'In Progress',
				projectCode: 'PRJ-007',
				projectName: 'Project Seven',
				discipline: 'Engineering',
				activityName: 'Design',
				subActivityName: 'Concept',
				employeeName: 'Employee Forty Two',
				defaultManhours: 12.5,
			},
			assignmentId: null,
			entryIndex: null,
			revision: null,
			deletable: false,
			entry: null,
			projectId: 7,
			projectCode: 'PRJ-007',
			projectName: 'Project Seven',
			discipline: 'Engineering',
			activityName: 'Design',
			subActivityName: 'Concept',
			defaultManhours: 12.5,
			start: '2026-11-26T10:00',
			end: '2026-11-26T11:30',
			manhours: 1.5,
			rangeManhours: 1.5,
			quantity: 2,
			rangeQuantity: 2,
			dateCompleted: '2026-11-26',
			addedOrder: 1,
			remarks: '',
			status: 'In Progress',
		};
	}

	function historyLegacyRow() {
		return {
			kind: 'legacy',
			key: 'legacy:assignment-1:0',
			period: null,
			assignmentId: 'assignment-1',
			entryIndex: 0,
			revision: null,
			deletable: false,
			entry: {
				date: '2026-11-20',
				start: '09:00',
				end: '10:00',
				qty_done: 1,
				status: 'Completed',
			},
			projectId: 7,
			projectCode: 'PRJ-007',
			projectName: 'Project Seven',
			discipline: 'Engineering',
			activityName: 'Design',
			subActivityName: '',
			defaultManhours: 12.5,
			start: '2026-11-20T09:00',
			end: '2026-11-20T10:00',
			manhours: 1,
			rangeManhours: 1,
			quantity: 1,
			rangeQuantity: 1,
			dateCompleted: '2026-11-20',
			addedOrder: 2,
			remarks: '',
			status: 'Completed',
		};
	}

	beforeEach(() => {
		mocks.readDashboardHistory.mockResolvedValue(emptyHistoryPage());
	});

	it('returns one bounded normalized history page with global totals for the signed-in user', async () => {
		const historyRow = {
			kind: 'period',
			key: 'period:period-1',
			period: {
				id: 'period-1',
				assignmentId: 'assignment-1',
				projectId: 7,
				activityId: 'activity-1',
				employeeId: 9,
				userId: 42,
				start: '2026-11-20T10:00',
				end: '2026-11-20T11:30',
				quantity: 2,
				dateCompleted: '2026-11-20',
				remarks: 'Checked fabrication drawings against the issued revision.',
				durationSeconds: 5400,
				editable: true,
				deletable: true,
				status: 'In Progress',
				projectCode: 'PRJ-007',
				projectName: 'Project Seven',
				discipline: 'Engineering',
				activityName: 'Design',
				subActivityName: 'Concept',
				employeeName: 'Employee Forty Two',
				defaultManhours: 12.5,
			},
			assignmentId: null,
			entryIndex: null,
			revision: null,
			deletable: true,
			entry: null,
			projectId: 7,
			projectCode: 'PRJ-007',
			projectName: 'Project Seven',
			discipline: 'Engineering',
			activityName: 'Design',
			subActivityName: 'Concept',
			defaultManhours: 12.5,
			start: '2026-11-20T10:00',
			end: '2026-11-20T11:30',
			manhours: 1.5,
			rangeManhours: 1.5,
			quantity: 2,
			rangeQuantity: 2,
			dateCompleted: '2026-11-20',
			addedOrder: 1,
			remarks: 'Checked fabrication drawings against the issued revision.',
			status: 'In Progress',
		};
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [historyRow],
			totalCount: 137,
			totalManhours: 204.75,
			totalQuantity: 86,
			statusOptions: ['Completed', 'In Progress'],
			nextOffset: 50,
		});

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&userId=42&offset=0&limit=50&sort=added&direction=desc'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory).toHaveBeenCalledTimes(1);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 42,
			offset: 0,
			limit: 50,
			sort: 'added',
			direction: 'desc',
			revisionActor: { id: 42, email: 'employee@example.com' },
		});
		expect(mocks.readDashboardHistory.mock.calls[0][1]).not.toHaveProperty(
			'today'
		);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).not.toHaveProperty(
			'nowMs'
		);
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();

		const body = await response.json();
		expect(body).toMatchObject({
			success: true,
			data: {
				canLog: true,
				readOnly: false,
				today: '2026-11-26',
				rows: [historyRow],
				totalCount: 137,
				totalManhours: 204.75,
				totalQuantity: 86,
				statusOptions: ['Completed', 'In Progress'],
				nextOffset: 50,
			},
		});
		expect(body.data.rows).toHaveLength(1);
		expect(body.data.totalCount).toBeGreaterThan(body.data.rows.length);
	});

	it('defaults history pagination to offset zero and fifty rows', async () => {
		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory).toHaveBeenCalledTimes(1);
		const options = mocks.readDashboardHistory.mock.calls[0][1];
		expect(options).toMatchObject({
			userId: 42,
			employeeId: 9,
			offset: 0,
			limit: 50,
			sort: 'added',
			direction: 'desc',
			revisionActor: { id: 42, email: 'employee@example.com' },
		});
		expect(options.fromMs).toBeUndefined();
		expect(options.toMsExclusive).toBeUndefined();
		expect(options).not.toHaveProperty('today');
		expect(options).not.toHaveProperty('nowMs');
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
		expect(await response.json()).toMatchObject({
			success: true,
			data: {
				canLog: true,
				readOnly: false,
				today: '2026-11-26',
				rows: [],
				totalCount: 0,
				totalManhours: 0,
				totalQuantity: 0,
				statusOptions: [],
				nextOffset: null,
			},
		});
	});

	it('accepts a hundred-row page and forwards the requested offset', async () => {
		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&offset=200&limit=100'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			offset: 200,
			limit: 100,
		});
	});

	it('forwards inclusive dates and trimmed filters to the history reader', async () => {
		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&from=2026-11-01&to=2026-11-30&search=%20%20design%20%20&status=Completed&sort=qty_completed&direction=asc'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory).toHaveBeenCalledTimes(1);
		const options = mocks.readDashboardHistory.mock.calls[0][1];
		expect(options).toMatchObject({
			userId: 42,
			employeeId: 9,
			offset: 0,
			limit: 50,
			search: 'design',
			status: 'Completed',
			sort: 'qty_completed',
			direction: 'asc',
		});
		expect(options.fromMs).toBe(Date.parse('2026-11-01T00:00:00+05:30'));
		expect(options.toMsExclusive).toBe(Date.parse('2026-12-01T00:00:00+05:30'));
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
	});

	it.each([
		['a negative offset', 'offset=-1'],
		['a fractional offset', 'offset=1.5'],
		['a non-numeric offset', 'offset=abc'],
		['a negative limit', 'limit=-1'],
		['a zero limit', 'limit=0'],
		['a fractional limit', 'limit=1.5'],
		['a non-numeric limit', 'limit=abc'],
		['a limit above the hundred-row maximum', 'limit=101'],
	])(
		'rejects history with %s before opening the database',
		async (_case, query) => {
			const response = await GET(
				request(
					'GET',
					undefined,
					`http://localhost/api/work-periods?history=1&${query}`
				)
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				success: false,
				code: 'INVALID_WORK_PERIOD',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.readDashboardHistory).not.toHaveBeenCalled();
		}
	);

	it.each([
		['a date that does not exist', 'from=2026-11-31&to=2026-12-01'],
		['a malformed date', 'from=09-11-2026&to=2026-11-30'],
		['an empty range boundary', 'from=&to=2026-11-30'],
		['a lone From date', 'from=2026-11-01'],
		['a lone To date', 'to=2026-11-30'],
		['reversed bounds', 'from=2026-11-30&to=2026-11-01'],
	])(
		'rejects malformed history date input with %s before opening the database',
		async (_case, query) => {
			const response = await GET(
				request(
					'GET',
					undefined,
					`http://localhost/api/work-periods?history=1&${query}`
				)
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				success: false,
				code: 'INVALID_WORK_PERIOD',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.readDashboardHistory).not.toHaveBeenCalled();
		}
	);

	it.each([
		['a week selector', 'week=2026-11-23'],
		['a project selector', 'projectId=7'],
	])(
		'rejects history combined with %s before opening the database',
		async (_case, query) => {
			const response = await GET(
				request(
					'GET',
					undefined,
					`http://localhost/api/work-periods?history=1&${query}`
				)
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				success: false,
				code: 'INVALID_WORK_PERIOD',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.readDashboardHistory).not.toHaveBeenCalled();
		}
	);

	it('denies another user’s history to an ordinary user before opening the database', async () => {
		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&userId=99'
			)
		);

		expect(response.status).toBe(403);
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.readDashboardHistory).not.toHaveBeenCalled();
	});

	it('serves an admin another user’s history as read-only', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			...actor,
			role: { code: 'admin' },
		});
		mocks.getLinkedEmployee.mockResolvedValue({
			employeeId: 18,
			employeeName: 'Selected Employee',
		});
		const canonicalRow = historyPeriodRow();
		canonicalRow.period.userId = 99;
		canonicalRow.period.employeeId = 18;
		mocks.readDashboardHistory.mockResolvedValue(
			emptyHistoryPage({
				rows: [canonicalRow, historyLegacyRow()],
				totalCount: 2,
				totalManhours: 2.5,
				totalQuantity: 3,
				statusOptions: ['Completed', 'In Progress'],
			})
		);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&userId=99'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 99,
			employeeId: 18,
			offset: 0,
			limit: 50,
			canLog: false,
			revisionActor: null,
		});
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
		const body = await response.json();
		expect(body).toMatchObject({
			success: true,
			data: {
				canLog: false,
				readOnly: true,
				today: '2026-11-26',
				totalCount: 2,
				totalManhours: 2.5,
				totalQuantity: 3,
				rows: [
					{
						kind: 'period',
						period: { editable: false, deletable: false },
					},
					{
						kind: 'legacy',
						deletable: false,
						revision: null,
					},
				],
			},
		});
	});

	it('exposes own legacy revisions in history without an Employee link', async () => {
		const revision = 'b'.repeat(64);
		mocks.getLinkedEmployee.mockResolvedValue(null);
		mocks.readDashboardHistory.mockResolvedValue(
			emptyHistoryPage({
				rows: [{ ...historyLegacyRow(), revision, deletable: true }],
				totalCount: 1,
				totalManhours: 1,
				totalQuantity: 1,
				statusOptions: ['Completed'],
			})
		);

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory).toHaveBeenCalledTimes(1);
		const options = mocks.readDashboardHistory.mock.calls[0][1];
		expect(options).toMatchObject({
			userId: 42,
			canLog: false,
			revisionActor: { id: 42, email: 'employee@example.com' },
		});
		expect(options).not.toHaveProperty('today');
		expect(options).not.toHaveProperty('nowMs');
		expect(mocks.readWorkPeriods).not.toHaveBeenCalled();
		expect(await response.json()).toMatchObject({
			success: true,
			data: {
				canLog: false,
				readOnly: false,
				today: '2026-11-26',
				rows: [
					{
						kind: 'legacy',
						assignmentId: 'assignment-1',
						entryIndex: 0,
						revision,
						deletable: true,
					},
				],
				totalCount: 1,
				totalManhours: 1,
				totalQuantity: 1,
				statusOptions: ['Completed'],
				nextOffset: null,
			},
		});
	});
});

describe('work periods route mutations', () => {
	it.each([[], null, 'not-an-object'])(
		'rejects a non-object JSON body before opening the database',
		async (body) => {
			const response = await POST(request('POST', body));

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: 'INVALID_WORK_PERIOD',
				error: 'A valid JSON request body is required.',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
		}
	);

	it('rejects a non-boolean manager option with the actionable scope message', async () => {
		const response = await POST(
			request('POST', { manager: 'true', projectId: 7 })
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: 'INVALID_WORK_PERIOD',
			error: 'manager must be true when using manager scope.',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});

	it('rejects a projectId that cannot be a positive safe integer', async () => {
		const response = await POST(
			request('POST', { manager: false, projectId: '7-project' })
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: 'INVALID_WORK_PERIOD',
			error: 'projectId is required.',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});
	it('rejects missing endpoints without writing', async () => {
		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'INVALID_WORK_PERIOD',
		});
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it('rejects a future end without writing', async () => {
		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T16:00',
				end: '2026-11-26T18:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error:
				'The end time is later than now (IST). Check the date and time, or save after the work ends.',
		});
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it.each(['POST', 'PUT', 'DELETE'] as const)(
		'refuses an inactive internal Employee on self %s',
		async (method) => {
			mocks.resolveWorkPeriodWorker.mockResolvedValue({
				kind: 'employee',
				employeeId: 9,
				name: 'Employee Forty Two',
				active: false,
			});
			const body =
				method === 'POST'
					? {
							projectId: 7,
							disciplineId: 'discipline-1',
							activityId: 'activity-1',
							subActivityId: null,
							start: '2026-11-26T10:00',
							end: '2026-11-26T11:00',
							remarks: 'Reviewed the drawing.',
						}
					: method === 'PUT'
						? {
								id: 'period-1',
								projectId: 7,
								start: '2026-11-26T10:00',
								end: '2026-11-26T11:00',
								remarks: 'Reviewed the drawing.',
							}
						: { id: 'period-1', projectId: 7 };
			const response = await (
				method === 'POST' ? POST : method === 'PUT' ? PUT : DELETE
			)(request(method, body));

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				success: false,
				code: 'EMPLOYEE_LINK_REQUIRED',
				error:
					'Your User Account is not linked to an active Employee. Contact an administrator.',
			});
			expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
			expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
			expect(mocks.deleteWorkPeriodCommand).not.toHaveBeenCalled();
		}
	);

	it('requires the direct Employee link for self mutations', async () => {
		mocks.getLinkedEmployee.mockResolvedValue(null);

		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
			})
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'EMPLOYEE_LINK_REQUIRED',
		});
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it('does not accept manager scope without Project Activity edit authority', async () => {
		const response = await POST(
			request('POST', {
				manager: true,
				projectId: 7,
				assignmentId: 'assignment-1',
				start: '2026-11-20T10:00',
				end: '2026-11-20T11:00',
			})
		);

		expect(response.status).toBe(403);
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it('denies self work when the actor is not in the current Project Team', async () => {
		mocks.requireProjectAccess.mockResolvedValue({
			...access(),
			project: {
				...project,
				project_team: JSON.stringify([{ user_id: 99 }]),
			},
		});

		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
			})
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: 'PROJECT_ACCESS_DENIED',
		});
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it('returns a distinct overlap refusal without conflict details', async () => {
		mocks.createWorkPeriod.mockRejectedValue(
			new WorkPeriodCommandError(
				409,
				'WORK_PERIOD_OVERLAP',
				'This Work Period overlaps another Work Period. Adjust the Start or End.'
			)
		);

		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body).toMatchObject({
			success: false,
			code: 'WORK_PERIOD_OVERLAP',
		});
		expect(body.details).toBeUndefined();
	});

	it('rejects an end before the start without writing', async () => {
		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T11:00',
				end: '2026-11-26T10:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: 'INVALID_WORK_PERIOD',
			error: 'End must be after Start.',
		});
		expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
	});

	it.each(['POST', 'PUT'] as const)(
		'accepts past-dated self work on %s',
		async (method) => {
			const response = await (method === 'POST' ? POST : PUT)(
				request(method, {
					id: 'period-1',
					projectId: 7,
					disciplineId: 'discipline-1',
					activityId: 'activity-1',
					subActivityId: null,
					start: '2026-11-20T10:00',
					end: '2026-11-20T11:00',
					remarks: 'Reviewed the drawing.',
				})
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				success: true,
				data: { id: 'period-1' },
				affected_rows: 1,
			});
			const command =
				method === 'POST'
					? mocks.createWorkPeriod
					: mocks.updateWorkPeriodCommand;
			expect(command).toHaveBeenCalledTimes(1);
			const options = command.mock.calls[0][0];
			expect(options).toMatchObject({
				manager: false,
				employeeId: 9,
				input: {
					startMs: Date.parse('2026-11-20T10:00:00+05:30'),
					endMs: Date.parse('2026-11-20T11:00:00+05:30'),
					dateCompleted: '2026-11-20',
				},
			});
			expect(options).not.toHaveProperty('nowMs');
		}
	);

	it('maps a stale or mismatching correction to a non-disclosing not-found response', async () => {
		mocks.updateWorkPeriodCommand.mockRejectedValue(
			new WorkPeriodCommandError(
				404,
				'WORK_PERIOD_NOT_FOUND',
				'Work Period not found'
			)
		);

		const response = await PUT(
			request('PUT', {
				id: 'period-1',
				projectId: 8,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'WORK_PERIOD_NOT_FOUND',
		});
	});

	it('defaults a blank Date Completed from the IST end date and returns the mutation envelope', async () => {
		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				dateCompleted: '',
				remarks: '  Reviewed the drawing.  ',
				status: 'Completed',
			})
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { id: 'period-1' },
			affected_rows: 1,
		});
		expect(mocks.createWorkPeriod).toHaveBeenCalledWith(
			expect.objectContaining({
				manager: false,
				employeeId: 9,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				activityStatus: 'Completed',
				input: expect.objectContaining({
					quantity: '0',
					dateCompleted: '2026-11-26',
					remarks: 'Reviewed the drawing.',
				}),
			})
		);
	});

	it('accepts the employee’s reported status on a correction', async () => {
		const response = await PUT(
			request('PUT', {
				id: 'period-1',
				projectId: 7,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				remarks: 'Finished the drawing.',
				status: 'Completed',
			})
		);

		expect(response.status).toBe(200);
		expect(mocks.updateWorkPeriodCommand).toHaveBeenCalledWith(
			expect.objectContaining({ manager: false, activityStatus: 'Completed' })
		);
	});

	it.each(['POST', 'PUT'] as const)(
		'rejects an unknown reported status on %s before saving',
		async (method) => {
			const response = await (method === 'POST' ? POST : PUT)(
				request(method, {
					id: 'period-1',
					projectId: 7,
					disciplineId: 'discipline-1',
					activityId: 'activity-1',
					subActivityId: null,
					start: '2026-11-26T10:00',
					end: '2026-11-26T11:00',
					remarks: 'Reviewed the drawing.',
					status: 'Approved',
				})
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: 'Choose a valid activity status.',
			});
			expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
			expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
		}
	);

	it.each([
		['POST', undefined],
		['POST', '   '],
		['PUT', undefined],
		['PUT', '   '],
	] as const)(
		'requires a description on employee %s (input %j)',
		async (method, remarks) => {
			const save = method === 'POST' ? POST : PUT;
			const response = await save(
				request(method, {
					id: 'period-1',
					projectId: 7,
					disciplineId: 'discipline-1',
					activityId: 'activity-1',
					subActivityId: null,
					start: '2026-11-26T10:00',
					end: '2026-11-26T11:00',
					remarks,
				})
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: 'INVALID_WORK_PERIOD',
				error: 'Enter an Activity Description.',
			});
			expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
			expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
		}
	);

	it('lets an authorized manager save by assignment without requiring their own Employee link', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access(true));
		mocks.getLinkedEmployee.mockResolvedValue(null);

		const response = await POST(
			request('POST', {
				manager: true,
				projectId: 7,
				assignmentId: 'assignment-1',
				start: '2026-11-20T10:00',
				end: '2026-11-20T11:00',
			})
		);

		expect(response.status).toBe(200);
		expect(mocks.getLinkedEmployee).not.toHaveBeenCalled();
		expect(mocks.createWorkPeriod).toHaveBeenCalledWith(
			expect.objectContaining({
				manager: true,
				assignmentId: 'assignment-1',
			})
		);
	});

	it('deletes by stable Work Period identity without endpoint fields', async () => {
		const response = await DELETE(
			request('DELETE', { id: 'period-1', projectId: 7 })
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { id: 'period-1' },
			affected_rows: 1,
		});
		expect(mocks.deleteWorkPeriodCommand).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'period-1', manager: false, employeeId: 9 })
		);
		expect(mocks.deleteLegacyDailyEntry).not.toHaveBeenCalled();
	});

	it('deletes a legacy duration entry for the acting member without an Employee link', async () => {
		const revision = 'a'.repeat(64);
		mocks.getLinkedEmployee.mockResolvedValue(null);

		const response = await DELETE(
			request('DELETE', {
				kind: 'legacy',
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision,
			})
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { id: 'legacy-deleted-1' },
			affected_rows: 1,
		});
		expect(mocks.deleteLegacyDailyEntry).toHaveBeenCalledWith({
			db,
			actor,
			project,
			assignmentId: 'assignment-1',
			entryIndex: 0,
			revision,
		});
		expect(mocks.getLinkedEmployee).not.toHaveBeenCalled();
		expect(mocks.deleteWorkPeriodCommand).not.toHaveBeenCalled();
	});

	it('refuses legacy deletes outside the current Project Team', async () => {
		mocks.requireProjectAccess.mockResolvedValue({
			...access(),
			project: {
				...project,
				project_team: JSON.stringify([{ user_id: 99 }]),
			},
		});

		const response = await DELETE(
			request('DELETE', {
				kind: 'legacy',
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'a'.repeat(64),
			})
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: 'PROJECT_ACCESS_DENIED',
		});
		expect(mocks.deleteLegacyDailyEntry).not.toHaveBeenCalled();
		expect(mocks.deleteWorkPeriodCommand).not.toHaveBeenCalled();
	});

	it('refuses manager scope for a legacy delete before opening the database', async () => {
		const response = await DELETE(
			request('DELETE', {
				kind: 'legacy',
				manager: true,
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'a'.repeat(64),
			})
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: 'INVALID_WORK_PERIOD',
			error: 'Legacy entries can only be deleted from your own dashboard.',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.deleteLegacyDailyEntry).not.toHaveBeenCalled();
	});

	it.each([
		[
			'a negative entryIndex',
			{ entryIndex: -1 },
			'entryIndex must be a non-negative integer.',
		],
		[
			'a fractional entryIndex',
			{ entryIndex: 1.5 },
			'entryIndex must be a non-negative integer.',
		],
		[
			'a missing revision',
			{ revision: undefined },
			'revision must be a SHA256 hex digest.',
		],
		[
			'a revision that is not a SHA256 digest',
			{ revision: 'a'.repeat(63) },
			'revision must be a SHA256 hex digest.',
		],
	] as const)(
		'rejects %s before opening the database',
		async (_case, overrides, error) => {
			const response = await DELETE(
				request('DELETE', {
					kind: 'legacy',
					projectId: 7,
					assignmentId: 'assignment-1',
					entryIndex: 0,
					revision: 'a'.repeat(64),
					...overrides,
				})
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: 'INVALID_WORK_PERIOD',
				error,
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.deleteLegacyDailyEntry).not.toHaveBeenCalled();
		}
	);

	it('maps a stale legacy revision to the command refusal', async () => {
		mocks.deleteLegacyDailyEntry.mockRejectedValue(
			new WorkPeriodCommandError(
				409,
				'WORK_PERIOD_WRITE_FAILED',
				'This historical entry changed. Refresh and try again.'
			)
		);

		const response = await DELETE(
			request('DELETE', {
				kind: 'legacy',
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'a'.repeat(64),
			})
		);

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'WORK_PERIOD_WRITE_FAILED',
		});
	});

	it('dispatches a legacy entry edit without an Employee link and returns the assignment id', async () => {
		const revision = 'b'.repeat(64);
		mocks.getLinkedEmployee.mockResolvedValue(null);

		const response = await PUT(
			request('PUT', {
				kind: 'legacy',
				manager: false,
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 1,
				revision,
				date: '2026-11-20',
				hours: 3,
				qty_done: 1,
				remarks: 'Adjusted the entry.',
			})
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { id: 'assignment-1' },
			affected_rows: 1,
		});
		expect(mocks.updateLegacyDailyEntry).toHaveBeenCalledWith({
			db,
			actor,
			project,
			assignmentId: 'assignment-1',
			entryIndex: 1,
			revision,
			date: '2026-11-20',
			hours: 3,
			qtyDone: 1,
			remarks: 'Adjusted the entry.',
		});
		expect(mocks.getLinkedEmployee).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
	});

	it.each([
		[
			'a negative duration',
			{ hours: -1 },
			'Hours must be a non-negative number.',
		],
		[
			'a negative quantity',
			{ qty_done: -1 },
			'Quantity must be a non-negative number.',
		],
		[
			'a missing date',
			{ date: undefined },
			'Date must be a valid IST date in YYYY-MM-DD format.',
		],
		[
			'a malformed date',
			{ date: '20-11-2026' },
			'Date must be a valid IST date in YYYY-MM-DD format.',
		],
	] as const)(
		'rejects %s on a legacy edit before opening the database',
		async (_case, overrides, error) => {
			const response = await PUT(
				request('PUT', {
					kind: 'legacy',
					manager: false,
					projectId: 7,
					assignmentId: 'assignment-1',
					entryIndex: 0,
					revision: 'b'.repeat(64),
					date: '2026-11-20',
					hours: 2,
					qty_done: 0,
					...overrides,
				})
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: 'INVALID_WORK_PERIOD',
				error,
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.updateLegacyDailyEntry).not.toHaveBeenCalled();
		}
	);

	it('refuses manager scope for a legacy edit before opening the database', async () => {
		const response = await PUT(
			request('PUT', {
				kind: 'legacy',
				manager: true,
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'b'.repeat(64),
				date: '2026-11-20',
				hours: 2,
				qty_done: 0,
			})
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: 'INVALID_WORK_PERIOD',
			error: 'Legacy entries can only be edited from your own dashboard.',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.updateLegacyDailyEntry).not.toHaveBeenCalled();
	});

	it('refuses legacy edits outside the current Project Team', async () => {
		mocks.requireProjectAccess.mockResolvedValue({
			...access(),
			project: {
				...project,
				project_team: JSON.stringify([{ user_id: 99 }]),
			},
		});

		const response = await PUT(
			request('PUT', {
				kind: 'legacy',
				manager: false,
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'b'.repeat(64),
				date: '2026-11-20',
				hours: 2,
				qty_done: 0,
			})
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: 'PROJECT_ACCESS_DENIED',
		});
		expect(mocks.updateLegacyDailyEntry).not.toHaveBeenCalled();
		expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
	});

	it('maps a stale legacy revision on update to the command refusal', async () => {
		mocks.updateLegacyDailyEntry.mockRejectedValue(
			new WorkPeriodCommandError(
				409,
				'WORK_PERIOD_WRITE_FAILED',
				'The Daily Activity Entry changed. Refresh the list and try again.'
			)
		);

		const response = await PUT(
			request('PUT', {
				kind: 'legacy',
				manager: false,
				projectId: 7,
				assignmentId: 'assignment-1',
				entryIndex: 0,
				revision: 'b'.repeat(64),
				date: '2026-11-20',
				hours: 2,
				qty_done: 0,
			})
		);

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			success: false,
			code: 'WORK_PERIOD_WRITE_FAILED',
			error:
				'The Daily Activity Entry changed. Refresh the list and try again.',
		});
	});

	it('keeps a period PUT on the existing correction path', async () => {
		const response = await PUT(
			request('PUT', {
				id: 'period-1',
				projectId: 7,
				start: '2026-11-20T10:00',
				end: '2026-11-20T11:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { id: 'period-1' },
			affected_rows: 1,
		});
		expect(mocks.updateWorkPeriodCommand).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'period-1', manager: false, employeeId: 9 })
		);
		expect(mocks.updateLegacyDailyEntry).not.toHaveBeenCalled();
	});

	it('does not leak unexpected database errors', async () => {
		mocks.deleteWorkPeriodCommand.mockRejectedValue(
			new Error('secret database detail')
		);

		const response = await DELETE(
			request('DELETE', { id: 'period-1', projectId: 7 })
		);

		expect(response.status).toBe(500);
		const body = await response.json();
		expect(body.error).toBe('Failed to delete Work Period');
		expect(body.details).toBeUndefined();
	});
});

describe('work periods route External Team Member self reads', () => {
	const externalActor = { id: 55, email: 'external@example.com' };
	const externalWorker = {
		kind: 'external' as const,
		externalUserId: 55,
		vendorId: 3,
		vendorName: 'Acme Staffing',
		name: 'External Worker',
		active: true,
	};

	function useExternal(overrides: Record<string, unknown> = {}) {
		mocks.getCurrentUser.mockResolvedValue(externalActor);
		mocks.resolveWorkPeriodWorker.mockResolvedValue({
			...externalWorker,
			...overrides,
		});
	}

	it('reads the signed-in External Team Member week by external user id', async () => {
		useExternal();
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				employeeId: null,
				externalUserId: 55,
				memberKind: 'external',
				vendorName: 'Acme Staffing',
				userId: 55,
				employeeName: 'External Worker',
			}),
		]);

		const response = await GET(request('GET'));

		expect(response.status).toBe(200);
		const scope = mocks.readWorkPeriods.mock.calls[0][1];
		expect(scope).toMatchObject({ externalUserId: 55 });
		expect(scope).not.toHaveProperty('employeeId');
		expect(await response.json()).toMatchObject({
			data: {
				canLog: true,
				readOnly: false,
				periods: [
					{
						id: 'period-1',
						employeeId: null,
						externalUserId: 55,
						memberKind: 'external',
						vendorName: 'Acme Staffing',
						editable: true,
						deletable: true,
					},
				],
			},
		});
	});

	it('keeps an inactive vendor-linked account read-only', async () => {
		useExternal({ active: false });
		mocks.readWorkPeriods.mockResolvedValue([
			period({
				employeeId: null,
				externalUserId: 55,
				memberKind: 'external',
				vendorName: 'Acme Staffing',
				userId: 55,
			}),
		]);

		const response = await GET(request('GET'));

		expect(response.status).toBe(200);
		expect(mocks.readWorkPeriods).toHaveBeenCalledWith(expect.anything(), {
			externalUserId: 55,
			weekStart: Date.parse('2026-11-23T00:00:00+05:30'),
			weekEnd: Date.parse('2026-11-30T00:00:00+05:30'),
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: false,
				periods: [{ editable: false, deletable: false }],
			},
		});
	});

	it('returns the External identity and readings for own history', async () => {
		useExternal();
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 4,
			totalManhours: 6,
			totalQuantity: 1,
			statusOptions: ['Completed'],
			nextOffset: null,
		});

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 55,
			employeeId: null,
			externalUserId: 55,
			memberKind: 'external',
			vendorName: 'Acme Staffing',
			canLog: true,
			revisionActor: externalActor,
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: true,
				readOnly: false,
				noTeam: false,
				workerKind: 'external',
				workerName: 'External Worker',
				vendorName: 'Acme Staffing',
				totalCount: 4,
			},
		});
	});

	it('reports noTeam when the signed-in account is on no current Project Team', async () => {
		useExternal();
		mocks.listCurrentProjectIds.mockResolvedValue(new Set<number>());
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 0,
			totalManhours: 0,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
		});

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: { canLog: false, noTeam: true, workerKind: 'external' },
		});
	});

	it('keeps an inactive internal Employee’s history readable but not loggable', async () => {
		mocks.resolveWorkPeriodWorker.mockResolvedValue({
			kind: 'employee',
			employeeId: 9,
			name: 'Employee Forty Two',
			active: false,
		});
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 1,
			totalManhours: 1,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
		});

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 42,
			employeeId: 9,
			canLog: false,
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: false,
				readOnly: false,
				workerKind: 'employee',
				totalCount: 1,
			},
		});
	});

	it('keeps an inactive account’s recorded history readable but not loggable', async () => {
		useExternal({ active: false });
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 1,
			totalManhours: 1,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
		});

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 55,
			employeeId: null,
			externalUserId: 55,
			canLog: false,
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: false,
				readOnly: false,
				workerKind: 'external',
				totalCount: 1,
			},
		});
	});

	it('serves an admin the selected External Team Member history read-only', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			...actor,
			role: { code: 'admin' },
		});
		mocks.resolveWorkPeriodWorker.mockResolvedValue({
			...externalWorker,
			externalUserId: 99,
			name: 'Selected External',
		});
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 1,
			totalManhours: 1,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
		});

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?history=1&userId=99'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 99,
			employeeId: null,
			externalUserId: 99,
			memberKind: 'external',
			vendorName: 'Acme Staffing',
			canLog: false,
			revisionActor: null,
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: false,
				readOnly: true,
				workerKind: 'external',
				workerName: 'Selected External',
				vendorName: 'Acme Staffing',
			},
		});
	});

	it('reports a missing worker identity as noTeam when no team exists', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			id: 61,
			email: 'unlinked@example.com',
		});
		mocks.getLinkedEmployee.mockResolvedValue(null);
		mocks.resolveWorkPeriodWorker.mockResolvedValue(null);
		mocks.listCurrentProjectIds.mockResolvedValue(new Set<number>());
		mocks.readDashboardHistory.mockResolvedValue({
			rows: [],
			totalCount: 0,
			totalManhours: 0,
			totalQuantity: 0,
			statusOptions: [],
			nextOffset: null,
		});

		const response = await GET(
			request('GET', undefined, 'http://localhost/api/work-periods?history=1')
		);

		expect(response.status).toBe(200);
		expect(mocks.readDashboardHistory.mock.calls[0][1]).toMatchObject({
			userId: 61,
			employeeId: null,
			externalUserId: null,
			canLog: false,
		});
		expect(await response.json()).toMatchObject({
			data: {
				canLog: false,
				noTeam: true,
				workerKind: null,
				workerName: null,
				vendorName: null,
			},
		});
	});
});

describe('work periods route External Team Member self writes', () => {
	const externalActor = { id: 55, email: 'external@example.com' };
	const externalWorker = {
		kind: 'external' as const,
		externalUserId: 55,
		vendorId: 3,
		vendorName: 'Acme Staffing',
		name: 'External Worker',
		active: true,
	};

	beforeEach(() => {
		mocks.getCurrentUser.mockResolvedValue(externalActor);
		mocks.resolveWorkPeriodWorker.mockResolvedValue(externalWorker);
		mocks.requireProjectAccess.mockResolvedValue({
			...access(),
			user: externalActor,
			project: {
				...project,
				project_team: JSON.stringify([{ user_id: 55 }]),
			},
		});
	});

	it('creates a self Work Period for the active External Team Member identity', async () => {
		const response = await POST(
			request('POST', {
				projectId: 7,
				disciplineId: 'discipline-1',
				activityId: 'activity-1',
				subActivityId: null,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				remarks: 'Reviewed the drawing.',
			})
		);

		expect(response.status).toBe(200);
		expect(mocks.requireProjectAccess).toHaveBeenCalledWith(
			expect.anything(),
			7,
			expect.objectContaining({ allowExternalParticipation: true })
		);
		const options = mocks.createWorkPeriod.mock.calls[0][0];
		expect(options).toMatchObject({
			manager: false,
			externalUserId: 55,
			actor: externalActor,
		});
		expect(options).not.toHaveProperty('employeeId');
		expect(mocks.resolveWorkPeriodWorker).toHaveBeenCalledWith(db, 55, {
			includeInactive: true,
		});
	});

	it.each(['POST', 'PUT'] as const)(
		'refuses a disabled vendor-linked account on self %s',
		async (method) => {
			mocks.resolveWorkPeriodWorker.mockResolvedValue({
				...externalWorker,
				active: false,
			});

			const response = await (method === 'POST' ? POST : PUT)(
				request(method, {
					id: 'period-1',
					projectId: 7,
					disciplineId: 'discipline-1',
					activityId: 'activity-1',
					subActivityId: null,
					start: '2026-11-20T10:00',
					end: '2026-11-20T11:00',
					remarks: 'Reviewed the drawing.',
				})
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				success: false,
				code: 'EXTERNAL_ACCOUNT_REQUIRED',
				error:
					'Your User Account must be an active vendor-linked account. Contact an administrator.',
			});
			expect(mocks.createWorkPeriod).not.toHaveBeenCalled();
			expect(mocks.updateWorkPeriodCommand).not.toHaveBeenCalled();
		}
	);

	it('updates and deletes by the External Team Member identity', async () => {
		const updated = await PUT(
			request('PUT', {
				id: 'period-1',
				projectId: 7,
				start: '2026-11-26T10:00',
				end: '2026-11-26T11:00',
				remarks: 'Finished the drawing.',
			})
		);
		const deleted = await DELETE(
			request('DELETE', { id: 'period-1', projectId: 7 })
		);

		expect(updated.status).toBe(200);
		expect(deleted.status).toBe(200);
		const updateOptions = mocks.updateWorkPeriodCommand.mock.calls[0][0];
		expect(updateOptions).toMatchObject({
			manager: false,
			externalUserId: 55,
		});
		expect(updateOptions).not.toHaveProperty('employeeId');
		const deleteOptions = mocks.deleteWorkPeriodCommand.mock.calls[0][0];
		expect(deleteOptions).toMatchObject({
			manager: false,
			externalUserId: 55,
		});
		expect(deleteOptions).not.toHaveProperty('employeeId');
	});

	it('refuses a disabled vendor-linked account on self delete', async () => {
		mocks.resolveWorkPeriodWorker.mockResolvedValue({
			...externalWorker,
			active: false,
		});

		const response = await DELETE(
			request('DELETE', { id: 'period-1', projectId: 7 })
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: 'EXTERNAL_ACCOUNT_REQUIRED',
		});
		expect(mocks.deleteWorkPeriodCommand).not.toHaveBeenCalled();
	});

	it.each(['PUT', 'DELETE'] as const)(
		'allows External Team Member legacy %s on activity participation',
		async (method) => {
			const response = await (method === 'PUT' ? PUT : DELETE)(
				request(method, {
					kind: 'legacy',
					projectId: 7,
					assignmentId: 'assignment-1',
					entryIndex: 0,
					revision: 'b'.repeat(64),
					...(method === 'PUT'
						? { date: '2026-11-20', hours: 2, qty_done: 0 }
						: {}),
				})
			);

			expect(response.status).toBe(200);
			expect(mocks.requireProjectAccess).toHaveBeenCalledWith(
				expect.anything(),
				7,
				expect.objectContaining({ allowExternalParticipation: true })
			);
			expect(mocks.resolveWorkPeriodWorker).not.toHaveBeenCalled();
			const command =
				method === 'PUT'
					? mocks.updateLegacyDailyEntry
					: mocks.deleteLegacyDailyEntry;
			expect(command).toHaveBeenCalledTimes(1);
		}
	);
});

describe('work periods route manager External Team Member scope', () => {
	const externalPeriod = period({
		id: 'external-period',
		assignmentId: 'assignment-ext',
		employeeId: null,
		externalUserId: 55,
		memberKind: 'external',
		vendorName: 'Acme Staffing',
		userId: 55,
		employeeName: 'External Worker',
	});

	it('exposes External assignments and correction ownership in the manager week', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access(true));
		mocks.listManagerAssignments.mockResolvedValue({
			assignments: [
				{
					id: 'assignment-ext',
					employeeName: 'External Worker',
					memberKind: 'external',
					employeeId: null,
					externalUserId: 55,
					vendorId: 3,
					vendorName: 'Acme Staffing',
					activityName: 'Design',
					subActivityName: null,
				},
			],
			correctionEmployeeIds: new Map(),
			correctionExternalUserIds: new Map([['assignment-ext', 55]]),
		});
		mocks.readWorkPeriods.mockResolvedValue([
			externalPeriod,
			period({
				id: 'mismatched-external',
				assignmentId: 'assignment-ext',
				employeeId: null,
				externalUserId: 56,
				memberKind: 'external',
				vendorName: 'Acme Staffing',
				userId: 56,
			}),
		]);

		const response = await GET(
			request(
				'GET',
				undefined,
				'http://localhost/api/work-periods?projectId=7&week=2026-11-23'
			)
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: {
				assignments: [
					{
						id: 'assignment-ext',
						employeeName: 'External Worker',
						memberKind: 'external',
						vendorName: 'Acme Staffing',
					},
				],
				periods: [
					{
						id: 'external-period',
						employeeId: null,
						externalUserId: 55,
						memberKind: 'external',
						vendorName: 'Acme Staffing',
						editable: true,
					},
					{ id: 'mismatched-external', editable: false },
				],
			},
		});
		expect(mocks.requireProjectAccess.mock.calls[0][2]).not.toHaveProperty(
			'allowExternalParticipation'
		);
	});

	it('records a manager Work Period by assignment without a worker override', async () => {
		mocks.requireProjectAccess.mockResolvedValue(access(true));

		const response = await POST(
			request('POST', {
				manager: true,
				projectId: 7,
				assignmentId: 'assignment-ext',
				start: '2026-11-20T10:00',
				end: '2026-11-20T11:00',
			})
		);

		expect(response.status).toBe(200);
		expect(mocks.resolveWorkPeriodWorker).not.toHaveBeenCalled();
		expect(mocks.requireProjectAccess.mock.calls[0][2]).not.toHaveProperty(
			'allowExternalParticipation'
		);
		const options = mocks.createWorkPeriod.mock.calls[0][0];
		expect(options).toMatchObject({
			manager: true,
			assignmentId: 'assignment-ext',
		});
		expect(options).not.toHaveProperty('employeeId');
		expect(options).not.toHaveProperty('externalUserId');
	});
});
