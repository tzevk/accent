import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecute = vi.fn();
const mockRelease = vi.fn();
const mockDbConnect = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockGetTableColumns = vi.fn();

vi.mock('@/utils/database', () => ({ dbConnect: mockDbConnect }));
vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mockGetCurrentUser,
}));
vi.mock('@/utils/schema-cache', () => ({
	getTableColumns: mockGetTableColumns,
}));

const { resolveProjectAccess } = await import('./server');

const externalMember = {
	id: 77,
	email: 'external@example.com',
	is_super_admin: 0,
	permissions: [],
	role_permissions: [],
	merged_permissions: [],
	field_permissions: {},
};

const internalMember = {
	...externalMember,
	id: 42,
	email: 'member@example.com',
};

const project = {
	project_id: 10,
	project_code: 'CODE-10',
	name: 'Alpha',
	project_team: JSON.stringify([
		{
			member_kind: 'external',
			user_id: 77,
			employee_id: null,
			vendor_id: 9,
			vendor_name: 'Acme Staffing',
			email: 'external@example.com',
			role: 'Team Member',
		},
		{
			id: 42,
			user_id: 42,
			email: 'member@example.com',
			role: 'Team Member',
		},
	]),
};

function request(): Request {
	return new Request('http://localhost/api/projects/10');
}

function mockProjectLookup() {
	mockExecute.mockImplementation(async (sql: string) => {
		if (String(sql).includes('FROM projects')) return [[project], []];
		return [[], []];
	});
}

describe('resolveProjectAccess external participation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDbConnect.mockResolvedValue({
			execute: mockExecute,
			release: mockRelease,
		});
		mockGetTableColumns.mockResolvedValue(
			new Set(['project_id', 'project_code', 'project_team'])
		);
		mockProjectLookup();
	});

	it('denies an external-only member by default so workspace stays closed', async () => {
		mockGetCurrentUser.mockResolvedValue(externalMember);

		const result = await resolveProjectAccess(request(), '10');

		expect('response' in result).toBe(true);
		if ('response' in result) {
			expect(result.response.status).toBe(403);
		}
	});

	it('allows an external-only member when activity participation is requested', async () => {
		mockGetCurrentUser.mockResolvedValue(externalMember);

		const result = await resolveProjectAccess(request(), '10', {
			allowExternalParticipation: true,
		});

		expect('response' in result).toBe(false);
		if ('response' in result) return;
		expect(result.rights.canOpen).toBe(false);
		expect(result.rights.canParticipate).toBe(true);
		expect(result.rights.isExternalTeamMember).toBe(true);
		expect(result.rights.isMember).toBe(false);
		expect(result.rights.isLead).toBe(false);
	});

	it('still denies an unrelated user when participation is requested', async () => {
		mockGetCurrentUser.mockResolvedValue({
			...externalMember,
			id: 99,
			email: 'stranger@example.com',
		});

		const result = await resolveProjectAccess(request(), '10', {
			allowExternalParticipation: true,
		});

		expect('response' in result).toBe(true);
		if ('response' in result) {
			expect(result.response.status).toBe(403);
		}
	});

	it('keeps internal member workspace access unchanged', async () => {
		mockGetCurrentUser.mockResolvedValue(internalMember);

		const result = await resolveProjectAccess(request(), '10');

		expect('response' in result).toBe(false);
		if ('response' in result) return;
		expect(result.rights.canOpen).toBe(true);
		expect(result.rights.isMember).toBe(true);
		expect(result.rights.isExternalTeamMember).toBe(false);
		expect(result.rights.canParticipate).toBe(true);
	});
});
