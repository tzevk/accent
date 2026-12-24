import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getCurrentUser: vi.fn(),
	hasPermission: vi.fn(),
	query: vi.fn(),
	withDb: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.getCurrentUser,
}));
vi.mock('@/utils/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@/utils/permissions', () => ({
	RESOURCES: { REPORTS: 'reports' },
	PERMISSIONS: { READ: 'read' },
}));
vi.mock('@/utils/database', () => ({ withDb: mocks.withDb }));

mocks.withDb.mockImplementation(async (work: (db: unknown) => unknown) =>
	work({ query: mocks.query })
);

import { parseIstLocal } from '@/lib/work-periods';
import { GET } from '@/app/api/reports/project-manhours/route';

const MONTHS_2026 = [
	'Apr 2026',
	'May 2026',
	'Jun 2026',
	'Jul 2026',
	'Aug 2026',
	'Sep 2026',
	'Oct 2026',
	'Nov 2026',
	'Dec 2026',
	'Jan 2027',
	'Feb 2027',
	'Mar 2027',
];

function ist(value: string): number {
	const ms = parseIstLocal(value);
	if (ms === null) throw new Error(`Invalid IST fixture: ${value}`);
	return ms;
}

function get(search = '') {
	return GET(
		new Request(`http://localhost/api/reports/project-manhours${search}`)
	);
}

function fieldPermissions(
	fields: Record<string, string>,
	enabled = true
): string {
	return JSON.stringify({
		modules: {
			reports: {
				sections: {
					report_access: {
						enabled,
						fields: Object.fromEntries(
							Object.entries(fields).map(([key, permission]) => [
								key,
								{ permission },
							])
						),
					},
				},
			},
		},
	});
}

type FixtureRow = Record<string, unknown>;

// Drizzle maps mysql2 rows positionally, in select-object order.
const PERIOD_COLUMNS = [
	'employee_id',
	'external_user_id',
	'start_ms',
	'end_ms',
	'project_id',
	'worker_employee_name',
	'worker_user_name',
	'worker_username',
	'worker_email',
];
const LEGACY_COLUMNS = [
	'project_id',
	'user_id',
	'employee_id',
	'daily_entries',
	'user_employee_id',
	'user_vendor_id',
	'worker_employee_name',
	'worker_user_name',
	'worker_username',
	'worker_email',
];
const PROJECT_COLUMNS = [
	'project_id',
	'project_name',
	'project_code',
	'client_name',
];

function positional(columns: string[], values: FixtureRow): unknown[] {
	return columns.map((column) => values[column] ?? null);
}

function mockDatabase({
	projects = [],
	periods = [],
	legacy = [],
}: {
	projects?: FixtureRow[];
	periods?: FixtureRow[];
	legacy?: FixtureRow[];
}) {
	mocks.query.mockImplementation((statement: string | { sql?: string }) => {
		const sql =
			typeof statement === 'string' ? statement : String(statement?.sql ?? '');
		if (sql.includes('`work_periods`')) {
			return Promise.resolve([
				periods.map((row) => positional(PERIOD_COLUMNS, row)),
			]);
		}
		if (sql.includes('`user_activity_assignments`')) {
			return Promise.resolve([
				legacy.map((row) => positional(LEGACY_COLUMNS, row)),
			]);
		}
		if (sql.includes('`projects`')) {
			return Promise.resolve([
				projects.map((row) => positional(PROJECT_COLUMNS, row)),
			]);
		}
		return Promise.resolve([[]]);
	});
}

const PROJECT = {
	project_id: 10,
	project_name: 'Alpha',
	project_code: 'P-010',
	client_name: 'Acme',
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
	vi.clearAllMocks();
	mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 1 });
	mocks.hasPermission.mockReturnValue(false);
	mocks.query.mockResolvedValue([[]]);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('GET /api/reports/project-manhours authorization', () => {
	it('returns 401 without a session and reads no report data', async () => {
		mocks.getCurrentUser.mockResolvedValue(null);

		const response = await get();

		expect(response.status).toBe(401);
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('returns 403 without any report grant and reads no report data', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });

		const response = await get();

		expect(response.status).toBe(403);
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('serves a super admin', async () => {
		const response = await get();

		expect(response.status).toBe(200);
	});

	it('serves a reports:read holder', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });
		mocks.hasPermission.mockReturnValue(true);

		const response = await get();

		expect(response.status).toBe(200);
	});

	it('serves the Project Activities field grant with view or edit', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'view' }),
		});
		expect((await get()).status).toBe(200);

		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'edit' }),
		});
		expect((await get()).status).toBe(200);
	});

	it('serves the legacy project_reports field grant', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_reports: 'view' }),
		});

		expect((await get()).status).toBe(200);
	});

	it('rejects a disabled section or hidden field permission', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions(
				{ project_activities: 'view' },
				false
			),
		});
		expect((await get()).status).toBe(403);

		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'hidden' }),
		});
		expect((await get()).status).toBe(403);
	});
});

describe('GET /api/reports/project-manhours year selection', () => {
	it('contracts the empty report as success data with year, ordered months and rows', async () => {
		const response = await get('?year=2026');
		const body = await response.json();

		expect(body).toEqual({
			success: true,
			data: { year: 2026, months: MONTHS_2026, rows: [] },
		});
	});

	it('defaults to the current financial year in IST', async () => {
		vi.setSystemTime(new Date('2026-03-31T18:29:59Z'));
		expect((await (await get()).json()).data.year).toBe(2025);

		vi.setSystemTime(new Date('2026-03-31T18:30:00Z'));
		expect((await (await get()).json()).data.year).toBe(2026);
	});

	it('accepts an earlier year', async () => {
		const body = await (await get('?year=2019')).json();

		expect(body.data.year).toBe(2019);
		expect(body.data.months[0]).toBe('Apr 2019');
		expect(body.data.months[11]).toBe('Mar 2020');
	});

	it('rejects malformed, future and out-of-range years without reading data', async () => {
		for (const year of ['', 'abc', '2026.5', '02026', '1999', '2027']) {
			const response = await get(`?year=${encodeURIComponent(year)}`);
			expect(response.status).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});
});

describe('GET /api/reports/project-manhours aggregation', () => {
	it('aggregates all workers and activities per Project without merging duplicate names', async () => {
		mockDatabase({
			projects: [
				PROJECT,
				{
					project_id: 20,
					project_name: 'Alpha',
					project_code: 'P-020',
					client_name: 'Beta',
				},
				{
					project_id: 30,
					project_name: 'Empty',
					project_code: 'P-030',
					client_name: '',
				},
			],
			periods: [
				// 6.25 h for an Employee.
				{
					project_id: 10,
					employee_id: 1,
					external_user_id: null,
					start_ms: ist('2026-04-01T09:00'),
					end_ms: ist('2026-04-01T15:15'),
					worker_employee_name: 'Asha',
				},
				// 2.25 h for an External Team Member.
				{
					project_id: 10,
					employee_id: null,
					external_user_id: 51,
					start_ms: ist('2026-04-01T16:00'),
					end_ms: ist('2026-04-01T18:15'),
					worker_user_name: 'Neha',
				},
				// 31 March 22:00 to 1 April 02:00: two hours in each year.
				{
					project_id: 10,
					employee_id: 2,
					external_user_id: null,
					start_ms: ist('2026-03-31T22:00'),
					end_ms: ist('2026-04-01T02:00'),
					worker_employee_name: 'Ravi',
				},
				// Overnight May: 1 h on 10 May and 1.5 h on 11 May.
				{
					project_id: 20,
					employee_id: 3,
					external_user_id: null,
					start_ms: ist('2026-05-10T23:00'),
					end_ms: ist('2026-05-11T01:30'),
					worker_employee_name: 'Maya',
				},
				// Uncapped overtime: 14 h in one day.
				{
					project_id: 20,
					employee_id: 4,
					external_user_id: null,
					start_ms: ist('2026-04-02T08:00'),
					end_ms: ist('2026-04-02T22:00'),
					worker_employee_name: 'Overtime',
				},
				// Ends exactly at midnight: both hours belong to 3 April.
				{
					project_id: 20,
					employee_id: 5,
					external_user_id: null,
					start_ms: ist('2026-04-03T22:00'),
					end_ms: ist('2026-04-04T00:00'),
					worker_employee_name: 'Midnight',
				},
				// A deleted Project is not part of the report.
				{
					project_id: 40,
					employee_id: 6,
					external_user_id: null,
					start_ms: ist('2026-04-01T09:00'),
					end_ms: ist('2026-04-01T10:00'),
					worker_employee_name: 'Deleted',
				},
			],
			legacy: [
				// Fractions are summed before display rounding.
				{
					project_id: 10,
					user_id: 7,
					employee_id: 7,
					daily_entries: JSON.stringify([
						{ date: '2026-04-05', hours: 0.1 },
						{ date: '2026-04-05', hours: 0.2 },
					]),
				},
				// A legacy External Team Member entry resolves through the vendor link.
				{
					project_id: 20,
					user_id: 8,
					employee_id: null,
					user_vendor_id: 9,
					worker_user_name: 'Neha',
					daily_entries: JSON.stringify([{ date: '2026-04-06', hours: 1.5 }]),
				},
				// Another financial year.
				{
					project_id: 20,
					user_id: 9,
					employee_id: 9,
					daily_entries: JSON.stringify([{ date: '2025-03-31', hours: 3 }]),
				},
				// Malformed payloads are dropped, not thrown.
				{
					project_id: 20,
					user_id: 10,
					employee_id: 10,
					daily_entries: '{not json',
				},
				{
					project_id: 20,
					user_id: 11,
					employee_id: 11,
					daily_entries: JSON.stringify([{ date: '2026-04-07', hours: 0.5 }]),
				},
				// More than one page of history: 25 rows of a quarter hour.
				...Array.from({ length: 25 }, (_, index) => ({
					project_id: 20,
					user_id: 100 + index,
					employee_id: 100 + index,
					daily_entries: JSON.stringify([{ date: '2026-06-01', hours: 0.25 }]),
				})),
			],
		});

		const body = await (await get('?year=2026')).json();
		const rows = body.data.rows;
		const byId = (id: number) =>
			rows.find((row: { id: number }) => row.id === id);

		expect(rows.map((row: { id: number }) => row.id)).toEqual([10, 20, 30]);
		expect(byId(10)).toMatchObject({
			name: 'Alpha',
			number: 'P-010',
			client: 'Acme',
		});
		expect(byId(20)).toMatchObject({
			name: 'Alpha',
			number: 'P-020',
			client: 'Beta',
		});

		expect(byId(10).hours).toHaveLength(12);
		expect(byId(10).hours[0]).toBeCloseTo(10.8, 10); // 6.25 + 2.25 + 2 + 0.1 + 0.2
		expect(byId(10).total).toBeCloseTo(10.8, 10);

		expect(byId(20).hours[0]).toBeCloseTo(18, 10); // 14 + 2 + 1.5 + 0.5
		expect(byId(20).hours[1]).toBeCloseTo(2.5, 10);
		expect(byId(20).hours[2]).toBeCloseTo(6.25, 10);
		expect(byId(20).total).toBeCloseTo(26.75, 10);

		expect(byId(30).hours).toEqual(new Array(12).fill(0));
		expect(byId(30).total).toBe(0);

		const monthTotals = new Array(12).fill(0);
		for (const row of rows) {
			row.hours.forEach((value: number, index: number) => {
				monthTotals[index] += value;
			});
		}
		expect(monthTotals[0]).toBeCloseTo(28.8, 10);
		expect(monthTotals[1]).toBeCloseTo(2.5, 10);
		expect(monthTotals[2]).toBeCloseTo(6.25, 10);
		expect(
			rows.reduce((sum: number, row: { total: number }) => sum + row.total, 0)
		).toBeCloseTo(37.55, 10);
	});

	it('sums Work Periods beyond one history page', async () => {
		mockDatabase({
			projects: [PROJECT],
			// The history list pages at 15 rows; the report must read them all.
			periods: Array.from({ length: 20 }, (_, index) => ({
				project_id: 10,
				employee_id: 1,
				external_user_id: null,
				start_ms: ist('2026-04-01T00:00') + index * 30 * 60 * 1000,
				end_ms: ist('2026-04-01T00:30') + index * 30 * 60 * 1000,
				worker_employee_name: 'Asha',
			})),
		});

		const row = (await (await get('?year=2026')).json()).data.rows[0];

		expect(row.hours[0]).toBeCloseTo(10, 10);
		expect(row.total).toBeCloseTo(10, 10);
	});

	it('excludes a deleted Project from Work Period and legacy totals', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 40,
					employee_id: 1,
					external_user_id: null,
					start_ms: ist('2026-04-01T09:00'),
					end_ms: ist('2026-04-01T11:00'),
					worker_employee_name: 'Asha',
				},
			],
			legacy: [
				{
					project_id: 40,
					user_id: 7,
					employee_id: 7,
					daily_entries: JSON.stringify([{ date: '2026-04-01', hours: 1.5 }]),
				},
			],
		});

		const body = await (await get('?year=2026')).json();

		expect(body.data.rows).toEqual([
			{
				id: 10,
				name: 'Alpha',
				number: 'P-010',
				client: 'Acme',
				hours: new Array(12).fill(0),
				total: 0,
			},
		]);
	});

	it('counts a corrected legacy entry and drops deleted or corrupt ones', async () => {
		mockDatabase({
			projects: [PROJECT],
			legacy: [
				{
					project_id: 10,
					user_id: 7,
					employee_id: 7,
					daily_entries: JSON.stringify([
						// Corrected in place from 4 h to 2.5 h.
						{ date: '2026-04-01', hours: 2.5 },
						// Corrected to no hours; the entry stays in the payload.
						{ date: '2026-04-02', hours: 0 },
						// Corrupt legacy data must not reduce the total.
						{ date: '2026-04-03', hours: -1 },
					]),
				},
				// Deleting every entry leaves an empty payload.
				{
					project_id: 10,
					user_id: 8,
					employee_id: 8,
					daily_entries: '[]',
				},
			],
		});

		const row = (await (await get('?year=2026')).json()).data.rows[0];

		expect(row.hours[0]).toBe(2.5);
		expect(row.hours[1]).toBe(0);
		expect(row.hours[2]).toBe(0);
		expect(row.total).toBe(2.5);
	});

	it('counts an overnight 31 March Work Period as two hours in each financial year', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					external_user_id: null,
					start_ms: ist('2026-03-31T22:00'),
					end_ms: ist('2026-04-01T02:00'),
					worker_employee_name: 'Asha',
				},
			],
		});

		const fy2025 = (await (await get('?year=2025')).json()).data.rows[0];
		const fy2026 = (await (await get('?year=2026')).json()).data.rows[0];

		expect(fy2025.hours[11]).toBe(2);
		expect(fy2025.total).toBe(2);
		expect(fy2026.hours[0]).toBe(2);
		expect(fy2026.total).toBe(2);
	});

	it('counts 29 February in the February column of its financial year', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					external_user_id: null,
					start_ms: ist('2024-02-29T10:00'),
					end_ms: ist('2024-02-29T12:00'),
					worker_employee_name: 'Asha',
				},
			],
		});

		const row = (await (await get('?year=2023')).json()).data.rows[0];

		expect(row.hours[10]).toBe(2);
		expect(row.hours[9]).toBe(0);
		expect(row.hours[11]).toBe(0);
	});

	it('credits a Work Period ending at midnight to the month it was worked', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					external_user_id: null,
					start_ms: ist('2026-05-31T22:00'),
					end_ms: ist('2026-06-01T00:00'),
					worker_employee_name: 'Asha',
				},
			],
		});

		const row = (await (await get('?year=2026')).json()).data.rows[0];

		expect(row.hours[1]).toBe(2);
		expect(row.hours[2]).toBe(0);
	});

	it('sums fractions before rounding', async () => {
		mockDatabase({
			projects: [PROJECT],
			legacy: [
				{
					project_id: 10,
					user_id: 7,
					employee_id: 7,
					daily_entries: JSON.stringify([
						{ date: '2026-04-01', hours: 0.1 },
						{ date: '2026-04-01', hours: 0.2 },
						{ date: '2026-04-01', hours: 0.005 },
						{ date: '2026-04-01', hours: 0.005 },
					]),
				},
			],
		});

		const row = (await (await get('?year=2026')).json()).data.rows[0];

		expect(row.hours[0]).toBeCloseTo(0.31, 12);
		expect(row.total).toBeCloseTo(0.31, 12);
	});

	it('returns a generic 500 when the data source fails', async () => {
		const consoleError = vi
			.spyOn(console, 'error')
			.mockImplementation(() => {});
		mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'));

		const response = await get('?year=2026');
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			success: false,
			error: 'Failed to load project manhours report',
		});
		expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
		consoleError.mockRestore();
	});
});
