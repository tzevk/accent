import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockRelease: vi.fn(),
	mockDbConnect: vi.fn(),
	mockGetCurrentUser: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.mockDbConnect }));
vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.mockGetCurrentUser,
}));

const { GET } = await import('@/app/api/projects/[id]/init-data/route');

const EXTERNAL_USER = {
	id: 46,
	username: 'external.person',
	full_name: 'External Person',
	email: 'external@example.com',
	department: 'Site',
	status: 'active',
	is_super_admin: 0,
	employee_id: null,
	vendor_id: 7,
	account_type: 'vendor',
	role_id: null,
	employee_name: null,
	employee_code: null,
	employee_department: null,
	employee_position: null,
	vendor_name: 'Acme Staffing',
	member_kind: 'external',
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.mockGetCurrentUser.mockResolvedValue({ id: 99 });
	mocks.mockDbConnect.mockResolvedValue({
		execute: mocks.mockExecute,
		release: mocks.mockRelease,
	});
	mocks.mockExecute.mockImplementation(async (sql: string) => {
		if (sql.includes('FROM users u')) return [[EXTERNAL_USER], []];
		if (sql.includes('FROM vendors')) {
			return [[{ id: 7, vendor_name: 'Acme Staffing' }], []];
		}
		return [[], []];
	});
});

describe('GET /api/projects/[id]/init-data team candidates', () => {
	it('returns only active non-deleted users and marks live vendor accounts external', async () => {
		const response = await GET(
			new Request('http://localhost/api/projects/10/init-data')
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.users).toEqual([
			expect.objectContaining({
				id: 46,
				vendor_id: 7,
				vendor_name: 'Acme Staffing',
				member_kind: 'external',
			}),
		]);
		const usersSql = String(
			mocks.mockExecute.mock.calls.find(([sql]) =>
				String(sql).includes('FROM users u')
			)?.[0]
		);
		expect(usersSql).toContain('e.isDelete = 0');
		expect(usersSql).toContain('v.isDelete = 0');
		expect(usersSql).toContain('u.is_active = 1');
		expect(usersSql).toContain('u.isDelete = 0');
		expect(usersSql).toContain("u.status IS NULL OR u.status = 'active'");
		expect(usersSql).toContain("WHEN u.account_type = 'vendor'");
		expect(usersSql).toContain('u.employee_id IS NULL');
	});

	it('requires a session before reading candidates', async () => {
		mocks.mockGetCurrentUser.mockResolvedValue(null);

		const response = await GET(
			new Request('http://localhost/api/projects/10/init-data')
		);

		expect(response.status).toBe(401);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});
});
