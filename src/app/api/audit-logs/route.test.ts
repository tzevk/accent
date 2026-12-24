import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
type Source = 'access' | 'payroll' | 'activity';

const mocks = vi.hoisted(() => ({
	dbConnect: vi.fn(),
	getCurrentUser: vi.fn(),
	drizzle: vi.fn(),
	drizzleExecute: vi.fn(),
	release: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.dbConnect }));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.getCurrentUser,
	RESOURCES: {
		USERS: 'users',
		ADMIN_AUDIT_LOGS: 'admin_audit_logs',
		PAYROLL: 'payroll',
	},
	PERMISSIONS: { READ: 'read' },
}));

vi.mock('drizzle-orm/mysql2', () => ({ drizzle: mocks.drizzle }));

import * as route from '@/app/api/audit-logs/route';

const { GET } = route;

/** Render a Drizzle SQL object to text, including bound scalar values. */
function sqlText(query: unknown): string {
	if (!query || typeof query !== 'object') return String(query ?? '');
	if (!('queryChunks' in query)) return '?';
	const chunks = query.queryChunks;
	if (!Array.isArray(chunks)) return '?';
	return chunks
		.map((chunk: unknown) => {
			if (!chunk || typeof chunk !== 'object') return String(chunk ?? '');
			if ('queryChunks' in chunk) return sqlText(chunk);
			if ('value' in chunk) {
				const value = chunk.value;
				if (Array.isArray(value)) return value.join('');
				if (value === null) return 'NULL';
				if (
					typeof value === 'string' ||
					typeof value === 'number' ||
					typeof value === 'boolean'
				) {
					return String(value);
				}
				return '?';
			}
			return '?';
		})
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function resultRows(rows: Row[]) {
	return [rows, []] as const;
}

function request(query = ''): Request {
	return new Request(`http://localhost/api/audit-logs${query}`);
}

function userWith(...permissions: string[]) {
	return {
		id: 7,
		username: 'reader',
		is_super_admin: false,
		merged_permissions: permissions,
	};
}

const superAdmin = {
	id: 1,
	username: 'root',
	is_super_admin: true,
	merged_permissions: [] as string[],
};

interface Dataset {
	counts: Partial<Record<Source, number>>;
	resources: Partial<Record<Source, string[]>>;
	merged: Array<{ source: Source; id: number }>;
	loads: Partial<Record<Source, Row[]>>;
}

let dataset: Dataset;
let executed: string[];

const SOURCE_CODES: Record<Source, number> = {
	access: 0,
	payroll: 1,
	activity: 2,
};

function sourceOfTable(sql: string): Source {
	if (sql.includes('FROM payroll_audit_logs')) return 'payroll';
	if (sql.includes('FROM user_activity_logs')) return 'activity';
	if (sql.includes('FROM audit_logs')) return 'access';
	throw new Error(`Unknown audit source table in: ${sql}`);
}

function respond(query: unknown): readonly [Row[], unknown[]] {
	const text = sqlText(query);
	executed.push(text);

	if (text.includes('COUNT(*)')) {
		const source = sourceOfTable(text);
		return resultRows([{ total: dataset.counts[source] ?? 0 }]);
	}
	if (text.includes('SELECT DISTINCT')) {
		const source = sourceOfTable(text);
		return resultRows(
			(dataset.resources[source] ?? []).map((resource) => ({ resource }))
		);
	}
	if (text.includes('UNION ALL')) {
		return resultRows(
			dataset.merged.map((item, index) => ({
				source_code: SOURCE_CODES[item.source],
				id: item.id,
				occurred_at:
					index === 0 ? '2026-05-03 10:00:00' : '2026-05-02 10:00:00',
			}))
		);
	}
	if (/\bal\.id IN/.test(text)) {
		return resultRows(dataset.loads.access ?? []);
	}
	if (text.includes('pal.id IN')) {
		return resultRows(dataset.loads.payroll ?? []);
	}
	if (text.includes('ual.id IN')) {
		return resultRows(dataset.loads.activity ?? []);
	}
	throw new Error(`Unexpected audit SQL: ${text}`);
}

beforeEach(() => {
	vi.clearAllMocks();
	dataset = { counts: {}, resources: {}, merged: [], loads: {} };
	executed = [];
	mocks.dbConnect.mockResolvedValue({ release: mocks.release });
	mocks.drizzle.mockReturnValue({ execute: mocks.drizzleExecute });
	mocks.drizzleExecute.mockImplementation(async (query: unknown) =>
		respond(query)
	);
});

describe('GET /api/audit-logs authentication and permissions', () => {
	it('returns 401 to an anonymous request before opening the database', async () => {
		mocks.getCurrentUser.mockResolvedValue(null);

		const response = await GET(request());

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({
			success: false,
			error: 'Unauthorized',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.drizzleExecute).not.toHaveBeenCalled();
	});

	it.each([
		{ label: 'no permissions', permissions: [] as string[] },
		{ label: 'payroll:read only', permissions: ['payroll:read'] },
	])(
		'returns 403 for $label and does no database work',
		async ({ permissions }) => {
			mocks.getCurrentUser.mockResolvedValue(userWith(...permissions));

			const response = await GET(request());

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({
				success: false,
				error: 'Forbidden',
			});
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.drizzleExecute).not.toHaveBeenCalled();
		}
	);

	it('users:read admits only the access source and queries no payroll or activity table', async () => {
		mocks.getCurrentUser.mockResolvedValue(userWith('users:read'));
		dataset.resources = { access: ['user_permissions', 'users'] };

		const response = await GET(request());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.sources).toEqual(['access']);
		expect(body.resources).toEqual(['user_permissions', 'users']);
		expect(body.data).toEqual([]);
		expect(executed.length).toBeGreaterThan(0);
		for (const sql of executed) {
			expect(sql).not.toContain('payroll_audit_logs');
			expect(sql).not.toContain('user_activity_logs');
		}
		expect(executed.some((sql) => sql.includes('FROM audit_logs'))).toBe(true);
	});

	it('admin_audit_logs:read without payroll sees access and activity, excludes activity payroll_ rows, and never queries payroll', async () => {
		mocks.getCurrentUser.mockResolvedValue(userWith('admin_audit_logs:read'));
		dataset.counts = { access: 0, activity: 1 };
		dataset.resources = { activity: ['leads'] };
		dataset.merged = [];

		const response = await GET(request());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.sources).toEqual(['access', 'activity']);
		expect(body.resources).toEqual(['leads']);
		for (const sql of executed) {
			expect(sql).not.toContain('payroll_audit_logs');
		}
		const activityQueries = executed.filter((sql) =>
			sql.includes('user_activity_logs')
		);
		expect(activityQueries.length).toBeGreaterThan(0);
		for (const sql of activityQueries) {
			expect(sql).toContain('ual.action_type IN');
			expect(sql).toContain('JSON_CONTAINS_PATH(ual.details');
			expect(sql).toContain(
				"ual.resource_type NOT LIKE 'payroll!_%' ESCAPE '!'"
			);
		}
	});

	it.each([
		{ permissions: ['users:read'], source: 'payroll' },
		{ permissions: ['users:read'], source: 'activity' },
		{ permissions: ['admin_audit_logs:read'], source: 'payroll' },
	])(
		'returns 403 when a reader requests forbidden source $source',
		async ({ permissions, source }) => {
			mocks.getCurrentUser.mockResolvedValue(userWith(...permissions));

			const response = await GET(request(`?source=${source}`));

			expect(response.status).toBe(403);
			expect(mocks.dbConnect).not.toHaveBeenCalled();
			expect(mocks.drizzleExecute).not.toHaveBeenCalled();
		}
	);

	it('lets a reader with payroll:read and users:read see payroll but not activity', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			userWith('users:read', 'payroll:read')
		);
		dataset.resources = { access: [], payroll: ['salary_profile'] };

		const response = await GET(request());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.sources).toEqual(['access', 'payroll']);
		expect(body.resources).toEqual(['salary_profile']);
		const activityQueries = executed.filter((sql) =>
			sql.includes('user_activity_logs')
		);
		expect(activityQueries).toEqual([]);
	});
});

describe('GET /api/audit-logs validation', () => {
	it.each([
		'?page=0',
		'?page=abc',
		'?page=1.5',
		'?limit=0',
		'?limit=101',
		'?limit=foo',
		'?source=bogus',
		'?user_id=abc',
		'?user_id=0',
		'?user_id=1.5',
		'?start_date=2026-02-30',
		'?end_date=2026-13-01',
		'?start_date=2026/01/01',
		'?start_date=2026-05-02&end_date=2026-05-01',
	])('returns 400 for %s before opening the database', async (query) => {
		mocks.getCurrentUser.mockResolvedValue(userWith('admin_audit_logs:read'));

		const response = await GET(request(query));

		expect(response.status).toBe(400);
		expect((await response.json()).success).toBe(false);
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.drizzleExecute).not.toHaveBeenCalled();
	});

	it('treats empty params as absent and uses the defaults', async () => {
		mocks.getCurrentUser.mockResolvedValue(userWith('admin_audit_logs:read'));

		const response = await GET(
			request(
				'?page=&limit=&source=&action=&resource=&user_id=&start_date=&end_date=&search='
			)
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.pagination).toEqual({
			page: 1,
			limit: 20,
			total: 0,
			totalPages: 0,
		});
	});
});

describe('GET /api/audit-logs query behavior', () => {
	it('applies indexed date ranges, escaped search, actor filters, and both activity exclusions', async () => {
		mocks.getCurrentUser.mockResolvedValue(superAdmin);
		dataset.counts = { access: 1 };

		const response = await GET(
			request(
				'?action=update&resource=users&user_id=5&start_date=2026-01-01&end_date=2026-01-31&search=100%25_off!'
			)
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.sources).toEqual(['access', 'payroll', 'activity']);
		const allSql = executed.join('\n');
		expect(allSql).toContain('al.created_at >= 2026-01-01 00:00:00');
		expect(allSql).toContain('al.created_at < 2026-02-01 00:00:00');
		expect(allSql).toContain('pal.performed_at >= 2026-01-01 00:00:00');
		expect(allSql).toContain('ual.created_at >= 2026-01-01 00:00:00');
		expect(allSql).not.toContain('DATE(');
		expect(allSql).toContain('al.action = update');
		expect(allSql).toContain('pal.action = update');
		expect(allSql).toContain('ual.action_type = update');
		expect(allSql).toContain('al.resource = users');
		expect(allSql).toContain('pal.entity_type = users');
		expect(allSql).toContain('ual.resource_type = users');
		expect(allSql).toContain('al.user_id = 5');
		expect(allSql).toContain('pal.performed_by = 5');
		expect(allSql).toContain('ual.user_id = 5');
		expect(allSql).toContain("al.username LIKE %100!%!_off!!% ESCAPE '!'");
		expect(allSql).toContain(
			"u.full_name LIKE %100!%!_off!!% ESCAPE '!' OR u.username LIKE %100!%!_off!!% ESCAPE '!'"
		);
		for (const sql of executed.filter((text) =>
			text.includes('user_activity_logs')
		)) {
			expect(sql).not.toContain('NOT LIKE');
		}
	});

	it('merges sources newest-first with deterministic tiebreak and paginates the summed total', async () => {
		mocks.getCurrentUser.mockResolvedValue(superAdmin);
		dataset.counts = { access: 2, payroll: 1, activity: 3 };
		dataset.merged = [
			{ source: 'activity', id: 33 },
			{ source: 'access', id: 12 },
		];
		dataset.loads = {
			access: [
				{
					id: 12,
					user_id: 1,
					username: 'access-actor',
					action: 'update_permissions',
					resource: 'users',
					resource_id: 2,
					old_value: null,
					new_value: null,
					description: null,
					status: null,
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-02 10:00:00',
				},
				{
					id: 11,
					user_id: 1,
					username: 'not-on-page',
					action: 'delete',
					resource: 'users',
					resource_id: 3,
					old_value: null,
					new_value: null,
					description: null,
					status: null,
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-01 10:00:00',
				},
			],
			activity: [
				{
					id: 31,
					user_id: 2,
					username: 'not-on-page',
					action: 'login',
					resource: 'session',
					resource_id: null,
					old_value: null,
					new_value: null,
					description: 'Signed in',
					status: 'success',
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-01 08:00:00',
				},
				{
					id: 33,
					user_id: 3,
					username: 'activity-actor',
					action: 'create',
					resource: 'leads',
					resource_id: 7,
					old_value: null,
					new_value: { lead: 7 },
					description: 'Created lead',
					status: 'success',
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-03 10:00:00',
				},
			],
		};

		const response = await GET(request('?page=2&limit=2'));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.pagination).toEqual({
			page: 2,
			limit: 2,
			total: 6,
			totalPages: 3,
		});
		expect(body.data.map((entry: { key: string }) => entry.key)).toEqual([
			'activity:33',
			'access:12',
		]);
		const mergeSql = executed.find((sql) => sql.includes('UNION ALL'));
		expect(mergeSql).toBeDefined();
		expect(mergeSql).toContain(
			'ORDER BY occurred_at DESC, source_code ASC, id DESC'
		);
		expect(mergeSql).toContain('LIMIT 2 OFFSET 2');
		expect(mergeSql).toContain('LIMIT 4');
		expect(mergeSql).toContain('FROM payroll_audit_logs pal');
		expect(mergeSql).toContain('FROM user_activity_logs ual');
		expect(mergeSql).toContain('FROM audit_logs al');
	});

	it('parses JSON per field, keeps malformed text raw, and describes payroll rows', async () => {
		mocks.getCurrentUser.mockResolvedValue(superAdmin);
		dataset.counts = { access: 1, payroll: 2, activity: 1 };
		dataset.merged = [
			{ source: 'access', id: 1 },
			{ source: 'payroll', id: 21 },
			{ source: 'payroll', id: 22 },
			{ source: 'activity', id: 3 },
		];
		dataset.loads = {
			access: [
				{
					id: 1,
					user_id: 10,
					username: 'ops',
					action: 'update_permissions',
					resource: 'users',
					resource_id: 5,
					old_value: '{bad json',
					new_value: '{"permissions":["users:read"]}',
					description: null,
					status: null,
					ip_address: '1.2.3.4',
					user_agent: 'UA',
					created_at: '2026-05-03 10:00:00',
				},
			],
			payroll: [
				{
					id: 21,
					user_id: 20,
					username: 'Pay Admin',
					action: 'update',
					resource: 'salary_profile',
					resource_id: 9,
					old_value: '{"net":1}',
					new_value: 'not json payroll',
					remarks: 'Corrected slip',
					month: 5,
					year: 2026,
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-02 09:00:00',
				},
				{
					id: 22,
					user_id: 21,
					username: 'Payroll Admin',
					action: 'finalize',
					resource: 'payroll_run',
					resource_id: 4,
					old_value: null,
					new_value: null,
					remarks: '',
					month: 4,
					year: 2026,
					ip_address: null,
					user_agent: null,
					created_at: '2026-05-01 09:00:00',
				},
			],
			activity: [
				{
					id: 3,
					user_id: 30,
					username: 'Employee',
					action: 'login',
					resource: 'session',
					resource_id: null,
					old_value: null,
					new_value: '{broken activity',
					description: 'Signed in',
					status: 'success',
					ip_address: '5.6.7.8',
					user_agent: 'Browser',
					created_at: '2026-05-01 08:00:00',
				},
			],
		};

		const response = await GET(request());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.pagination.total).toBe(4);
		const [access, payroll, payrollPeriod, activity] = body.data;

		expect(access).toMatchObject({
			key: 'access:1',
			old_value: '{bad json',
			new_value: { permissions: ['users:read'] },
			description: null,
			status: null,
			created_at: '2026-05-03 10:00:00',
		});
		expect(payroll).toMatchObject({
			key: 'payroll:21',
			username: 'Pay Admin',
			resource: 'salary_profile',
			resource_id: 9,
			old_value: { net: 1 },
			new_value: 'not json payroll',
			description: 'Corrected slip',
			status: null,
			ip_address: null,
			created_at: '2026-05-02 09:00:00',
		});
		expect(payrollPeriod.description).toBe('2026-04');
		expect(activity).toMatchObject({
			key: 'activity:3',
			username: 'Employee',
			resource: 'session',
			old_value: null,
			new_value: '{broken activity',
			description: 'Signed in',
			status: 'success',
			created_at: '2026-05-01 08:00:00',
		});
	});

	it('releases the pooled connection after a successful read', async () => {
		mocks.getCurrentUser.mockResolvedValue(userWith('users:read'));

		const response = await GET(request());

		expect(response.status).toBe(200);
		expect(mocks.dbConnect).toHaveBeenCalledTimes(1);
		expect(mocks.release).toHaveBeenCalledTimes(1);
	});

	it('returns 500 without DB error text and releases the connection when a query fails', async () => {
		mocks.getCurrentUser.mockResolvedValue(superAdmin);
		mocks.drizzleExecute.mockRejectedValueOnce(
			new Error('secret payroll_audit_logs failure')
		);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		const response = await GET(request());
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			success: false,
			error: 'Failed to fetch audit logs',
		});
		expect(JSON.stringify(body)).not.toContain('secret');
		expect(mocks.release).toHaveBeenCalledTimes(1);
		errorSpy.mockRestore();
	});

	it('exports only GET and no POST handler', () => {
		expect(Object.keys(route).sort()).toEqual(['GET']);
	});
});
