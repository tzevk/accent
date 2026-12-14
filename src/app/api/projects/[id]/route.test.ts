import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectAccessModule from '@/utils/project-access';
import type * as ProjectRightsModule from '@/lib/project-rights';

const mockExecute = vi.fn();
const mockRelease = vi.fn();
const mockBeginTransaction = vi.fn();
const mockCommit = vi.fn();
const mockRollback = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockGetTableColumns = vi.fn();
const mockHasUserProjectAssignment = vi.fn();
const mockLoadLeadPolicy = vi.fn();

const mockDb = {
	execute: mockExecute,
	release: mockRelease,
	beginTransaction: mockBeginTransaction,
	commit: mockCommit,
	rollback: mockRollback,
};

vi.mock('@/utils/database', () => ({
	dbConnect: mockDbConnect,
}));

vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRightsModule>();
	return { ...actual, loadLeadPolicy: mockLoadLeadPolicy };
});

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mockGetCurrentUser,
	RESOURCES: { PROJECTS: 'projects' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update', CLOSE: 'close' },
}));

// Activity assignment remains available to reporting code, but workspace
// entry must never consult it.
vi.mock('@/utils/project-access', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectAccessModule>();
	return { ...actual, hasUserProjectAssignment: mockHasUserProjectAssignment };
});

vi.mock('@/utils/schema-cache', () => ({
	getTableColumns: mockGetTableColumns,
	getPrimaryKeyColumn: vi.fn().mockResolvedValue('project_id'),
	invalidateCache: vi.fn(),
	hasColumn: vi.fn().mockResolvedValue(true),
}));

const { GET, PUT, DELETE } = await import('@/app/api/projects/[id]/route');

const project = {
	id: 10,
	project_id: 'PRJ-10',
	project_code: 'CODE-10',
	name: 'Alpha Project',
	status: 'Ongoing',
	priority: 'HIGH',
	project_team: JSON.stringify([{ user_id: 42, role: 'Team Member' }]),
	scope_of_work: 'Visible scope',
	description: 'Internal notes',
	budget: '1000',
	project_value: '5000',
	project_activities_list: JSON.stringify([{ name: 'Design' }]),
};

const member = {
	id: 42,
	email: 'member@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: [],
	field_permissions: {},
};

function request(): Request {
	return new Request('http://localhost/api/projects/PRJ-10', { method: 'GET' });
}

function params(id = 'PRJ-10') {
	return { params: Promise.resolve({ id }) };
}

describe('GET /api/projects/[id] project-rights sweep', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(member);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockExecute.mockResolvedValue([[project], []]);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValueOnce(null);

		const response = await GET(request(), params());

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies a non-member with the same body as an unknown identifier', async () => {
		mockGetCurrentUser.mockResolvedValue({
			...member,
			id: 99,
			email: 'outsider@example.com',
		});
		// The assignment table would report this user as assigned if asked.
		mockHasUserProjectAssignment.mockResolvedValue(true);
		const denied = await GET(request(), params());
		const deniedBody = await denied.json();

		mockExecute.mockResolvedValueOnce([[], []]);
		const missing = await GET(request(), params('missing-project'));
		const missingBody = await missing.json();

		expect(denied.status).toBe(403);
		expect(missing.status).toBe(403);
		expect(deniedBody).toEqual(missingBody);
		expect(deniedBody.success).toBe(false);
		expect(deniedBody).not.toHaveProperty('data');
		expect(missingBody.error).toBe(
			'You do not have permission to access this project'
		);
		expect(mockHasUserProjectAssignment).not.toHaveBeenCalled();
	});

	it('allows a team member and returns filtered data plus rights', async () => {
		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.rights.canOpen).toBe(true);
		expect(body.rights.isMember).toBe(true);
		expect(body.rights.readableSections).toContain('scope');
		expect(body.rights.readableSections).not.toContain('project_details');
		expect(body.data.name).toBe('Alpha Project');
		expect(body.data.scope_of_work).toBe('Visible scope');
		expect(body.data.description).toBeUndefined();
		expect(body.data.budget).toBeUndefined();
		expect(body.data.project_value).toBeUndefined();
	});

	it('omits the activity payload when the activity section is unreadable', async () => {
		mockExecute.mockResolvedValueOnce([[project], []]);

		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.data).not.toHaveProperty('project_activities');
		expect(body.data).not.toHaveProperty('project_activities_list');
	});

	it('strips manhours wages from the direct API response without payroll:read', async () => {
		mockGetCurrentUser.mockResolvedValue(lead);
		mockExecute.mockResolvedValueOnce([[leadManhoursProject], []]);

		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const rows = body.data.project_manhours_list;
		expect(rows).toHaveLength(3);
		expect(Object.hasOwn(rows[0], 'rate_employee')).toBe(false);
		expect(Object.hasOwn(rows[0], 'salary_type')).toBe(false);
		expect(rows[0].rate_client).toBe('450');
		expect(rows[0].monthly_hours).toEqual({ apr: 10 });
		expect(Object.hasOwn(rows[1], 'rate_company')).toBe(false);
		expect(rows[1].rate_accent).toBe('400');
		expect(Object.hasOwn(rows[2].entries[0], 'rate')).toBe(false);
		expect(rows[2].entries[0].hours).toBe(8);
		expect(body.rights.payroll).toEqual({ read: false, update: false });
	});

	it('returns manhours wages to a payroll:read holder', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);
		mockExecute.mockResolvedValueOnce([[leadManhoursProject], []]);

		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		const rows = body.data.project_manhours_list;
		expect(rows[0].rate_employee).toBe('300');
		expect(rows[1].rate_company).toBe('250');
		expect(rows[2].entries[0].rate).toBe('200');
		expect(body.rights.payroll).toEqual({ read: true, update: false });
	});

	it('removes read for a hidden section and edit for a view-only section', async () => {
		mockGetCurrentUser.mockResolvedValue(lead);
		mockLoadLeadPolicy.mockResolvedValue({
			sections: { project_details: 'hidden', scope: 'view' },
		});
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.rights.sections.project_details).toEqual({
			read: false,
			edit: false,
		});
		expect(body.rights.readableSections).not.toContain('project_details');
		expect(body.rights.sections.scope).toEqual({ read: true, edit: false });
		expect(body.rights.editableSections).not.toContain('scope');
		expect(body.data.description).toBeUndefined();
	});
});

const lead = {
	...member,
	id: 7,
	email: 'lead@example.com',
	field_permissions: {},
};

const leadProject = {
	...project,
	project_team: JSON.stringify([{ user_id: 7, role: 'Project Lead' }]),
};

const manhoursStored = [
	{
		id: 1,
		employee_id: 'E1',
		employee_name: 'Asha',
		salary_type: 'monthly',
		rate_employee: '300',
		rate_client: '450',
		monthly_hours: { apr: 10 },
	},
	{
		id: 2,
		employee_name: 'Bala',
		rate_company: '250',
		rate_accent: '400',
		monthly_hours: { apr: 5 },
	},
	{
		month: '2026-04',
		entries: [
			{
				id: 3,
				employee_name: 'Chet',
				salary_type: 'hourly',
				rate: '200',
				hours: 8,
			},
		],
	},
];

const leadManhoursProject = {
	...leadProject,
	project_manhours_list: JSON.stringify(manhoursStored),
};

const payrollReader = {
	...lead,
	merged_permissions: ['payroll:read'],
};

const payrollUpdater = {
	...lead,
	merged_permissions: ['payroll:update'],
};

const commercialEditor = {
	...lead,
	field_permissions: {
		modules: {
			projects: {
				enabled: true,
				sections: {
					commercial: {
						enabled: true,
						fields: {
							budget: { permission: 'edit' },
						},
					},
				},
			},
		},
	},
};

function putRequest(body: unknown): Request {
	return new Request('http://localhost/api/projects/PRJ-10', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

describe('PUT /api/projects/[id] section-scoped saves', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDbConnect.mockResolvedValue(mockDb);
		mockBeginTransaction.mockResolvedValue(undefined);
		mockCommit.mockResolvedValue(undefined);
		mockRollback.mockResolvedValue(undefined);
		mockGetCurrentUser.mockResolvedValue(lead);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValueOnce(null);

		const response = await PUT(
			putRequest({ section: 'scope', values: { scope_of_work: 'x' } }),
			params()
		);

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('updates only the named section columns for a lead', async () => {
		mockExecute
			.mockResolvedValueOnce([[leadProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await PUT(
			putRequest({
				section: 'project_details',
				values: { name: 'Renamed', priority: 'LOW' },
			}),
			params()
		);

		expect(response.status).toBe(200);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toMatch(/^UPDATE projects SET name = \?, priority = \?/);
		expect(sql).toContain('WHERE id = ? AND isDelete = 0');
		expect(sql).not.toContain('project_team');
		expect(sql).not.toContain('budget');
		expect(queryParams).toEqual(['Renamed', 'LOW', 10]);
	});

	it('returns the generic 403 for an unknown project, never 404', async () => {
		mockExecute.mockResolvedValueOnce([[], []]);

		const response = await PUT(
			putRequest({ section: 'scope', values: { scope_of_work: 'x' } }),
			params('missing-project')
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.error).toBe(
			'You do not have permission to access this project'
		);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('refuses a section the actor cannot edit', async () => {
		mockGetCurrentUser.mockResolvedValue(member);
		mockExecute.mockResolvedValueOnce([[project], []]);

		const response = await PUT(
			putRequest({ section: 'scope', values: { scope_of_work: 'x' } }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('rejects a field outside the named section', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({
				section: 'project_details',
				values: { scope_of_work: 'not mine' },
			}),
			params()
		);

		expect(response.status).toBe(400);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('rejects a protected commercial column in a work section', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({
				section: 'project_details',
				values: { budget: 1000 },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('PROTECTED_FIELD');
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('rejects the old whole-form payload without a section', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({ name: 'Legacy save', priority: 'HIGH' }),
			params()
		);

		expect(response.status).toBe(400);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('cannot transition status through a status-only payload', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({ status: 'completed', progress: 100 }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.error).toBe('A project section is required');
		const updates = mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
		expect(updates).toHaveLength(0);
	});

	it('cannot transition status through a section payload', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({
				section: 'project_details',
				values: { status: 'completed' },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('UNKNOWN_FIELD');
		const updates = mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
		expect(updates).toHaveLength(0);
	});

	it('never writes the team column through a project save', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({
				section: 'project_team',
				values: { project_team: [] },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe('SECTION_NOT_WRITABLE');
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('requires commercial field edit rights for a commercial write', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const denied = await PUT(
			putRequest({ section: 'commercial', values: { budget: 1000 } }),
			params()
		);

		expect(denied.status).toBe(403);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('leaves the stored amount untouched when a commercial write is refused', async () => {
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		await PUT(
			putRequest({ section: 'commercial', values: { budget: 1000 } }),
			params()
		);

		const updates = mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
		expect(updates).toHaveLength(0);
	});

	it('rejects a commercial write that includes a column the actor cannot edit', async () => {
		mockGetCurrentUser.mockResolvedValue(commercialEditor);
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({
				section: 'commercial',
				values: { budget: 1000, project_value: 9000 },
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.code).toBe('PROTECTED_FIELD');
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('persists only the permitted commercial columns', async () => {
		mockGetCurrentUser.mockResolvedValue(commercialEditor);
		mockExecute
			.mockResolvedValueOnce([[leadProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await PUT(
			putRequest({ section: 'commercial', values: { budget: 1000 } }),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.updated).toEqual(['budget']);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toMatch(/^UPDATE projects SET budget = \?/);
		expect(sql).not.toContain('project_value');
		expect(sql).not.toContain('cost_to_company');
		expect(queryParams).toEqual([1000, 10]);
	});

	it('persists a commercial column the actor may edit', async () => {
		mockGetCurrentUser.mockResolvedValue(commercialEditor);
		mockExecute
			.mockResolvedValueOnce([[leadProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await PUT(
			putRequest({ section: 'commercial', values: { budget: 1000 } }),
			params()
		);

		expect(response.status).toBe(200);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toMatch(/^UPDATE projects SET budget = \?/);
		expect(sql).toContain('WHERE id = ? AND isDelete = 0');
		expect(queryParams).toEqual([1000, 10]);
	});

	it('refuses a section save from an assign-only team manager', async () => {
		// Team-management authority is not project content authority: the
		// same user who may change the team cannot save a work section.
		mockGetCurrentUser.mockResolvedValue({
			...member,
			id: 99,
			email: 'assigner@example.com',
			merged_permissions: ['projects:assign'],
			field_permissions: {
				projectScopes: { projects: { assign: 'all' } },
			},
		});
		mockExecute.mockResolvedValueOnce([[project], []]);

		const response = await PUT(
			putRequest({ section: 'scope', values: { scope_of_work: 'x' } }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('serializes list columns for the named section only', async () => {
		mockExecute
			.mockResolvedValueOnce([[leadProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await PUT(
			putRequest({
				section: 'documents_issued',
				values: {
					documents_issued_list: [{ document_number: 'D-1' }],
				},
			}),
			params()
		);

		expect(response.status).toBe(200);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toMatch(/^UPDATE projects SET documents_issued_list = \?/);
		expect(queryParams[0]).toBe('[{"document_number":"D-1"}]');
		expect(queryParams[1]).toBe(10);
	});

	it('refuses a direct section save the shared policy hides', async () => {
		mockLoadLeadPolicy.mockResolvedValue({
			sections: { scope: 'hidden' },
		});
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({ section: 'scope', values: { scope_of_work: 'x' } }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});

	it('refuses a direct section save the shared policy makes read-only', async () => {
		mockLoadLeadPolicy.mockResolvedValue({
			sections: { project_details: 'view' },
		});
		mockExecute.mockResolvedValueOnce([[leadProject], []]);

		const response = await PUT(
			putRequest({ section: 'project_details', values: { name: 'Renamed' } }),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).toHaveBeenCalledTimes(1);
	});
});

describe('PUT /api/projects/[id] manhours wage preservation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Flush any unconsumed `mockResolvedValueOnce` queue left by earlier
		// suites: `clearAllMocks` keeps queued once-values, and a leftover
		// result would be consumed as the project row by the next test.
		mockExecute.mockReset();
		mockDbConnect.mockResolvedValue(mockDb);
		mockBeginTransaction.mockResolvedValue(undefined);
		mockCommit.mockResolvedValue(undefined);
		mockRollback.mockResolvedValue(undefined);
		mockGetCurrentUser.mockResolvedValue(lead);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'id', 'project_code', 'project_team'])
		);
		mockLoadLeadPolicy.mockResolvedValue({ sections: {} });
	});

	// Queue exactly what the locked path consumes per outcome: the access
	// read and the `FOR UPDATE` select are always consumed; the UPDATE
	// result is queued only by success-path tests via `queueUpdateResult`.
	// Queuing an unconsumed once-value would leak into the next suite.
	function queueManhoursSave() {
		mockExecute
			.mockResolvedValueOnce([[leadManhoursProject], []])
			.mockResolvedValueOnce([
				[
					{
						project_manhours_list: JSON.stringify(manhoursStored),
					},
				],
				[],
			]);
	}

	function queueUpdateResult() {
		mockExecute.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
	}

	function updates() {
		return mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
	}

	it('preserves stored wages on a sanitized save and commits under lock', async () => {
		queueManhoursSave();
		queueUpdateResult();

		const response = await PUT(
			putRequest({
				section: 'project_manhours',
				values: {
					project_manhours_list: [
						{
							id: 1,
							employee_id: 'E1',
							employee_name: 'Asha',
							rate_client: '500',
							monthly_hours: { apr: 12 },
						},
						{
							id: 2,
							employee_name: 'Bala',
							rate_accent: '425',
							monthly_hours: { apr: 6 },
						},
					],
				},
			}),
			params()
		);

		expect(response.status).toBe(200);
		expect(mockBeginTransaction).toHaveBeenCalledTimes(1);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		expect(mockRollback).not.toHaveBeenCalled();
		const [lockSql] = mockExecute.mock.calls[1];
		expect(String(lockSql)).toContain('FOR UPDATE');
		expect(updates()).toHaveLength(1);
		const [sql, queryParams] = mockExecute.mock.calls[2];
		expect(String(sql)).toMatch(
			/^UPDATE projects SET project_manhours_list = \?/
		);
		const saved = JSON.parse(queryParams[0] as string);
		// Staff edits land; wages they never saw survive untouched.
		expect(saved[0].rate_client).toBe('500');
		expect(saved[0].monthly_hours).toEqual({ apr: 12 });
		expect(saved[0].rate_employee).toBe('300');
		expect(saved[0].salary_type).toBe('monthly');
		expect(saved[1].rate_company).toBe('250');
		expect(saved[1].rate_accent).toBe('425');
		expect(queryParams[1]).toBe(10);
	});

	it('rejects a hostile wage change and writes nothing', async () => {
		queueManhoursSave();

		const response = await PUT(
			putRequest({
				section: 'project_manhours',
				values: {
					project_manhours_list: [
						{
							id: 1,
							employee_name: 'Asha',
							rate_employee: '999',
							rate_client: '450',
							monthly_hours: { apr: 10 },
						},
					],
				},
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.code).toBe('PROTECTED_FIELD');
		expect(body.field).toBe('rate_employee');
		expect(updates()).toHaveLength(0);
		expect(mockRollback).toHaveBeenCalledTimes(1);
		expect(mockCommit).not.toHaveBeenCalled();
	});

	it('rejects a wage set on a new row by project staff', async () => {
		queueManhoursSave();

		const response = await PUT(
			putRequest({
				section: 'project_manhours',
				values: {
					project_manhours_list: [
						{
							id: 99,
							employee_name: 'New Person',
							rate_employee: '100',
							rate_client: '200',
							monthly_hours: { apr: 1 },
						},
					],
				},
			}),
			params()
		);

		expect(response.status).toBe(403);
		expect(updates()).toHaveLength(0);
		expect(mockRollback).toHaveBeenCalledTimes(1);
	});

	it('refuses a wage change from a payroll:read-only holder', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollReader);
		queueManhoursSave();

		const response = await PUT(
			putRequest({
				section: 'project_manhours',
				values: {
					project_manhours_list: [
						{
							id: 1,
							employee_name: 'Asha',
							rate_employee: '999',
							rate_client: '450',
							monthly_hours: { apr: 10 },
						},
					],
				},
			}),
			params()
		);

		expect(response.status).toBe(403);
		expect(updates()).toHaveLength(0);
	});

	it('lets a payroll:update holder change wages while preserving the rest', async () => {
		mockGetCurrentUser.mockResolvedValue(payrollUpdater);
		queueManhoursSave();
		queueUpdateResult();

		const response = await PUT(
			putRequest({
				section: 'project_manhours',
				values: {
					project_manhours_list: [
						{
							id: 1,
							employee_name: 'Asha',
							rate_employee: '350',
							rate_client: '450',
							monthly_hours: { apr: 10 },
						},
						{
							id: 2,
							employee_name: 'Bala',
							rate_accent: '400',
							monthly_hours: { apr: 5 },
						},
						{
							month: '2026-04',
							entries: [{ id: 3, employee_name: 'Chet', hours: 9 }],
						},
					],
				},
			}),
			params()
		);

		expect(response.status).toBe(200);
		expect(mockCommit).toHaveBeenCalledTimes(1);
		const [, queryParams] = mockExecute.mock.calls[2];
		const saved = JSON.parse(queryParams[0] as string);
		expect(saved[0].rate_employee).toBe('350');
		expect(saved[1].rate_company).toBe('250');
		expect(saved[2].entries[0].rate).toBe('200');
		expect(saved[2].entries[0].hours).toBe(9);
	});
});

const withDelete = {
	...lead,
	merged_permissions: ['projects:delete'],
	field_permissions: {
		projectScopes: { projects: { delete: 'all' } },
	},
};

const superAdmin = {
	...member,
	id: 1,
	email: 'admin@example.com',
	is_super_admin: 1,
};

// Baseline schema: only `project_id` exists.
const baselineProject = {
	project_id: 10,
	project_code: 'CODE-10',
	name: 'Alpha Project',
	status: 'Ongoing',
	project_team: JSON.stringify([{ user_id: 7, role: 'Project Lead' }]),
};

function deleteRequest(): Request {
	return new Request('http://localhost/api/projects/PRJ-10', {
		method: 'DELETE',
	});
}

describe('DELETE /api/projects/[id] lifecycle authority', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDbConnect.mockResolvedValue(mockDb);
		mockGetCurrentUser.mockResolvedValue(lead);
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'project_code', 'project_team'])
		);
	});

	it('returns 401 without a session', async () => {
		mockGetCurrentUser.mockResolvedValueOnce(null);

		const response = await DELETE(deleteRequest(), params());

		expect(response.status).toBe(401);
		expect(mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies a lead-only user and mutates nothing', async () => {
		mockExecute.mockResolvedValueOnce([[baselineProject], []]);

		const response = await DELETE(deleteRequest(), params());
		const body = await response.json();

		expect(response.status).toBe(403);
		expect(body.error).toBe(
			'You do not have permission to access this project'
		);
		const updates = mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
		expect(updates).toHaveLength(0);
	});

	it('soft-deletes the baseline row by project_id', async () => {
		mockGetCurrentUser.mockResolvedValue(withDelete);
		mockExecute
			.mockResolvedValueOnce([[baselineProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await DELETE(deleteRequest(), params());

		expect(response.status).toBe(200);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toBe(
			'UPDATE projects SET isDelete = 1 WHERE project_id = ? AND isDelete = 0'
		);
		expect(queryParams).toEqual([10]);
	});

	it('soft-deletes the runtime variant row by id', async () => {
		mockGetCurrentUser.mockResolvedValue(withDelete);
		mockGetTableColumns.mockResolvedValue(
			new Set(['id', 'project_id', 'project_code'])
		);
		mockExecute
			.mockResolvedValueOnce([[{ ...baselineProject, id: 77 }], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await DELETE(deleteRequest(), params());

		expect(response.status).toBe(200);
		const [sql, queryParams] = mockExecute.mock.calls[1];
		expect(sql).toBe(
			'UPDATE projects SET isDelete = 1 WHERE id = ? AND isDelete = 0'
		);
		expect(queryParams).toEqual([77]);
	});

	it('denies an unknown project with the generic 403', async () => {
		mockExecute.mockResolvedValueOnce([[], []]);

		const response = await DELETE(deleteRequest(), params('missing'));

		expect(response.status).toBe(403);
		const updates = mockExecute.mock.calls.filter(([sql]) =>
			String(sql).startsWith('UPDATE projects')
		);
		expect(updates).toHaveLength(0);
	});

	it('allows a super-admin delete', async () => {
		mockGetCurrentUser.mockResolvedValue(superAdmin);
		mockExecute
			.mockResolvedValueOnce([[baselineProject], []])
			.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

		const response = await DELETE(deleteRequest(), params());

		expect(response.status).toBe(200);
	});

	it('resolves reads through the same non-deleted row lookup', async () => {
		mockGetCurrentUser.mockResolvedValue(member);
		mockExecute.mockResolvedValue([[project], []]);

		await GET(request(), params());

		const [sql] = mockExecute.mock.calls[0];
		expect(String(sql)).toContain('p.isDelete = 0');
	});
});
