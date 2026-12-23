import { describe, it, expect, vi, beforeEach } from 'vitest';
const mockExecute = vi.fn();
const mockDbConnect = vi.fn().mockResolvedValue({
	execute: mockExecute,
	release: vi.fn(),
	end: vi.fn(),
});

vi.mock('@/utils/database', () => ({ dbConnect: mockDbConnect }));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: vi.fn().mockResolvedValue({
		authorized: true,
		user: { id: 1, is_super_admin: true },
	}),
	RESOURCES: { USERS: 'users' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
	},
	getCurrentUser: vi.fn().mockResolvedValue({ id: 1, is_super_admin: true }),
	invalidateUserCache: vi.fn(),
	canModifyTargetUser: vi.fn().mockReturnValue({ allowed: true }),
	validateUserGrants: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('@/utils/rbac', () => ({
	hasPermission: vi.fn().mockReturnValue(true),
}));

const { DELETE: routeDELETE, PUT: routePUT } =
	await import('@/app/api/users/route');
const { DELETE: idDELETE } = await import('@/app/api/users/[id]/route');
const { GET: listGET } = await import('@/app/api/users/list/route');

type CreateRequestOpts = { url?: string; method?: string; body?: unknown };
type MockRequest = {
	url: string;
	method: string;
	headers: Headers;
	json?: () => Promise<unknown>;
};
type MockCall = unknown[];

function createRequest(opts: CreateRequestOpts = {}) {
	const req: MockRequest = {
		url: opts.url || 'http://localhost/api/users',
		method: opts.method || 'GET',
		headers: new Headers(),
	};
	if (opts.body) req.json = vi.fn().mockResolvedValue(opts.body);
	return req;
}

describe('Users — soft delete', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('route.js DELETE uses UPDATE SET isDelete = 1', async () => {
		mockExecute
			.mockResolvedValueOnce([[{ id: '1' }]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);
		const r = await routeDELETE(
			createRequest({
				method: 'DELETE',
				url: 'http://localhost/api/users?id=1',
			})
		);
		const json = await r.json();
		expect(json.success).toBe(true);
		const sql = mockExecute.mock.calls[1][0] as string;
		expect(sql).toContain('SET isDelete = 1');
		expect(sql).not.toContain('DELETE FROM');
	});

	it('route.js DELETE invalidates the cached user', async () => {
		const invalidateUserCache = (await import('@/utils/api-permissions'))
			.invalidateUserCache as ReturnType<typeof vi.fn>;
		mockExecute
			.mockResolvedValueOnce([[{ id: '1' }]])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);
		await routeDELETE(
			createRequest({
				method: 'DELETE',
				url: 'http://localhost/api/users?id=1',
			})
		);
		expect(invalidateUserCache).toHaveBeenCalledWith('1');
	});

	it('route.js PUT invalidates the cached user after a permission update', async () => {
		const invalidateUserCache = (await import('@/utils/api-permissions'))
			.invalidateUserCache as ReturnType<typeof vi.fn>;
		mockExecute
			.mockResolvedValueOnce([[{ id: '1' }]]) // existing user
			.mockResolvedValueOnce([[]]) // duplicate check
			.mockResolvedValueOnce([{ affectedRows: 1 }]) // UPDATE
			.mockResolvedValueOnce([[{ id: '1', username: 'test' }]]); // fetch
		const r = await routePUT(
			createRequest({
				method: 'PUT',
				body: {
					id: '1',
					username: 'test',
					permissions: ['leads:read'],
					field_permissions: { modules: {} },
				},
			})
		);
		const json = await r.json();
		expect(json.success).toBe(true);
		expect(invalidateUserCache).toHaveBeenCalledWith('1');
	});

	it('saves a vendor name when another user also has a blank email', async () => {
		const other = { id: 2, username: 'other', email: '' };
		mockExecute
			.mockResolvedValueOnce([
				[{ id: 1, account_type: 'vendor', vendor_id: 8 }],
			])
			.mockImplementationOnce(async (_sql: string, params: unknown[]) => [
				params.includes(other.username) || params.includes(other.email)
					? [other]
					: [],
			])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([[{ id: 1, full_name: 'Sam Rao' }]]);

		const response = await routePUT(
			createRequest({
				method: 'PUT',
				body: {
					id: 1,
					username: 'sam',
					email: '',
					full_name: 'Sam Rao',
					department: 'Vendor',
					status: 'active',
					role_id: null,
				},
			})
		);
		expect(response.status).toBe(200);
		expect((await response.json()).data.full_name).toBe('Sam Rao');
	});

	it('route.js PUT saves a blank email as NULL without matching other empty emails', async () => {
		mockExecute.mockImplementation((sql: string) => {
			if (sql.includes('SELECT u.id')) return Promise.resolve([[{ id: '1' }]]);
			if (sql.includes('SELECT id FROM users WHERE'))
				return Promise.resolve([[{ id: '2' }]]);
			if (sql.includes('UPDATE users SET'))
				return Promise.resolve([{ affectedRows: 1 }]);
			return Promise.resolve([[{ id: '1', email: null }]]);
		});

		const r = await routePUT(
			createRequest({
				method: 'PUT',
				body: { id: '1', email: '', full_name: 'Acme Vendor' },
			})
		);
		const json = await r.json();
		expect(json.success).toBe(true);

		const duplicateCall = mockExecute.mock.calls.find((c: MockCall) =>
			(c[0] as string).includes('SELECT id FROM users WHERE')
		);
		expect(duplicateCall).toBeUndefined();

		const updateCall = mockExecute.mock.calls.find((c: MockCall) =>
			(c[0] as string).includes('UPDATE users SET')
		);
		expect(updateCall?.[0]).toContain('email = ?');
		expect(updateCall?.[1]).toContain(null);
	});

	it('route.js PUT still rejects a genuine email conflict', async () => {
		mockExecute
			.mockResolvedValueOnce([[{ id: '1' }]])
			.mockResolvedValueOnce([[{ id: '2' }]]);
		const r = await routePUT(
			createRequest({
				method: 'PUT',
				body: { id: '1', email: 'taken@example.com' },
			})
		);
		expect(r.status).toBe(409);
		const json = await r.json();
		expect(json.error).toBe('Username or email already in use');
		const [sql, params] = mockExecute.mock.calls[1];
		expect(sql).toContain('email = ?');
		expect(sql).toContain('id != ?');
		expect(sql).toContain('isDelete = 0');
		expect(params).toEqual(['taken@example.com', '1']);
	});

	it('route.js PUT still rejects a genuine username conflict', async () => {
		mockExecute
			.mockResolvedValueOnce([[{ id: '1' }]])
			.mockResolvedValueOnce([[{ id: '2' }]]);
		const r = await routePUT(
			createRequest({
				method: 'PUT',
				body: { id: '1', username: 'taken' },
			})
		);
		expect(r.status).toBe(409);
		const [sql, params] = mockExecute.mock.calls[1];
		expect(sql).toContain('username = ?');
		expect(sql).not.toContain('email = ?');
		expect(params).toEqual(['taken', '1']);
	});

	it('[id]/route.js DELETE uses UPDATE SET isDelete = 1', async () => {
		mockExecute.mockImplementation((sql: string) => {
			if (sql.includes('UPDATE users SET isDelete'))
				return Promise.resolve([{ affectedRows: 1 }]);
			return Promise.resolve([[{ id: 1, is_super_admin: false }]]);
		});
		const r = await idDELETE(createRequest({ method: 'DELETE' }), {
			params: Promise.resolve({ id: '1' }),
		});
		const json = await r.json();
		expect(json.success).toBe(true);
		const deleteSql = mockExecute.mock.calls.find((c: MockCall) =>
			(c[0] as string).includes('isDelete = 1')
		)?.[0];
		expect(deleteSql).toBeTruthy();
	});

	it('[id]/route.js DELETE invalidates the cached user', async () => {
		const invalidateUserCache = (await import('@/utils/api-permissions'))
			.invalidateUserCache as ReturnType<typeof vi.fn>;
		mockExecute.mockImplementation((sql: string) => {
			if (sql.includes('UPDATE users SET isDelete'))
				return Promise.resolve([{ affectedRows: 1 }]);
			return Promise.resolve([[{ id: 1, is_super_admin: false }]]);
		});
		await idDELETE(createRequest({ method: 'DELETE' }), {
			params: Promise.resolve({ id: '1' }),
		});
		expect(invalidateUserCache).toHaveBeenCalledWith('1');
	});

	it('list/route.js filters by isDelete = 0 on all queries', async () => {
		mockExecute.mockImplementation((sql: string) => {
			if (sql.includes('COUNT')) return Promise.resolve([[{ total: 0 }]]);
			if (sql.includes('SUM'))
				return Promise.resolve([
					[{ total: 0, active: 0, inactive: 0, admins: 0 }],
				]);
			return Promise.resolve([[]]);
		});
		await listGET(createRequest({ url: 'http://localhost/api/users/list' }));
		const sqls = mockExecute.mock.calls.map((c: MockCall) => c[0]).join(' ');
		expect(sqls).toContain('isDelete = 0');
		const count = (sqls.match(/isDelete = 0/g) || []).length;
		expect(count).toBeGreaterThanOrEqual(3);
	});
});
