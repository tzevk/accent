import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiPermissionsModule from '@/utils/api-permissions';
import type * as RbacModule from '@/utils/rbac';

const { mockExecute, mockRelease } = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockRelease: vi.fn(),
}));

const currentUser = {
	id: 1,
	username: 'admin',
	is_super_admin: 1,
	merged_permissions: ['users:read'],
};

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn().mockResolvedValue({
		execute: mockExecute,
		release: mockRelease,
	}),
}));

vi.mock('@/utils/api-permissions', async (importOriginal) => {
	const actual = await importOriginal<typeof ApiPermissionsModule>();
	return {
		...actual,
		getCurrentUser: vi.fn().mockResolvedValue(currentUser),
		ensurePermission: vi
			.fn()
			.mockResolvedValue({ authorized: true, user: currentUser }),
	};
});

vi.mock('@/utils/rbac', async (importOriginal) => {
	const actual = await importOriginal<typeof RbacModule>();
	return {
		...actual,
		hasPermission: vi.fn().mockReturnValue(true),
	};
});

const { GET: usersGET } = await import('@/app/api/users/route');
const { GET: listGET } = await import('@/app/api/users/list/route');

const VENDOR_ROW = {
	id: 46,
	username: 'external.person',
	email: 'external@example.com',
	full_name: 'External Person',
	account_type: 'vendor',
	vendor_id: 7,
	vendor_name: 'Acme Staffing',
	member_kind: 'external',
};

function expectVendorCandidateProjection(sql: unknown): void {
	const text = String(sql).replace(/\s+/g, ' ').trim();
	expect(text).toContain('v.vendor_name');
	expect(text).toContain(
		'LEFT JOIN vendors v ON u.vendor_id = v.id AND v.isDelete = 0'
	);
	expect(text).toContain(
		"WHEN u.account_type = 'vendor' AND u.vendor_id IS NOT NULL AND v.id IS NOT NULL AND u.employee_id IS NULL THEN 'external' ELSE 'employee' END AS member_kind"
	);
}

describe('user list vendor candidate fields', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
	});

	it('GET /api/users joins the live vendor and exposes vendor_name and member_kind', async () => {
		mockExecute
			.mockResolvedValueOnce([[VENDOR_ROW]])
			.mockResolvedValueOnce([[{ total: 1 }]]);

		const response = await usersGET(
			new Request('http://localhost/api/users?limit=10000')
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data[0]).toMatchObject({
			id: 46,
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			member_kind: 'external',
		});
		expect(body.pagination).toMatchObject({ total: 1, page: 1 });
		expectVendorCandidateProjection(mockExecute.mock.calls[0][0]);
	});

	it('GET /api/users/list joins the live vendor and exposes vendor_name and member_kind', async () => {
		mockExecute
			.mockResolvedValueOnce([[VENDOR_ROW]])
			.mockResolvedValueOnce([[{ total: 1 }]])
			.mockResolvedValueOnce([
				[{ total: 1, active: 1, inactive: 0, admins: 0 }],
			]);

		const response = await listGET(
			new Request('http://localhost/api/users/list')
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data[0]).toMatchObject({
			id: 46,
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			member_kind: 'external',
		});
		expect(body.pagination).toMatchObject({ totalRecords: 1, current: 1 });
		expect(body.stats).toMatchObject({
			total: 1,
			active: 1,
			inactive: 0,
			admins: 0,
		});
		expectVendorCandidateProjection(mockExecute.mock.calls[0][0]);
	});
});
