import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as ApiPermissions from '@/utils/api-permissions';

const mockQuery = vi.fn();
const mockExecute = vi.fn();
const mockBeginTransaction = vi.fn().mockResolvedValue(undefined);
const mockCommit = vi.fn().mockResolvedValue(undefined);
const mockRollback = vi.fn().mockResolvedValue(undefined);
const mockRelease = vi.fn();
const mockInvalidateUserCache = vi.fn();

vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn().mockResolvedValue({
		query: mockQuery,
		execute: mockExecute,
		beginTransaction: mockBeginTransaction,
		commit: mockCommit,
		rollback: mockRollback,
		release: mockRelease,
	}),
}));

let currentMockUser: Record<string, unknown> | null = null;

vi.mock('@/utils/api-permissions', async (importOriginal) => {
	const actual = await importOriginal<typeof ApiPermissions>();
	return {
		...actual,
		ensurePermission: vi.fn().mockImplementation(async () => {
			if (!currentMockUser) {
				return new Response(
					JSON.stringify({ success: false, error: 'Unauthorized' }),
					{ status: 401 }
				);
			}
			return { authorized: true, user: currentMockUser };
		}),
		invalidateUserCache: mockInvalidateUserCache,
	};
});

// Preload after mocks initialize, keeping cold compilation outside test timers.
// A static import would run before the mock variables initialize.
const { PUT } = await import('@/app/api/users/route');

type JsonObject = Record<string, unknown>;

function managerUser(): Record<string, unknown> {
	return {
		id: 10,
		username: 'manager',
		is_super_admin: false,
		role_id: 2,
		role: { id: 2, hierarchy: 50 },
		merged_permissions: [
			'users:read',
			'users:update',
			'leads:read',
			'leads:create',
		],
		field_permissions: {
			modules: {
				leads: { enabled: true, crud: { read: true, create: true } },
			},
		},
	};
}

function targetRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 20,
		is_super_admin: 0,
		role_id: 3,
		role_hierarchy: 20,
		permissions: JSON.stringify(['leads:read']),
		field_permissions: JSON.stringify({
			modules: { leads: { enabled: true, crud: { read: true } } },
		}),
		...overrides,
	};
}

function queueSelect(row: Record<string, unknown>) {
	mockQuery.mockResolvedValueOnce([[row], []]);
}

function queueWrite() {
	mockQuery.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
}

function editorBody({
	beforePermissions,
	beforeFieldPermissions,
	afterPermissions,
	afterFieldPermissions,
}: {
	beforePermissions: string[] | null;
	beforeFieldPermissions: JsonObject | null;
	afterPermissions: string[];
	afterFieldPermissions: JsonObject;
}) {
	return {
		id: 20,
		permission_edit: {
			before: {
				permissions: beforePermissions,
				field_permissions: beforeFieldPermissions,
			},
			after: {
				permissions: afterPermissions,
				field_permissions: afterFieldPermissions,
			},
		},
	};
}

async function putUsers(body: unknown) {
	const req = new Request('http://localhost/api/users', {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	return PUT(req);
}

function sqlOf(call: unknown[]): string {
	const options = call[0] as { sql?: unknown } | undefined;
	return String(options?.sql ?? '');
}

function findQuery(fragment: string): unknown[] | undefined {
	return mockQuery.mock.calls.find((call) => sqlOf(call).includes(fragment));
}

describe('PUT /api/users permission_edit', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockQuery.mockReset();
		currentMockUser = null;
	});

	it('saves only grants, retains unknown values, and audits the persisted snapshots atomically', async () => {
		currentMockUser = managerUser();

		const currentPermissions = ['finance:delete', 'leads:read'];
		const currentFieldPermissions = {
			modules: {
				leads: { enabled: true, crud: { read: true } },
				finance: { enabled: true, crud: { delete: true } },
			},
			projectScopes: { projects: { read: 'all' } },
		};
		const afterPermissions = ['finance:delete', 'leads:read', 'leads:create'];
		const afterFieldPermissions = {
			modules: {
				leads: { enabled: true, crud: { read: true, create: true } },
				finance: { enabled: true, crud: { delete: true } },
			},
			projectScopes: { projects: { read: 'all' } },
		};

		queueSelect(
			targetRow({
				permissions: JSON.stringify(currentPermissions),
				field_permissions: JSON.stringify(currentFieldPermissions),
			})
		);
		queueWrite(); // UPDATE users
		queueSelect({
			permissions: JSON.stringify(afterPermissions),
			field_permissions: JSON.stringify(afterFieldPermissions),
		});
		queueWrite(); // INSERT audit_logs

		const res = await putUsers(
			editorBody({
				beforePermissions: currentPermissions,
				beforeFieldPermissions: currentFieldPermissions,
				afterPermissions,
				afterFieldPermissions,
			})
		);

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.success).toBe(true);
		expect(json.data.permissions).toEqual(afterPermissions);
		expect(json.data.field_permissions).toEqual(afterFieldPermissions);

		const lockQuery = mockQuery.mock.calls[0];
		expect(sqlOf(lockQuery)).toContain('FOR UPDATE');

		const updateQuery = findQuery('UPDATE users');
		expect(updateQuery).toBeDefined();
		expect(sqlOf(updateQuery!)).toContain('permissions =');
		expect(sqlOf(updateQuery!)).toContain('field_permissions =');
		expect(sqlOf(updateQuery!)).not.toContain('full_name');

		const auditQuery = findQuery('INSERT INTO audit_logs');
		expect(auditQuery).toBeDefined();
		const auditSql = sqlOf(auditQuery!);
		expect(auditSql).toContain('update_permissions');
		expect(auditSql).toContain('user_permissions');

		const auditParams = auditQuery![1] as unknown[];
		const auditedOld = JSON.parse(String(auditParams[3]));
		const auditedNew = JSON.parse(String(auditParams[4]));
		expect(auditedOld.permissions).toEqual(currentPermissions);
		expect(auditedNew.permissions).toEqual(afterPermissions);

		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(mockRollback).not.toHaveBeenCalled();
		expect(mockInvalidateUserCache).toHaveBeenCalledWith(20);
		expect(mockCommit.mock.invocationCallOrder[0]).toBeLessThan(
			mockInvalidateUserCache.mock.invocationCallOrder[0]
		);
	});

	it('returns 409 on a stale before snapshot and writes nothing', async () => {
		currentMockUser = managerUser();
		queueSelect(targetRow({ permissions: null, field_permissions: null }));

		const res = await putUsers(
			editorBody({
				beforePermissions: [],
				beforeFieldPermissions: {},
				afterPermissions: ['leads:read'],
				afterFieldPermissions: {
					modules: { leads: { enabled: true, crud: { read: true } } },
				},
			})
		);

		expect(res.status).toBe(409);
		const json = await res.json();
		expect(json.error).toContain('changed by another request');
		expect(findQuery('UPDATE users')).toBeUndefined();
		expect(findQuery('INSERT INTO audit_logs')).toBeUndefined();
		expect(mockQuery).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockInvalidateUserCache).not.toHaveBeenCalled();
	});

	it('rejects a newly enabled nested action the caller lacks, even when omitted from the flat array', async () => {
		currentMockUser = {
			id: 10,
			username: 'manager',
			is_super_admin: false,
			role: { id: 2, hierarchy: 50 },
			merged_permissions: ['users:read', 'users:update', 'leads:read'],
			field_permissions: {
				modules: {
					leads: { enabled: true, crud: { read: true } },
				},
			},
		};
		const currentFieldPermissions = {
			modules: { leads: { enabled: true, crud: { read: true } } },
		};
		queueSelect(
			targetRow({
				permissions: JSON.stringify(['leads:read']),
				field_permissions: JSON.stringify(currentFieldPermissions),
			})
		);

		const res = await putUsers(
			editorBody({
				beforePermissions: ['leads:read'],
				beforeFieldPermissions: currentFieldPermissions,
				afterPermissions: ['leads:read'],
				afterFieldPermissions: {
					modules: {
						leads: {
							enabled: true,
							crud: { read: true, delete: true },
						},
					},
				},
			})
		);

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(json.error).toContain('leads:delete');
		expect(findQuery('UPDATE users')).toBeUndefined();
		expect(mockQuery).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockInvalidateUserCache).not.toHaveBeenCalled();
	});

	it('rejects a newly granted flat permission the caller lacks', async () => {
		currentMockUser = managerUser();
		queueSelect(
			targetRow({
				permissions: JSON.stringify([]),
				field_permissions: JSON.stringify({}),
			})
		);

		const res = await putUsers(
			editorBody({
				beforePermissions: [],
				beforeFieldPermissions: {},
				afterPermissions: ['finance:delete'],
				afterFieldPermissions: {
					modules: {
						finance: { enabled: true, crud: { delete: true } },
					},
				},
			})
		);

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(json.error).toContain('finance:delete');
		expect(findQuery('UPDATE users')).toBeUndefined();
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockInvalidateUserCache).not.toHaveBeenCalled();
	});

	it('rejects a section-only change to an enabled module the caller does not possess', async () => {
		currentMockUser = managerUser();
		const currentFieldPermissions = {
			modules: {
				leads: { enabled: true, crud: { read: true } },
				finance: {
					enabled: true,
					crud: { delete: true },
					sections: {
						ledger: { enabled: true, fields: {} },
					},
				},
			},
		};
		queueSelect(
			targetRow({
				permissions: JSON.stringify(['leads:read']),
				field_permissions: JSON.stringify(currentFieldPermissions),
			})
		);

		const res = await putUsers(
			editorBody({
				beforePermissions: ['leads:read'],
				beforeFieldPermissions: currentFieldPermissions,
				afterPermissions: ['leads:read'],
				afterFieldPermissions: {
					modules: {
						leads: { enabled: true, crud: { read: true } },
						finance: {
							enabled: true,
							crud: { delete: true },
							sections: {
								ledger: {
									enabled: true,
									fields: {
										amount: { permission: 'view' },
									},
								},
							},
						},
					},
				},
			})
		);

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(json.error).toContain('finance');
		expect(findQuery('UPDATE users')).toBeUndefined();
		expect(mockQuery).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockInvalidateUserCache).not.toHaveBeenCalled();
	});

	it('does not require re-granting a nested action already granted directly to the target', async () => {
		currentMockUser = {
			id: 10,
			username: 'manager',
			is_super_admin: false,
			role: { id: 2, hierarchy: 50 },
			merged_permissions: ['users:read', 'users:update', 'leads:read'],
			field_permissions: {
				modules: {
					leads: { enabled: true, crud: { read: true } },
				},
			},
		};
		const currentPermissions = ['leads:delete', 'leads:read'];
		const currentFieldPermissions = {
			modules: { leads: { enabled: true, crud: { read: true } } },
		};
		const afterFieldPermissions = {
			modules: {
				leads: { enabled: true, crud: { read: true, delete: true } },
			},
		};

		queueSelect(
			targetRow({
				permissions: JSON.stringify(currentPermissions),
				field_permissions: JSON.stringify(currentFieldPermissions),
			})
		);
		queueWrite(); // UPDATE users
		queueSelect({
			permissions: JSON.stringify(currentPermissions),
			field_permissions: JSON.stringify(afterFieldPermissions),
		});
		queueWrite(); // INSERT audit_logs

		const res = await putUsers(
			editorBody({
				beforePermissions: currentPermissions,
				beforeFieldPermissions: currentFieldPermissions,
				afterPermissions: currentPermissions,
				afterFieldPermissions,
			})
		);

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.data.field_permissions).toEqual(afterFieldPermissions);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(mockRollback).not.toHaveBeenCalled();
	});

	it('rejects a changed project scope without the matching actor project grant', async () => {
		currentMockUser = managerUser();
		queueSelect(
			targetRow({
				permissions: JSON.stringify(['leads:read']),
				field_permissions: JSON.stringify({}),
			})
		);

		const res = await putUsers(
			editorBody({
				beforePermissions: ['leads:read'],
				beforeFieldPermissions: {},
				afterPermissions: ['leads:read'],
				afterFieldPermissions: {
					projectScopes: { projects: { read: 'all' } },
				},
			})
		);

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(json.error).toContain('projects:read');
		expect(findQuery('UPDATE users')).toBeUndefined();
		expect(mockQuery).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockInvalidateUserCache).not.toHaveBeenCalled();
	});
});
