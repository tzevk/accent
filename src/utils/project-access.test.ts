import { describe, expect, it, vi } from 'vitest';
import {
	externalTeamMemberLabel,
	getProjectTeamMembership,
	hasUserProjectAssignment,
	isExternalTeamMemberRecord,
	isProjectLeadRole,
	isUserInProjectTeam,
	normalizeProjectTeamMemberKind,
} from '@/utils/project-access';

describe('project access helpers', () => {
	it('matches JSON team members by user_id and id', () => {
		expect(
			isUserInProjectTeam(JSON.stringify([{ user_id: 42 }, { id: '77' }]), 42)
		).toBe(true);
		expect(isUserInProjectTeam([{ id: '77' }], '77')).toBe(true);
	});

	it('matches team members by email without case sensitivity', () => {
		expect(
			isUserInProjectTeam(
				[{ email: 'Employee@example.com' }],
				12,
				' employee@EXAMPLE.com '
			)
		).toBe(true);
	});

	it('accepts assignment access across project identifiers', async () => {
		const execute = vi.fn().mockResolvedValue([[{ id: 1 }]]);
		const project = { id: 9, project_id: 'PRJ-42', project_code: 4200 };

		expect(await hasUserProjectAssignment({ execute }, project, 12)).toBe(true);
		const [sql, params] = execute.mock.calls[0];
		expect(sql).toContain('user_activity_assignments');
		expect(params).toEqual([12, '9', 'PRJ-42', '4200']);
	});

	it('does not treat an unrelated assignment as project membership', async () => {
		const execute = vi.fn().mockResolvedValue([[]]);

		expect(
			await hasUserProjectAssignment(
				{ execute },
				{ id: 9, project_id: 'PRJ-42', project_code: 4200 },
				12
			)
		).toBe(false);
	});

	it('resolves membership and lead identity from the same team list', () => {
		const team = [
			{ user_id: 42, role: 'Team Member' },
			{ email: 'lead@example.com', role: '  project LEAD ' },
		];

		expect(getProjectTeamMembership(team, 42)).toEqual({
			isMember: true,
			isLead: false,
			isExternal: false,
			isInternal: true,
			memberKind: 'employee',
			member: { user_id: 42, role: 'Team Member' },
		});
		expect(
			getProjectTeamMembership(team, 99, 'LEAD@example.com')
		).toMatchObject({
			isMember: true,
			isLead: true,
			isExternal: false,
			isInternal: true,
			memberKind: 'employee',
		});
		expect(getProjectTeamMembership(team, 7, 'other@example.com')).toEqual({
			isMember: false,
			isLead: false,
			isExternal: false,
			isInternal: false,
			memberKind: null,
			member: null,
		});
	});

	it('reads explicit external members as participants, never as leads', () => {
		const team = [
			{
				member_kind: 'external',
				user_id: 77,
				employee_id: null,
				vendor_id: 9,
				vendor_name: 'Acme Staffing',
				email: 'external@example.com',
				role: 'Project Lead',
			},
		];

		expect(getProjectTeamMembership(team, 77)).toMatchObject({
			isMember: true,
			isLead: false,
			isExternal: true,
			isInternal: false,
			memberKind: 'external',
		});
		expect(isUserInProjectTeam(team, 77)).toBe(true);
		expect(isUserInProjectTeam(team, 999, 'EXTERNAL@example.com')).toBe(true);
	});

	it('does not match an internal Employee primary key against a User Account id', () => {
		const team = [
			{
				member_kind: 'employee',
				user_id: 99,
				employee_id: 44,
				email: 'internal@example.com',
				role: 'Team Member',
			},
		];

		expect(isUserInProjectTeam(team, 44)).toBe(false);
		expect(isUserInProjectTeam(team, 99)).toBe(true);
		expect(isUserInProjectTeam(team, 44, 'internal@example.com')).toBe(true);
	});

	it('labels External Team Members by vendor name only', () => {
		expect(externalTeamMemberLabel(' Akshat Jambhulkar ')).toBe(
			'External - Akshat Jambhulkar'
		);
		expect(externalTeamMemberLabel('')).toBe('External');
		expect(externalTeamMemberLabel(null)).toBe('External');
	});

	it('normalizes legacy vendor-linked records to external', () => {
		const legacy = {
			id: 88,
			employee_id: 88,
			vendor_id: 'V-12',
			vendor_name: 'Legacy Vendor',
			role: 'Project Lead',
		};

		expect(normalizeProjectTeamMemberKind(legacy)).toBe('external');
		expect(isExternalTeamMemberRecord(legacy)).toBe(true);
		expect(getProjectTeamMembership([legacy], 88)).toMatchObject({
			isMember: true,
			isLead: false,
			isExternal: true,
			isInternal: false,
			memberKind: 'external',
		});
	});

	it('keeps explicit employee records internal even with extra fields', () => {
		expect(
			normalizeProjectTeamMemberKind({
				member_kind: 'employee',
				vendor_id: null,
			})
		).toBe('employee');
		expect(
			normalizeProjectTeamMemberKind({
				member_kind: 'external',
				vendor_id: null,
			})
		).toBe('external');
		expect(isExternalTeamMemberRecord({ vendor_id: null })).toBe(false);
		expect(isExternalTeamMemberRecord(null)).toBe(false);
		expect(isExternalTeamMemberRecord({ account_type: 'vendor' })).toBe(true);
		expect(isExternalTeamMemberRecord({ vendor_name: 'Acme' })).toBe(true);
		expect(isExternalTeamMemberRecord({ is_external_team_member: true })).toBe(
			true
		);
		expect(
			isExternalTeamMemberRecord({
				member_kind: 'employee',
				account_type: 'vendor',
			})
		).toBe(false);
	});

	it('treats only the exact Project Lead role as lead identity', () => {
		expect(isProjectLeadRole('Project Lead')).toBe(true);
		expect(isProjectLeadRole(' project lead ')).toBe(true);
		expect(isProjectLeadRole('Project Manager')).toBe(false);
		expect(isProjectLeadRole('Lead Designer')).toBe(false);
		expect(isProjectLeadRole(undefined)).toBe(false);
	});

	it('rejects malformed or unrelated team data', () => {
		expect(isUserInProjectTeam('{not-json}', 12, 'employee@example.com')).toBe(
			false
		);
		expect(
			isUserInProjectTeam(
				[{ user_id: 99, email: 'other@example.com' }],
				12,
				'employee@example.com'
			)
		).toBe(false);
	});
});
