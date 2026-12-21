import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectRightsModule from '@/lib/project-rights';
import type {
	ProjectRights,
	ResolveProjectRightsInput,
} from '@/lib/project-rights/policy';

const mockExecute = vi.fn();
const mockQuery = vi.fn();
const mockBeginTransaction = vi.fn();
const mockCommit = vi.fn();
const mockRollback = vi.fn();
const mockRelease = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockGetTableColumns = vi.fn();
const mockLogActivity = vi.fn();
const { mockLoadLeadPolicy } = vi.hoisted(() => ({
	mockLoadLeadPolicy: vi.fn(),
}));

const mockDb = {
	execute: mockExecute,
	query: mockQuery,
	beginTransaction: mockBeginTransaction,
	commit: mockCommit,
	rollback: mockRollback,
	release: mockRelease,
};

vi.mock('@/utils/database', () => ({
	dbConnect: mockDbConnect,
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mockGetCurrentUser,
}));

vi.mock('@/utils/schema-cache', () => ({
	getTableColumns: mockGetTableColumns,
}));

vi.mock('@/utils/activity-logger', () => ({
	logActivity: mockLogActivity,
}));

// The stored policy is exercised by the admin route and the loader's own
// tests; here the loader seam returns the default so the DB double can stay
// focused on the team row.
vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

// Policy decisions stay real; only the lead-designation authority can be
// narrowed for the refusal test, mirroring a policy that separates the two.
let rightsOverride: ((rights: ProjectRights) => ProjectRights) | null = null;

vi.mock('@/lib/project-rights/policy', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/lib/project-rights/policy')>();
	return {
		...actual,
		resolveProjectRights: (input: ResolveProjectRightsInput) => {
			const rights = actual.resolveProjectRights(input);
			return rightsOverride ? rightsOverride(rights) : rights;
		},
	};
});

const { POST } = await import('@/app/api/projects/[id]/team/route');

const STORED_TEAM = [
	{
		id: 42,
		employee_id: 'E42',
		name: 'Member',
		email: 'member@example.com',
		role: 'Team Member',
	},
	{
		id: 43,
		employee_id: 'E43',
		name: 'Lead',
		email: 'lead@example.com',
		role: 'Project Lead',
	},
];

const TARGET_LOOKUP_FIELDS = [
	'user_id',
	'username',
	'full_name',
	'email',
	'department',
	'employee_id',
	'vendor_id',
	'account_type',
	'is_active',
	'status',
	'user_is_deleted',
	'vendor_row_id',
	'vendor_name',
	'vendor_is_deleted',
	'employee_row_id',
	'employee_code',
	'first_name',
	'last_name',
	'employee_department',
	'employee_position',
] as const;

function mockTargetLookup(row: Record<string, unknown> | null) {
	const values = row
		? TARGET_LOOKUP_FIELDS.map((field) =>
				Object.prototype.hasOwnProperty.call(row, field) ? row[field] : null
			)
		: [];
	mockQuery.mockResolvedValueOnce([[values], []]);
}

const INTERNAL_ROW = {
	user_id: 44,
	username: 'newcomer',
	full_name: 'Newcomer',
	email: 'newcomer@example.com',
	department: 'Engineering',
	employee_id: 44,
	vendor_id: null,
	account_type: 'employee',
	is_active: 1,
	status: 'active',
	user_is_deleted: 0,
	vendor_row_id: null,
	vendor_name: null,
	vendor_is_deleted: null,
	employee_row_id: 44,
	employee_code: 'E44',
	first_name: 'New',
	last_name: 'Comer',
	employee_department: 'Engineering',
	employee_position: 'Engineer',
};

const project = {
	id: 10,
	project_id: 'PRJ-10',
	project_code: 'CODE-10',
	name: 'Alpha Project',
	status: 'Ongoing',
	project_team: JSON.stringify(STORED_TEAM),
};

const assignManager = {
	id: 99,
	email: 'assigner@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:assign'],
	field_permissions: { projectScopes: { projects: { assign: 'all' } } },
};

const updateOnly = {
	id: 42,
	email: 'member@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: ['projects:update'],
	field_permissions: { projectScopes: { projects: { update: 'assigned' } } },
};

function request(body: unknown): Request {
	return new Request('http://localhost/api/projects/PRJ-10/team', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

function params(id = 'PRJ-10') {
	return { params: Promise.resolve({ id }) };
}

function mockStoredTeam(team: unknown = STORED_TEAM) {
	mockExecute
		.mockResolvedValueOnce([[project], []])
		.mockResolvedValueOnce([[{ project_team: JSON.stringify(team) }], []])
		.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
}

describe('POST /api/projects/[id]/team', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
		mockQuery.mockReset();
		rightsOverride = null;
		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(assignManager);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockBeginTransaction.mockResolvedValue(undefined);
		mockCommit.mockResolvedValue(undefined);
		mockRollback.mockResolvedValue(undefined);
		mockLogActivity.mockResolvedValue(undefined);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValueOnce(null);

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 44, email: 'new@example.com', name: 'New' },
			}),
			params()
		);

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('lets an assign-only manager add a member and returns fresh rights', async () => {
		mockStoredTeam();
		mockTargetLookup(INTERNAL_ROW);

		const response = await POST(
			request({
				operation: 'add_member',
				member: {
					id: 44,
					employee_id: 'E44',
					name: 'Newcomer',
					email: 'newcomer@example.com',
					role: 'Engineer',
				},
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.data.project_team).toHaveLength(3);
		expect(body.data.project_team[2]).toMatchObject({
			id: 44,
			user_id: 44,
			member_kind: 'employee',
			employee_id: 44,
			role: 'Engineer',
		});
		expect(body.data.rights.canManageTeam).toBe(true);
		expect(body.data.rights.sections.project_team.read).toBe(true);

		expect(mockBeginTransaction).toHaveBeenCalledTimes(1);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(mockRollback).not.toHaveBeenCalled();

		const updateCall = mockExecute.mock.calls[2];
		expect(updateCall[0]).toBe(
			'UPDATE projects SET project_team = ? WHERE id = ? AND isDelete = 0'
		);
		expect(updateCall[1][1]).toBe(10);
		expect(JSON.parse(updateCall[1][0])).toHaveLength(3);

		expect(mockLogActivity).toHaveBeenCalledTimes(1);
		const logged = mockLogActivity.mock.calls[0][0];
		expect(logged).toMatchObject({
			userId: 99,
			actionType: 'update',
			resourceType: 'project',
			resourceId: '10',
		});
		expect(logged.details).toMatchObject({
			operation: 'add_member',
			before: STORED_TEAM,
		});
		expect(logged.details.after).toHaveLength(3);
		expect(logged.details.member).toMatchObject({ id: 44 });
		expect(logged.request).toBeDefined();
	});

	it('refuses a manager whose authority was revoked before the row lock', async () => {
		// A is lead in the row the access helper read. B removes A and commits
		// before A's request locks; the locked team no longer contains A.
		const lead = {
			...assignManager,
			id: 43,
			email: 'lead@example.com',
			merged_permissions: [],
			field_permissions: {},
		};
		mockGetCurrentUser.mockResolvedValue(lead);
		mockExecute.mockResolvedValueOnce([[project], []]).mockResolvedValueOnce([
			[
				{
					project_team: JSON.stringify([
						{
							id: 42,
							email: 'member@example.com',
							role: 'Team Member',
						},
					]),
				},
			],
			[],
		]);

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 44, email: 'new@example.com', name: 'New' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.error).toBe(
			'You do not have permission to access this project'
		);
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses a project-team write for an update-only user', async () => {
		mockGetCurrentUser.mockResolvedValue(updateOnly);
		mockExecute.mockResolvedValueOnce([[project], []]);

		const response = await POST(
			request({ operation: 'remove_member', memberId: 43 }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockBeginTransaction).not.toHaveBeenCalled();
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it.each([
		['missing operation', {}],
		['unknown operation', { operation: 'replace_team' }],
		['missing member', { operation: 'add_member' }],
		['missing memberId', { operation: 'remove_member' }],
		['missing role', { operation: 'update_role', memberId: 42 }],
		[
			'project content field',
			{
				operation: 'add_member',
				member: { id: 44, email: 'new@example.com' },
				values: { name: 'Injected name' },
			},
		],
	])('returns 400 for %s', async (_label, body) => {
		mockExecute.mockResolvedValueOnce([[project], []]);

		const response = await POST(request(body), params());

		expect(response.status).toBe(400);
		expect(mockBeginTransaction).not.toHaveBeenCalled();
	});

	it('returns 409 with the typed code and rolls back', async () => {
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'remove_member', memberId: 999 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('MEMBER_NOT_IN_TEAM');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		// No UPDATE statement ever ran.
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses a duplicate member', async () => {
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);
		mockTargetLookup({
			...INTERNAL_ROW,
			user_id: 42,
			employee_id: null,
			employee_row_id: null,
			employee_code: null,
			first_name: null,
			last_name: null,
			full_name: 'Member',
			email: 'member@example.com',
			department: '',
			employee_department: '',
			employee_position: '',
		});

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 42, email: 'member@example.com', name: 'Member' },
			}),
			params()
		);

		expect(response.status).toBe(409);
		expect((await response.json()).code).toBe('MEMBER_ALREADY_IN_TEAM');
	});

	it('refuses an invalid role', async () => {
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);

		const response = await POST(
			request({ operation: 'update_role', memberId: 42, role: 'manager' }),
			params()
		);

		expect(response.status).toBe(409);
		expect((await response.json()).code).toBe('INVALID_ROLE');
	});

	it('changes one role and writes only the team column', async () => {
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'update_role', memberId: 42, role: 'Designer' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team[0]).toEqual({
			...STORED_TEAM[0],
			role: 'Designer',
		});
		expect(body.data.project_team[1]).toEqual(STORED_TEAM[1]);

		const [sql, queryParams] = mockExecute.mock.calls[2];
		expect(sql).toBe(
			'UPDATE projects SET project_team = ? WHERE id = ? AND isDelete = 0'
		);
		expect(sql).not.toContain('name');
		expect(sql).not.toContain('status');
		expect(sql).not.toContain('budget');
		expect(JSON.parse(queryParams[0])).toHaveLength(2);
		expect(queryParams[1]).toBe(10);
	});

	it('refuses a lead change when lead authority is missing', async () => {
		rightsOverride = (rights) => ({
			...rights,
			canManageTeam: true,
			canChangeLeadDesignation: false,
		});
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);

		const response = await POST(
			request({ operation: 'update_role', memberId: 42, role: 'Project Lead' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('LEAD_CHANGE_NOT_ALLOWED');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	const leadUser = {
		id: 43,
		email: 'lead@example.com',
		is_super_admin: 0,
		permissions: [],
		role_permissions: [],
		merged_permissions: [],
		field_permissions: {},
	};

	it('enforces the last-lead rule for a direct request', async () => {
		mockGetCurrentUser.mockResolvedValue(leadUser);
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'remove_member', memberId: 43 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('LAST_LEAD_REQUIRES_REPLACEMENT');
		expect(body.error).toContain('at least one Project Lead');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses self-demotion of the final lead without a replacement', async () => {
		mockGetCurrentUser.mockResolvedValue(leadUser);
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'update_role', memberId: 43, role: 'Engineer' }),
			params()
		);

		expect(response.status).toBe(409);
		expect((await response.json()).code).toBe('LAST_LEAD_REQUIRES_REPLACEMENT');
	});

	it('promotes a named replacement and returns the exact lead set', async () => {
		mockGetCurrentUser.mockResolvedValue(leadUser);
		mockStoredTeam();

		const response = await POST(
			request({
				operation: 'remove_member',
				memberId: 43,
				replacementLeadId: 42,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.data.project_team).toEqual([
			{ ...STORED_TEAM[0], role: 'Project Lead' },
		]);
		expect(mockCommit).toHaveBeenCalledTimes(1);

		// The replacement is written in the same team update.
		const updateCall = mockExecute.mock.calls[2];
		expect(JSON.parse(updateCall[1][0])).toEqual([
			{ ...STORED_TEAM[0], role: 'Project Lead' },
		]);
	});

	it('refuses a replacement who is not another current member', async () => {
		mockGetCurrentUser.mockResolvedValue(leadUser);
		mockStoredTeam();

		const response = await POST(
			request({
				operation: 'remove_member',
				memberId: 43,
				replacementLeadId: 43,
			}),
			params()
		);

		expect(response.status).toBe(409);
		expect((await response.json()).code).toBe('REPLACEMENT_NOT_IN_TEAM');
	});

	it('lets explicit assign authority clear the final lead', async () => {
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'remove_member', memberId: 43 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team).toEqual([STORED_TEAM[0]]);
		expect(body.data.project_team.some((m) => m.role === 'Project Lead')).toBe(
			false
		);
	});

	it('sees the updated stored team on a second locked read', async () => {
		const twoLeads = [
			STORED_TEAM[0],
			STORED_TEAM[1],
			{
				id: 45,
				name: 'Second Lead',
				email: 'lead2@example.com',
				role: 'Project Lead',
			},
		];
		mockGetCurrentUser.mockResolvedValue(leadUser);
		mockExecute
			.mockResolvedValueOnce([
				[{ ...project, project_team: JSON.stringify(twoLeads) }],
				[],
			])
			.mockResolvedValueOnce([[{ project_team: JSON.stringify(twoLeads) }], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const first = await POST(
			request({ operation: 'remove_member', memberId: 45 }),
			params()
		);
		const firstBody = await first.json();

		expect(first.status).toBe(200);
		expect(firstBody.data.project_team).toHaveLength(2);
		expect(
			firstBody.data.project_team.filter((m) => m.role === 'Project Lead')
		).toHaveLength(1);

		// The second removal re-reads the stored team under the lock, so the
		// remaining lead is now the final one and cannot be removed bare.
		const storedAfterFirst = firstBody.data.project_team;
		mockExecute.mockReset();
		mockExecute
			.mockResolvedValueOnce([
				[
					{
						...project,
						project_team: JSON.stringify(storedAfterFirst),
					},
				],
				[],
			])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(storedAfterFirst) }],
				[],
			]);

		const second = await POST(
			request({ operation: 'remove_member', memberId: 43 }),
			params()
		);
		const secondBody = await second.json();

		expect(second.status).toBe(409);
		expect(secondBody.code).toBe('LAST_LEAD_REQUIRES_REPLACEMENT');
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('removes a member by writing only project_team and keeping history', async () => {
		mockStoredTeam();

		const response = await POST(
			request({ operation: 'remove_member', memberId: 42 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team).toEqual([STORED_TEAM[1]]);

		const writes = mockExecute.mock.calls.filter(([sql]) =>
			/^(UPDATE|INSERT|DELETE)\b/i.test(String(sql))
		);
		expect(writes).toHaveLength(1);
		expect(writes[0][0]).toBe(
			'UPDATE projects SET project_team = ? WHERE id = ? AND isDelete = 0'
		);
		// Historical assignment rows, list entries, and authorship stay as
		// reporting evidence; removal only edits the stored team.
		for (const [sql] of mockExecute.mock.calls) {
			expect(String(sql)).not.toContain('user_activity_assignments');
			expect(String(sql)).not.toContain('_list');
		}
	});
});

const EXTERNAL_ROW = {
	user_id: 46,
	username: 'external.person',
	full_name: 'External Person',
	email: 'external@example.com',
	department: 'Site',
	employee_id: null,
	account_type: 'vendor',
	is_active: 1,
	status: 'active',
	user_is_deleted: 0,
	vendor_id: 7,
	vendor_row_id: 7,
	vendor_name: 'Acme Staffing',
	vendor_is_deleted: 0,
	employee_row_id: null,
	employee_code: null,
	first_name: null,
	last_name: null,
	employee_department: null,
	employee_position: null,
};

const EXTERNAL_TEAM_MEMBER = {
	id: 46,
	user_id: 46,
	member_kind: 'external',
	employee_id: null,
	vendor_id: 7,
	vendor_name: 'Acme Staffing',
	name: 'External Person',
	email: 'external@example.com',
	role: 'Team Member',
};

function mockExternalAdd(
	row: Record<string, unknown> = EXTERNAL_ROW,
	team: unknown = STORED_TEAM
) {
	mockExecute
		.mockResolvedValueOnce([[project], []])
		.mockResolvedValueOnce([[{ project_team: JSON.stringify(team) }], []])
		.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
	mockTargetLookup(row);
}

function mockExternalRefusal(
	row: Record<string, unknown> = EXTERNAL_ROW,
	team: unknown = STORED_TEAM
) {
	mockExecute
		.mockResolvedValueOnce([[project], []])
		.mockResolvedValueOnce([[{ project_team: JSON.stringify(team) }], []]);
	mockTargetLookup(row);
}

function externalAddRequest(member: Record<string, unknown> = {}) {
	return request({
		operation: 'add_member',
		member: {
			member_kind: 'external',
			user_id: 46,
			id: 46,
			name: 'Client Snapshot',
			email: 'forged@example.com',
			employee_id: 999,
			vendor_id: 999,
			vendor_name: 'Forged Vendor',
			role: 'Team Member',
			...member,
		},
	});
}

describe('POST /api/projects/[id]/team — external team members', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockExecute.mockReset();
		mockQuery.mockReset();
		rightsOverride = null;
		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(assignManager);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockBeginTransaction.mockResolvedValue(undefined);
		mockCommit.mockResolvedValue(undefined);
		mockRollback.mockResolvedValue(undefined);
		mockLogActivity.mockResolvedValue(undefined);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	it('stores the authoritative live vendor snapshot and clears the employee reference', async () => {
		mockExternalAdd();

		const response = await POST(externalAddRequest(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.data.project_team).toHaveLength(3);
		expect(body.data.project_team[2]).toEqual({
			member_kind: 'external',
			user_id: 46,
			id: 46,
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			employee_id: null,
			account_type: 'vendor',
			name: 'External Person',
			email: 'external@example.com',
			department: 'Site',
			position: '',
			role: 'Team Member',
		});

		const lookup = mockQuery.mock.calls.find(([payload]) =>
			String(
				payload && typeof payload === 'object' && 'sql' in payload
					? payload.sql
					: payload
			)
				.toLowerCase()
				.includes('left join `vendors`')
		);
		expect(lookup).toBeDefined();
		expect(lookup?.[1]).toContain(46);
		expect(lookup?.[1]).toContain(0);
		const updateCall = mockExecute.mock.calls[2];
		expect(updateCall[0]).toBe(
			'UPDATE projects SET project_team = ? WHERE id = ? AND isDelete = 0'
		);
		expect(JSON.parse(updateCall[1][0])[2]).toMatchObject({
			member_kind: 'external',
			user_id: 46,
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			employee_id: null,
		});
		expect(mockCommit).toHaveBeenCalledTimes(1);
	});

	it.each([
		['a disabled account', { ...EXTERNAL_ROW, is_active: 0 }],
		['an inactive status account', { ...EXTERNAL_ROW, status: 'inactive' }],
		['a deleted account', { ...EXTERNAL_ROW, user_is_deleted: 1 }],
		['a non-vendor account', { ...EXTERNAL_ROW, account_type: 'employee' }],
		[
			'a vendor account with an employee link',
			{ ...EXTERNAL_ROW, employee_id: 12 },
		],
		[
			'a missing vendor row',
			{
				...EXTERNAL_ROW,
				vendor_id: null,
				vendor_row_id: null,
				vendor_name: null,
			},
		],
		['a deleted vendor row', { ...EXTERNAL_ROW, vendor_is_deleted: 1 }],
		[
			'a vendor account with no vendor name',
			{ ...EXTERNAL_ROW, vendor_name: '' },
		],
	])('refuses %s with a typed refusal and no write', async (_label, row) => {
		mockExternalRefusal(row);

		const response = await POST(externalAddRequest(), params());
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('EXTERNAL_MEMBER_NOT_ELIGIBLE');
		expect(body.error).toContain('active vendor-linked User Account');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses adding an external member as Project Lead', async () => {
		mockExternalAdd();

		const response = await POST(
			externalAddRequest({ role: 'Project Lead' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('EXTERNAL_CANNOT_BE_LEAD');
		expect(body.error).toContain('External Team Member');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses promoting a stored external member to Project Lead', async () => {
		mockStoredTeam([...STORED_TEAM, EXTERNAL_TEAM_MEMBER]);

		const response = await POST(
			request({ operation: 'update_role', memberId: 46, role: 'Project Lead' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('EXTERNAL_CANNOT_BE_LEAD');
		expect(mockRollback).toHaveBeenCalledTimes(1);
	});

	it('refuses an external member as the replacement Project Lead', async () => {
		mockStoredTeam([...STORED_TEAM, EXTERNAL_TEAM_MEMBER]);

		const response = await POST(
			request({
				operation: 'remove_member',
				memberId: 43,
				replacementLeadId: 46,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('EXTERNAL_CANNOT_BE_LEAD');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses any non-Team-Member role change for an external member', async () => {
		mockStoredTeam([...STORED_TEAM, EXTERNAL_TEAM_MEMBER]);

		const response = await POST(
			request({ operation: 'update_role', memberId: 46, role: 'Designer' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('INVALID_ROLE');
		expect(body.error).toContain('External Team Member');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('refuses a non-Team-Member role when adding an external member', async () => {
		mockExternalAdd();

		const response = await POST(
			externalAddRequest({ role: 'Designer' }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('INVALID_ROLE');
		expect(body.error).toContain('External Team Member');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('resolves an omitted external member kind from the User Account', async () => {
		mockExternalAdd();

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 46, role: 'Team Member' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team[2]).toEqual({
			member_kind: 'external',
			user_id: 46,
			id: 46,
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			employee_id: null,
			account_type: 'vendor',
			name: 'External Person',
			email: 'external@example.com',
			department: 'Site',
			position: '',
			role: 'Team Member',
		});
	});

	it('ignores a vendor account claiming employee kind to become Project Lead', async () => {
		mockExternalAdd();

		const response = await POST(
			externalAddRequest({
				member_kind: 'employee',
				vendor_id: null,
				account_type: 'employee',
				employee_id: 44,
				role: 'Project Lead',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('EXTERNAL_CANNOT_BE_LEAD');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('resolves an email-only external identity authoritatively', async () => {
		mockExternalAdd();

		const response = await POST(
			request({
				operation: 'add_member',
				member: { email: 'external@example.com', role: 'Team Member' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team[2]).toMatchObject({
			member_kind: 'external',
			user_id: 46,
			id: 46,
			vendor_id: 7,
			employee_id: null,
		});
		const lookup = mockQuery.mock.calls[0];
		expect(lookup?.[1]).toContain('external@example.com');
	});

	it.each([
		[
			'no identity',
			{ operation: 'add_member', member: { role: 'Team Member' } },
		],
		[
			'conflicting ids',
			{
				operation: 'add_member',
				member: { user_id: 46, id: 44, role: 'Team Member' },
			},
		],
		[
			'invalid id',
			{
				operation: 'add_member',
				member: { id: 'E46', role: 'Team Member' },
			},
		],
	])('fails closed for %s', async (_label, body) => {
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);

		const response = await POST(request(body), params());
		const payload = await response.json();

		expect(response.status).toBe(409);
		expect(payload.code).toBe('INVALID_MEMBER');
		expect(mockQuery).not.toHaveBeenCalled();
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('fails closed when the target User Account does not exist', async () => {
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);
		mockTargetLookup(null);

		const response = await POST(externalAddRequest(), params());
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('INVALID_MEMBER');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it.each([
		['a disabled internal account', { ...INTERNAL_ROW, is_active: 0 }],
		['an inactive internal account', { ...INTERNAL_ROW, status: 'inactive' }],
		['a deleted internal account', { ...INTERNAL_ROW, user_is_deleted: 1 }],
	])('refuses %s with a typed refusal and no write', async (_label, row) => {
		mockExecute
			.mockResolvedValueOnce([[project], []])
			.mockResolvedValueOnce([
				[{ project_team: JSON.stringify(STORED_TEAM) }],
				[],
			]);
		mockTargetLookup(row);

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 44, role: 'Engineer' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('INVALID_MEMBER');
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).startsWith('UPDATE projects')
			)
		).toBe(false);
	});

	it('stores a null Employee link when the linked Employee row is soft-deleted', async () => {
		mockStoredTeam();
		mockTargetLookup({
			...INTERNAL_ROW,
			employee_id: 44,
			employee_row_id: null,
			employee_code: null,
			first_name: null,
			last_name: null,
			full_name: 'Unlinked Person',
		});

		const response = await POST(
			request({
				operation: 'add_member',
				member: { id: 44, role: 'Team Member' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team[2]).toMatchObject({
			member_kind: 'employee',
			user_id: 44,
			id: 44,
			employee_id: null,
			employee_pk: null,
			employee_code: null,
			name: 'Unlinked Person',
		});
		const lookup = mockQuery.mock.calls.find(([payload]) => {
			const sqlText = String(
				payload && typeof payload === 'object' && 'sql' in payload
					? payload.sql
					: payload
			).toLowerCase();
			return sqlText.includes('left join `employees`');
		});
		expect(lookup).toBeDefined();
		const lookupSql = String(
			lookup?.[0] && typeof lookup[0] === 'object' && 'sql' in lookup[0]
				? lookup[0].sql
				: lookup?.[0]
		).toLowerCase();
		expect(lookupSql).toContain('isdelete');
		expect(lookup?.[1]).toContain(0);
	});

	it('stores canonical internal employee metadata and ignores forged fields', async () => {
		mockStoredTeam();
		mockTargetLookup({
			...INTERNAL_ROW,
			email: 'real.employee@example.com',
			full_name: 'Real Employee',
			first_name: 'Real',
			last_name: 'Employee',
			employee_department: 'Delivery',
			employee_position: 'Engineer',
		});

		const response = await POST(
			request({
				operation: 'add_member',
				member: {
					id: 44,
					user_id: 44,
					member_kind: 'employee',
					employee_id: 999,
					employee_code: 'FAKE',
					name: 'Forged Name',
					email: 'forged@example.com',
					department: 'Forged Department',
					position: 'Forged Position',
					vendor_id: 999,
					account_type: 'vendor',
					role: 'Engineer',
				},
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team[2]).toEqual({
			member_kind: 'employee',
			user_id: 44,
			id: 44,
			employee_id: 44,
			employee_pk: 44,
			employee_code: 'E44',
			account_type: 'employee',
			vendor_id: null,
			name: 'Real Employee',
			email: 'real.employee@example.com',
			department: 'Delivery',
			position: 'Engineer',
			role: 'Engineer',
		});
	});

	it('removes an external member and keeps history untouched', async () => {
		mockStoredTeam([...STORED_TEAM, EXTERNAL_TEAM_MEMBER]);

		const response = await POST(
			request({ operation: 'remove_member', memberId: 46 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data.project_team).toEqual(STORED_TEAM);
		const writes = mockExecute.mock.calls.filter(([sql]) =>
			/^(UPDATE|INSERT|DELETE)\b/i.test(String(sql))
		);
		expect(writes).toHaveLength(1);
		expect(writes[0][0]).toBe(
			'UPDATE projects SET project_team = ? WHERE id = ? AND isDelete = 0'
		);
	});
});
