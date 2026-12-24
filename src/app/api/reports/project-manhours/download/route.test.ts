import ExcelJS from 'exceljs';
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
import { GET } from '@/app/api/reports/project-manhours/download/route';

function ist(value: string): number {
	const ms = parseIstLocal(value);
	if (ms === null) throw new Error(`Invalid IST fixture: ${value}`);
	return ms;
}

function get(search = '') {
	return GET(
		new Request(
			`http://localhost/api/reports/project-manhours/download${search}`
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

const SELECTION = '?year=2026';

beforeEach(() => {
	// Only the clock: exceljs needs real timers to stream the workbook.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
	vi.clearAllMocks();
	mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 1 });
	mocks.hasPermission.mockReturnValue(false);
	mocks.query.mockResolvedValue([[]]);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('GET /api/reports/project-manhours/download authorization', () => {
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

describe('GET /api/reports/project-manhours/download validation', () => {
	it('rejects malformed, future and out-of-range years without reading data', async () => {
		for (const year of ['', 'abc', '2026.5', '02026', '1999', '2027']) {
			const response = await get(`?year=${encodeURIComponent(year)}`);
			expect(response.status).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('rejects malformed sort and zero-hour selections without reading data', async () => {
		for (const selection of [
			'sort=12&direction=asc',
			'sort=-1&direction=asc',
			'sort=name&direction=asc',
			'sort=&direction=asc',
			'sort=total',
			'sort=total&direction=up',
			'direction=asc',
			'zeroHours=yes',
		]) {
			const response = await get(`?year=2026&${selection}`);
			expect(response.status, selection).toBe(400);
		}
		expect(mocks.query).not.toHaveBeenCalled();
	});
});

async function readSheet(response: Response): Promise<ExcelJS.Worksheet> {
	expect(response.status).toBe(200);
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(await response.arrayBuffer());
	const sheet = workbook.getWorksheet('Project-wise Manhours');
	if (!sheet) throw new Error('Project-wise Manhours worksheet missing');
	return sheet;
}

function values(sheet: ExcelJS.Worksheet, row: number): unknown[] {
	return Array.from(
		{ length: 15 },
		(_, index) => sheet.getRow(row).getCell(index + 1).value
	);
}

function legacyHours(projectId: number, entries: Record<string, number>) {
	return {
		project_id: projectId,
		user_id: 1,
		employee_id: 1,
		daily_entries: JSON.stringify(
			Object.entries(entries).map(([date, hours]) => ({ date, hours }))
		),
		worker_employee_name: 'Asha',
	};
}

describe('GET /api/reports/project-manhours/download workbook', () => {
	beforeEach(() => {
		mockDatabase({
			projects: [
				PROJECT,
				{ ...PROJECT, project_id: 11, project_code: 'P-011' },
				{
					project_id: 12,
					project_name: 'Gamma',
					project_code: 'P-012',
					client_name: 'Acme',
				},
				{
					project_id: 13,
					project_name: 'Idle',
					project_code: 'P-013',
					client_name: 'Acme',
				},
				{
					project_id: 14,
					project_name: 'Elsewhere',
					project_code: 'P-014',
					client_name: 'Other client',
				},
			],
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
			],
			legacy: [
				legacyHours(11, { '2026-05-05': 0.004, '2027-03-31': 10 }),
				legacyHours(12, { '2026-05-05': 0.004, '2026-04-01': 1.5 }),
				legacyHours(14, { '2026-05-05': 100 }),
			],
		});
	});

	it('writes the filtered, sorted matrix as unrounded numbers with matching totals', async () => {
		const response = await get(
			'?year=2026&search=%20ACME&zeroHours=1&sort=total&direction=desc'
		);
		expect(response.headers.get('Content-Disposition')).toBe(
			'attachment; filename="Project_Manhours_2026-27.xlsx"'
		);
		const sheet = await readSheet(response);

		expect(sheet.getCell('A2').value).toBe('Financial year 2026–27');
		expect(sheet.getCell('A3').value).toBe(
			'Search: ACME; zero-hour Projects included; sorted by Total, descending'
		);
		expect(values(sheet, 4)).toEqual([
			'Project',
			'Project number',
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
			'Total',
		]);

		const none = (count: number) => Array.from({ length: count }, () => 0);
		expect(values(sheet, 5)).toEqual([
			'Alpha',
			'P-011',
			0,
			0.004,
			...none(9),
			10,
			10.004,
		]);
		expect(values(sheet, 6)).toEqual([
			'Alpha',
			'P-010',
			0,
			8.5,
			...none(10),
			8.5,
		]);
		expect(values(sheet, 7)).toEqual([
			'Gamma',
			'P-012',
			1.5,
			0.004,
			...none(10),
			1.504,
		]);
		expect(values(sheet, 8)).toEqual(['Idle', 'P-013', ...none(13)]);

		// 8.5 + 0.004 + 0.004 is 8.508; rounding the cells first would lose it.
		const footer = values(sheet, 9);
		expect(footer[0]).toBe('Total');
		expect(footer[2]).toBe(1.5);
		expect(footer[3]).toBeCloseTo(8.508, 10);
		expect(footer[13]).toBe(10);
		expect(footer[14]).toBeCloseTo(20.008, 10);
		expect(sheet.rowCount).toBe(9);
	});

	it('formats every hours cell to two decimals with one dash for zero', async () => {
		const sheet = await readSheet(await get(SELECTION));

		// Four Projects have hours; the zero-hour one is hidden by default.
		expect(sheet.rowCount).toBe(9);
		for (let row = 5; row <= 9; row += 1) {
			for (let column = 3; column <= 15; column += 1) {
				const cell = sheet.getRow(row).getCell(column);
				expect(cell.type).toBe(ExcelJS.ValueType.Number);
				expect(cell.numFmt).toBe('0.00;-0.00;"—"');
			}
		}
	});

	it('returns a generic 500 when the data source fails', async () => {
		const consoleError = vi
			.spyOn(console, 'error')
			.mockImplementation(() => {});
		mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'));

		const response = await get(SELECTION);

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			success: false,
			error: 'Failed to export project manhours report',
		});
		consoleError.mockRestore();
	});
});
