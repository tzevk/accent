import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiPermissions from '@/utils/api-permissions';
import type * as ProjectRights from '@/lib/project-rights';

const mockExecute = vi.fn();
const mockEnd = vi.fn();
const mockRelease = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const { mockEnsurePermission, mockRequireProjectAccess } = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockRequireProjectAccess: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mockDbConnect,
}));

vi.mock('@/lib/project-rights', async (importOriginal) => {
	const actual = await importOriginal<typeof ProjectRights>();
	return { ...actual, requireProjectAccess: mockRequireProjectAccess };
});

vi.mock('@/utils/api-permissions', async (importOriginal) => {
	const actual = await importOriginal<typeof ApiPermissions>();
	return {
		...actual,
		getCurrentUser: mockGetCurrentUser,
		ensurePermission: mockEnsurePermission,
	};
});

// Load after mocks so this HTTP contract receives the mocked dependencies.
const { GET, POST, PUT, DELETE } =
	await import('@/app/api/users/[id]/activities/route');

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
	return new Request('http://localhost/api/users/42/activities');
}

function params() {
	return { params: Promise.resolve({ id: '42' }) };
}

describe('GET /api/users/[id]/activities Logged Hours', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mockDbConnect.mockResolvedValue({
			execute: mockExecute,
			end: mockEnd,
			release: mockRelease,
		});
		mockGetCurrentUser.mockResolvedValue(member);
	});

	it('decodes effective and legacy entries with Work Period precedence', async () => {
		mockExecute.mockResolvedValue([
			[
				{
					id: 'assignment-work-period',
					project_id: 10,
					activity_name: 'Implementation',
					daily_entries: JSON.stringify([
						{
							date: '2026-10-25',
							hours: 7,
							remarks: 'Historical duration',
						},
						{ date: '2026-10-26', hours: 2 },
						{ date: '2026-10-27', hours: '3' },
					]),
					legacy_daily_entries: JSON.stringify([
						{
							date: '2026-10-25',
							hours: 7,
							remarks: 'Historical duration',
						},
					]),
					work_period_entries: JSON.stringify([
						{ date: '2026-10-27', hours: 3 },
					]),
					actual_hours: '99',
				},
				{
					id: 'assignment-legacy',
					project_id: 10,
					activity_name: 'Historical work',
					daily_entries: JSON.stringify([{ date: '2026-10-24', hours: 4 }]),
					legacy_daily_entries: JSON.stringify([
						{ date: '2026-10-24', hours: 4 },
					]),
					work_period_entries: null,
					actual_hours: '7.5',
				},
				{
					id: 'assignment-malformed',
					project_id: 10,
					activity_name: 'Malformed projection',
					daily_entries: '{invalid json',
					legacy_daily_entries: JSON.stringify([
						{ date: '2026-10-23', hours: 6 },
					]),
					work_period_entries: '[]',
					actual_hours: '99',
				},
			],
			[],
		]);

		const response = await GET(request(), params());
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.count).toBe(3);
		expect(body.data[0]).toMatchObject({
			actual_hours: 12,
			daily_entries: [
				{
					date: '2026-10-25',
					hours: 7,
					remarks: 'Historical duration',
				},
				{ date: '2026-10-26', hours: 2 },
				{ date: '2026-10-27', hours: '3' },
			],
			legacy_daily_entries: [
				{
					date: '2026-10-25',
					hours: 7,
					remarks: 'Historical duration',
				},
			],
		});
		expect(body.data[1].actual_hours).toBe(7.5);
		expect(body.data[2]).toMatchObject({
			actual_hours: 0,
			daily_entries: [],
			legacy_daily_entries: [{ date: '2026-10-23', hours: 6 }],
		});
		expect(mockEnd).toHaveBeenCalledOnce();
	});
});

describe('user activity assignment writes', () => {
	const manager = { id: 1, email: 'manager@example.com', is_super_admin: 1 };
	const externalMember = {
		member_kind: 'external',
		user_id: 42,
		employee_id: null,
		vendor_id: 9,
		vendor_name: 'Vendor Co',
		role: 'Team Member',
		email: 'ext@example.com',
	};
	const project = {
		project_id: 10,
		name: 'Project One',
		project_team: JSON.stringify([externalMember]),
	};
	const projectAccess = (rightsOverrides = {}, projectOverrides = {}) => ({
		user: manager,
		project: { ...project, ...projectOverrides },
		rights: { canAssignActivity: true, ...rightsOverrides },
		db: { execute: mockExecute },
		ownsDb: false,
	});

	function postRequest(body: unknown) {
		return new Request('http://localhost/api/users/42/activities', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
	}

	function putRequest(body: unknown) {
		return new Request('http://localhost/api/users/42/activities', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
	}

	function deleteRequest() {
		return new Request(
			'http://localhost/api/users/42/activities?activity_id=a1',
			{ method: 'DELETE' }
		);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mockGetCurrentUser.mockResolvedValue(manager);
		mockEnsurePermission.mockResolvedValue({ authorized: true, user: manager });
		mockDbConnect.mockResolvedValue({
			execute: mockExecute,
			end: mockEnd,
			release: mockRelease,
		});
		mockRequireProjectAccess.mockResolvedValue(projectAccess());
	});

	it('assigns to an external team member with a null Employee ID', async () => {
		mockExecute
			.mockResolvedValueOnce([
				[
					{
						id: 42,
						full_name: 'Eve External',
						username: 'eve',
						email: 'ext@example.com',
						vendor_id: 9,
						employee_id: 7,
					},
				],
			])
			.mockResolvedValueOnce([{ affectedRows: 1 }])
			.mockResolvedValueOnce([{ affectedRows: 1 }]);

		const response = await POST(
			postRequest({
				project_id: 10,
				activity_id: 'a1',
				activity_name: 'External work',
				employee_id: 999,
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(201);
		expect(body.data.id).toBeTruthy();
		const insert = mockExecute.mock.calls.find(([sql]) =>
			String(sql).includes('INSERT INTO user_activity_assignments')
		);
		expect(insert[1][2]).toBeNull();
		expect(insert[1][3]).toBe(10);
		expect(insert[1]).not.toContain(999);
		const match = String(insert[0]).match(
			/INSERT INTO user_activity_assignments \(([\s\S]*?)\) VALUES/
		);
		const columns = match[1].split(',').map((column) => column.trim());
		expect(columns).toContain('catalog_activity_id');
		expect(insert[1][columns.indexOf('catalog_activity_id')]).toBe('a1');
	});

	it('refuses a vendor-linked target who is not on the project team', async () => {
		mockRequireProjectAccess.mockResolvedValue(
			projectAccess({}, { project_team: '[]' })
		);
		mockExecute.mockResolvedValueOnce([
			[
				{
					id: 42,
					full_name: 'Eve External',
					username: 'eve',
					email: 'ext@example.com',
					vendor_id: 9,
					employee_id: null,
				},
			],
		]);

		const response = await POST(
			postRequest({
				project_id: 10,
				activity_id: 'a1',
				activity_name: 'External work',
			}),
			params()
		);
		const body = await response.json();

		expect(response.status).toBe(409);
		expect(body.code).toBe('ASSIGNEE_NOT_PROJECT_MEMBER');
		expect(body.error).toContain('Eve External');
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('INSERT INTO user_activity_assignments')
			)
		).toBe(false);
	});

	it('refuses a team member without project assignment authority', async () => {
		mockRequireProjectAccess.mockResolvedValue(
			projectAccess({ canAssignActivity: false })
		);

		const response = await POST(
			postRequest({
				project_id: 10,
				activity_id: 'a1',
				activity_name: 'Self work',
			}),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).not.toHaveBeenCalled();
	});

	it('refuses an External Team Member creating their own assignment', async () => {
		mockRequireProjectAccess.mockResolvedValue({
			response: Response.json(
				{
					success: false,
					error: 'You do not have permission to access this project',
				},
				{ status: 403 }
			),
		});

		const response = await POST(
			postRequest({
				project_id: 10,
				activity_id: 'a1',
				activity_name: 'Self work',
			}),
			params()
		);

		expect(response.status).toBe(403);
		expect(mockExecute).not.toHaveBeenCalled();
	});

	it('requires project_id before opening the database', async () => {
		const response = await POST(
			postRequest({ activity_id: 'a1', activity_name: 'No project' }),
			params()
		);

		expect(response.status).toBe(400);
		expect(mockDbConnect).not.toHaveBeenCalled();
		expect(mockRequireProjectAccess).not.toHaveBeenCalled();
	});

	it('returns the permission guard response before touching the database', async () => {
		mockEnsurePermission.mockResolvedValue(
			Response.json(
				{ success: false, error: 'Forbidden: missing permission' },
				{ status: 403 }
			)
		);

		const response = await POST(
			postRequest({
				project_id: 10,
				activity_id: 'a1',
				activity_name: 'Self work',
			}),
			params()
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			success: false,
			error: 'Forbidden: missing permission',
		});
		expect(mockDbConnect).not.toHaveBeenCalled();
		expect(mockRequireProjectAccess).not.toHaveBeenCalled();
	});

	it('refuses an assignment update without project assignment authority', async () => {
		mockExecute.mockResolvedValueOnce([
			[
				{
					id: 'a1',
					user_id: 42,
					project_id: 10,
					status: 'Not Started',
				},
			],
		]);
		mockRequireProjectAccess.mockResolvedValue(
			projectAccess({ canAssignActivity: false })
		);

		const response = await PUT(
			putRequest({ activity_id: 'a1', status: 'Completed' }),
			params()
		);

		expect(response.status).toBe(403);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('UPDATE user_activity_assignments')
			)
		).toBe(false);
	});

	it('refuses an assignment delete without project assignment authority', async () => {
		mockExecute.mockResolvedValueOnce([[{ id: 'a1', project_id: 10 }]]);
		mockRequireProjectAccess.mockResolvedValue(
			projectAccess({ canAssignActivity: false })
		);

		const response = await DELETE(deleteRequest(), params());

		expect(response.status).toBe(403);
		expect(
			mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('DELETE FROM user_activity_assignments')
			)
		).toBe(false);
	});
});
