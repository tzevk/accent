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
import { GET } from '@/app/api/reports/project-manhours/contributors/route';

function ist(value: string): number {
	const ms = parseIstLocal(value);
	if (ms === null) throw new Error(`Invalid IST fixture: ${value}`);
	return ms;
}

function get(search = '') {
	return GET(
		new Request(
			`http://localhost/api/reports/project-manhours/contributors${search}`
		)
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

const SELECTION = '?year=2026&projectId=10&month=1';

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

describe('GET /api/reports/project-manhours/contributors authorization', () => {
	it('returns 401 without a session and reads no data', async () => {
		mocks.getCurrentUser.mockResolvedValue(null);

		const response = await get(SELECTION);

		expect(response.status).toBe(401);
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('returns 403 without any report grant and reads no data', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });

		const response = await get(SELECTION);

		expect(response.status).toBe(403);
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('serves a super admin', async () => {
		mockDatabase({ projects: [PROJECT] });

		expect((await get(SELECTION)).status).toBe(200);
	});

	it('serves a reports:read holder', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });
		mocks.hasPermission.mockReturnValue(true);
		mockDatabase({ projects: [PROJECT] });

		expect((await get(SELECTION)).status).toBe(200);
	});

	it('serves the Project Activities field grant with view or edit', async () => {
		mockDatabase({ projects: [PROJECT] });
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'view' }),
		});
		expect((await get(SELECTION)).status).toBe(200);

		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'edit' }),
		});
		expect((await get(SELECTION)).status).toBe(200);
	});

	it('serves the legacy project_reports field grant', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_reports: 'view' }),
		});
		mockDatabase({ projects: [PROJECT] });

		expect((await get(SELECTION)).status).toBe(200);
	});

	it('rejects a disabled section or hidden field permission', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions(
				{ project_activities: 'view' },
				false
			),
		});
		expect((await get(SELECTION)).status).toBe(403);

		mocks.getCurrentUser.mockResolvedValue({
			is_super_admin: 0,
			field_permissions: fieldPermissions({ project_activities: 'hidden' }),
		});
		expect((await get(SELECTION)).status).toBe(403);
		expect(mocks.query).not.toHaveBeenCalled();
	});
});

describe('GET /api/reports/project-manhours/contributors validation', () => {
	it('rejects malformed, future and out-of-range years without reading data', async () => {
		for (const year of ['', 'abc', '2026.5', '02026', '1999', '2027']) {
			const response = await get(
				`?year=${encodeURIComponent(year)}&projectId=10&month=1`
			);
			expect(response.status).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('rejects a missing or malformed Project id without reading data', async () => {
		for (const projectId of [null, '', 'abc', '0', '-1', '1.5']) {
			const project = projectId === null ? '' : `&projectId=${projectId}`;
			const response = await get(`?year=2026${project}&month=1`);
			expect(response.status).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('rejects a missing or out-of-range month without reading data', async () => {
		for (const month of [null, '', 'abc', '-1', '12', '1.5']) {
			const value = month === null ? '' : `&month=${month}`;
			const response = await get(`?year=2026&projectId=10${value}`);
			expect(response.status).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('returns 404 for a deleted or unknown Project and reads no hours', async () => {
		mockDatabase({ projects: [] });

		const response = await get(SELECTION);
		const body = await response.json();

		expect(response.status).toBe(404);
		expect(body).toEqual({ success: false, error: 'Project not found' });
		const statements = mocks.query.mock.calls.map(([statement]) =>
			String(statement?.sql ?? statement)
		);
		expect(statements.some((sql) => sql.includes('`work_periods`'))).toBe(
			false
		);
		expect(
			statements.some((sql) => sql.includes('`user_activity_assignments`'))
		).toBe(false);
	});
});

describe('GET /api/reports/project-manhours/contributors projection', () => {
	it('reconciles 6.25 Employee plus 2.25 External Team Member hours to 8.50', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-05-12T09:00'),
					end_ms: ist('2026-05-12T15:15'),
					worker_employee_name: 'Asha',
				},
				{
					project_id: 10,
					external_user_id: 51,
					start_ms: ist('2026-05-18T10:00'),
					end_ms: ist('2026-05-18T12:15'),
					worker_user_name: 'Neha',
				},
				// Another month must not leak into the selected cell.
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-06-02T09:00'),
					end_ms: ist('2026-06-02T10:00'),
					worker_employee_name: 'Asha',
				},
			],
		});

		const response = await get(SELECTION);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body).toEqual({
			success: true,
			data: {
				contributors: [
					{ kind: 'employee', id: 1, name: 'Asha', hours: 6.25 },
					{ kind: 'external', id: 51, name: 'Neha', hours: 2.25 },
				],
				total: 8.5,
			},
		});
	});

	it('keeps same-name workers distinct and sums fractions across activities', async () => {
		mockDatabase({
			projects: [PROJECT],
			periods: [
				{
					project_id: 10,
					employee_id: 1,
					start_ms: ist('2026-05-04T09:00'),
					end_ms: ist('2026-05-04T09:06'),
					worker_employee_name: 'Asha',
				},
				{
					project_id: 10,
					employee_id: 2,
					start_ms: ist('2026-05-04T10:00'),
					end_ms: ist('2026-05-04T10:12'),
					worker_employee_name: 'Asha',
				},
			],
			legacy: [
				{
					project_id: 10,
					user_id: 1,
					employee_id: 1,
					daily_entries: JSON.stringify([{ date: '2026-05-05', hours: 0.2 }]),
					worker_employee_name: 'Asha',
				},
			],
		});

		const body = await (await get(SELECTION)).json();
		const contributors = body.data.contributors;

		expect(contributors).toHaveLength(2);
		expect(contributors[0]).toMatchObject({ kind: 'employee', id: 1 });
		expect(contributors[0].hours).toBeCloseTo(0.3, 12);
		expect(contributors[1]).toMatchObject({
			kind: 'employee',
			id: 2,
			hours: 0.2,
		});
		expect(body.data.total).toBeCloseTo(0.5, 12);
	});

	it('returns an empty breakdown for a live Project month with no records', async () => {
		mockDatabase({ projects: [PROJECT] });

		const body = await (await get(SELECTION)).json();

		expect(body).toEqual({
			success: true,
			data: { contributors: [], total: 0 },
		});
	});

	it('returns a generic 500 when the data source fails', async () => {
		const consoleError = vi
			.spyOn(console, 'error')
			.mockImplementation(() => {});
		mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'));

		const response = await get(SELECTION);
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			success: false,
			error: 'Failed to load project manhours contributors',
		});
		expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
		consoleError.mockRestore();
	});
});
