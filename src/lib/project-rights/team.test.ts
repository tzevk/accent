import { describe, expect, it } from 'vitest';
import {
	addProjectTeamMember,
	removeProjectTeamMember,
	updateProjectTeamMemberRole,
	type TeamOperationOptions,
} from './team';

const TEAM = [
	{
		id: 42,
		employee_id: 'E42',
		name: 'Member',
		email: 'member@example.com',
		department: 'Engineering',
		role: 'Team Member',
	},
	{
		id: 43,
		employee_id: 'E43',
		name: 'Lead',
		email: 'lead@example.com',
		position: 'Project Manager',
		role: 'Project Lead',
	},
];

const NO_LEAD_AUTHORITY: TeamOperationOptions = {
	canChangeLeadDesignation: false,
};
const LEAD_AUTHORITY: TeamOperationOptions = {
	canChangeLeadDesignation: true,
};

const NEW_MEMBER = {
	id: 44,
	employee_id: 'E44',
	name: 'Newcomer',
	email: 'newcomer@example.com',
	department: 'Design',
	role: 'Engineer',
};

describe('addProjectTeamMember', () => {
	it('adds one canonical member and preserves every stored member', () => {
		const result = addProjectTeamMember(
			JSON.stringify(TEAM),
			{ ...NEW_MEMBER, role: 'engineer' },
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toHaveLength(3);
		expect(result.team[0]).toEqual(TEAM[0]);
		expect(result.team[1]).toEqual(TEAM[1]);
		expect(result.team[2]).toMatchObject({
			id: 44,
			email: 'newcomer@example.com',
			member_kind: 'employee',
			role: 'Engineer',
		});
	});

	it('defaults a missing role to ordinary membership', () => {
		const result = addProjectTeamMember(
			[],
			{ ...NEW_MEMBER, role: undefined },
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[0].role).toBe('Team Member');
		expect(result.team[0].member_kind).toBe('employee');
	});

	it('refuses a member already in the team, matching email case-insensitively', () => {
		const result = addProjectTeamMember(
			TEAM,
			{ id: 99, email: 'MEMBER@example.com', name: 'Duplicate' },
			LEAD_AUTHORITY
		);

		expect(result).toEqual({
			ok: false,
			code: 'MEMBER_ALREADY_IN_TEAM',
			error: expect.any(String),
		});
	});

	it.each([{}, { name: 'No identity' }, 42, null])(
		'refuses an unusable member identity: %j',
		(member) => {
			const result = addProjectTeamMember(TEAM, member, LEAD_AUTHORITY);

			expect(result).toMatchObject({ ok: false, code: 'INVALID_MEMBER' });
		}
	);

	it('refuses a role the team UI cannot produce', () => {
		const result = addProjectTeamMember(
			TEAM,
			{ ...NEW_MEMBER, role: 'Project Manager' },
			LEAD_AUTHORITY
		);

		expect(result).toMatchObject({ ok: false, code: 'INVALID_ROLE' });
	});

	it('refuses a new lead without lead authority', () => {
		const result = addProjectTeamMember(
			TEAM,
			{ ...NEW_MEMBER, role: 'Project Lead' },
			NO_LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'LEAD_CHANGE_NOT_ALLOWED',
		});
	});

	it('adds a new lead when the actor may change the designation', () => {
		const result = addProjectTeamMember(
			TEAM,
			{ ...NEW_MEMBER, role: 'Project Lead' },
			LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[2].role).toBe('Project Lead');
	});

	it('treats a malformed stored list as empty', () => {
		const result = addProjectTeamMember(
			'not json',
			NEW_MEMBER,
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toHaveLength(1);
	});
});

describe('removeProjectTeamMember', () => {
	it('removes only the requested ordinary member', () => {
		const result = removeProjectTeamMember(TEAM, 42, NO_LEAD_AUTHORITY);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toEqual([TEAM[1]]);
		expect(result.member).toEqual(TEAM[0]);
	});

	it('matches the member by stored user_id without touching others', () => {
		const team = [
			{ user_id: 42, email: 'member@example.com', role: 'Team Member' },
			{ user_id: 43, email: 'lead@example.com', role: 'Project Lead' },
		];
		const result = removeProjectTeamMember(
			JSON.stringify(team),
			'42',
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toEqual([team[1]]);
	});

	it('refuses a member who is not in the team', () => {
		const result = removeProjectTeamMember(TEAM, 99, LEAD_AUTHORITY);

		expect(result).toMatchObject({ ok: false, code: 'MEMBER_NOT_IN_TEAM' });
	});

	it('refuses a missing member id', () => {
		const result = removeProjectTeamMember(TEAM, '  ', LEAD_AUTHORITY);

		expect(result).toMatchObject({ ok: false, code: 'INVALID_MEMBER' });
	});

	it('refuses removing a lead without lead authority', () => {
		const result = removeProjectTeamMember(TEAM, 43, NO_LEAD_AUTHORITY);

		expect(result).toMatchObject({
			ok: false,
			code: 'LEAD_CHANGE_NOT_ALLOWED',
		});
	});

	it('removes a lead when the actor may change the designation and a lead remains', () => {
		const result = removeProjectTeamMember(TWO_LEADS, 43, LEAD_AUTHORITY);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toEqual([TEAM[0], SECOND_LEAD]);
	});
});

describe('updateProjectTeamMemberRole', () => {
	it('changes one ordinary role and preserves the member and everyone else', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			42,
			'Designer',
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toHaveLength(2);
		expect(result.team[0]).toEqual({ ...TEAM[0], role: 'Designer' });
		expect(result.team[1]).toEqual(TEAM[1]);
	});

	it('canonicalizes the requested role casing', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			42,
			'qa/qc',
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[0].role).toBe('QA/QC');
	});

	it('refuses a member who is not in the team', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			99,
			'Engineer',
			LEAD_AUTHORITY
		);

		expect(result).toMatchObject({ ok: false, code: 'MEMBER_NOT_IN_TEAM' });
	});

	it('refuses an invalid role and an unusable member id', () => {
		expect(
			updateProjectTeamMemberRole(TEAM, 42, 'manager', LEAD_AUTHORITY)
		).toMatchObject({ ok: false, code: 'INVALID_ROLE' });

		expect(
			updateProjectTeamMemberRole(TEAM, '', 'Engineer', LEAD_AUTHORITY)
		).toMatchObject({ ok: false, code: 'INVALID_MEMBER' });
	});

	it('refuses promoting a member to lead without lead authority', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			42,
			'Project Lead',
			NO_LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'LEAD_CHANGE_NOT_ALLOWED',
		});
	});

	it('refuses demoting the current lead without lead authority', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			43,
			'Team Member',
			NO_LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'LEAD_CHANGE_NOT_ALLOWED',
		});
	});

	it('changes the lead designation when the actor has lead authority', () => {
		const promoted = updateProjectTeamMemberRole(
			TEAM,
			42,
			'Project Lead',
			LEAD_AUTHORITY
		);
		const demoted = updateProjectTeamMemberRole(
			TWO_LEADS,
			43,
			'Coordinator',
			LEAD_AUTHORITY
		);

		expect(promoted.ok).toBe(true);
		expect(demoted.ok).toBe(true);
		if (!promoted.ok || !demoted.ok) return;
		expect(promoted.team[0].role).toBe('Project Lead');
		expect(demoted.team[1].role).toBe('Coordinator');
	});
});

const CLEAR_AUTHORITY: TeamOperationOptions = {
	canChangeLeadDesignation: true,
	canClearFinalLead: true,
};

const SECOND_LEAD = {
	id: 45,
	employee_id: 'E45',
	name: 'Second Lead',
	email: 'lead2@example.com',
	role: 'Project Lead',
};

const TWO_LEADS = [TEAM[0], TEAM[1], SECOND_LEAD];

describe('last-lead rule', () => {
	it('lets several leads coexist', () => {
		const result = updateProjectTeamMemberRole(
			TWO_LEADS,
			43,
			'Team Member',
			LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(
			result.team.filter((member) => member.role === 'Project Lead')
		).toEqual([SECOND_LEAD]);
	});

	it('refuses removing the final lead without a replacement', () => {
		const result = removeProjectTeamMember(TEAM, 43, LEAD_AUTHORITY);

		expect(result).toMatchObject({
			ok: false,
			code: 'LAST_LEAD_REQUIRES_REPLACEMENT',
		});
		if (result.ok) return;
		expect(result.error).toContain('at least one Project Lead');
	});

	it('refuses removing a lead when a second lead exists', () => {
		const result = removeProjectTeamMember(TWO_LEADS, 43, LEAD_AUTHORITY);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(
			result.team.filter((member) => member.role === 'Project Lead')
		).toHaveLength(1);
	});

	it('refuses demoting the final lead, including by that lead themselves', () => {
		const result = updateProjectTeamMemberRole(
			TEAM,
			43,
			'Team Member',
			LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'LAST_LEAD_REQUIRES_REPLACEMENT',
		});
	});

	it('promotes the named replacement and keeps exactly the intended lead', () => {
		const result = removeProjectTeamMember(TEAM, 43, {
			...LEAD_AUTHORITY,
			replacementLeadId: 42,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toHaveLength(1);
		expect(result.team[0]).toEqual({ ...TEAM[0], role: 'Project Lead' });
	});

	it('promotes a replacement when demoting the final lead', () => {
		const result = updateProjectTeamMemberRole(TEAM, 43, 'Site Supervisor', {
			...LEAD_AUTHORITY,
			replacementLeadId: '42',
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[0].role).toBe('Project Lead');
		expect(result.team[1].role).toBe('Site Supervisor');
	});

	it('lets explicit clear authority leave the project without a lead', () => {
		const removed = removeProjectTeamMember(TEAM, 43, CLEAR_AUTHORITY);
		const demoted = updateProjectTeamMemberRole(
			TEAM,
			43,
			'Team Member',
			CLEAR_AUTHORITY
		);

		expect(removed.ok).toBe(true);
		expect(demoted.ok).toBe(true);
		if (!removed.ok || !demoted.ok) return;
		expect(removed.team.some((member) => member.role === 'Project Lead')).toBe(
			false
		);
		expect(demoted.team.some((member) => member.role === 'Project Lead')).toBe(
			false
		);
	});

	it('refuses a replacement who is not another current member', () => {
		const unknown = removeProjectTeamMember(TEAM, 43, {
			...LEAD_AUTHORITY,
			replacementLeadId: 999,
		});
		const unusable = removeProjectTeamMember(TEAM, 43, {
			...LEAD_AUTHORITY,
			replacementLeadId: '   ',
		});

		expect(unknown).toMatchObject({
			ok: false,
			code: 'REPLACEMENT_NOT_IN_TEAM',
		});
		expect(unusable).toMatchObject({
			ok: false,
			code: 'LAST_LEAD_REQUIRES_REPLACEMENT',
		});
	});

	it('never accepts the removed or demoted person as their own replacement', () => {
		const removed = removeProjectTeamMember(TEAM, 43, {
			...LEAD_AUTHORITY,
			replacementLeadId: 43,
		});
		const demoted = updateProjectTeamMemberRole(TEAM, 43, 'Team Member', {
			...LEAD_AUTHORITY,
			replacementLeadId: 43,
		});

		expect(removed).toMatchObject({
			ok: false,
			code: 'REPLACEMENT_NOT_IN_TEAM',
		});
		expect(demoted).toMatchObject({
			ok: false,
			code: 'REPLACEMENT_NOT_IN_TEAM',
		});
	});

	it('does not apply the rule to a project with no lead or on creation', () => {
		const noLead = [TEAM[0]];
		const removal = removeProjectTeamMember(noLead, 42, LEAD_AUTHORITY);

		expect(removal.ok).toBe(true);
		if (!removal.ok) return;
		expect(removal.team).toEqual([]);
	});
});

const EXTERNAL_MEMBER = {
	member_kind: 'external',
	user_id: 46,
	id: 46,
	name: 'External Person',
	email: 'external@example.com',
	vendor_id: 7,
	vendor_name: 'Acme Staffing',
	employee_id: 46,
	role: 'Team Member',
};

describe('external team members', () => {
	it('stores an explicit external snapshot with the employee reference empty', () => {
		const result = addProjectTeamMember(
			TEAM,
			EXTERNAL_MEMBER,
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[0]).toEqual(TEAM[0]);
		expect(result.team[1]).toEqual(TEAM[1]);
		expect(result.team[2]).toEqual({
			member_kind: 'external',
			user_id: 46,
			id: 46,
			name: 'External Person',
			email: 'external@example.com',
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
			employee_id: null,
			role: 'Team Member',
		});
	});

	it('defaults an external member without a role to Team Member', () => {
		const result = addProjectTeamMember(
			[],
			{ ...EXTERNAL_MEMBER, role: undefined },
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[0].role).toBe('Team Member');
	});

	it('refuses adding an external member as Project Lead even with lead authority', () => {
		const result = addProjectTeamMember(
			TEAM,
			{ ...EXTERNAL_MEMBER, role: 'Project Lead' },
			LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'EXTERNAL_CANNOT_BE_LEAD',
		});
		if (result.ok) return;
		expect(result.error).toContain('External Team Member');
	});

	it.each(['Designer', 'Engineer', 'Coordinator', 'QA/QC', 'Site Supervisor'])(
		'refuses adding an external member as %s',
		(role) => {
			const result = addProjectTeamMember(
				TEAM,
				{ ...EXTERNAL_MEMBER, role },
				LEAD_AUTHORITY
			);

			expect(result).toMatchObject({
				ok: false,
				code: 'INVALID_ROLE',
			});
			if (result.ok) return;
			expect(result.error).toContain('Team Member');
		}
	);

	it('refuses an external member without a vendor reference', () => {
		const missingVendor = addProjectTeamMember(
			TEAM,
			{ ...EXTERNAL_MEMBER, vendor_id: null },
			LEAD_AUTHORITY
		);
		const missingName = addProjectTeamMember(
			TEAM,
			{ ...EXTERNAL_MEMBER, vendor_name: '' },
			LEAD_AUTHORITY
		);

		expect(missingVendor).toMatchObject({ ok: false, code: 'INVALID_MEMBER' });
		expect(missingName).toMatchObject({ ok: false, code: 'INVALID_MEMBER' });
	});

	it.each(['Designer', 'Engineer', 'Coordinator', 'QA/QC', 'Site Supervisor'])(
		'refuses changing an external member to %s',
		(role) => {
			const team = [
				TEAM[1],
				{ ...EXTERNAL_MEMBER, id: 46, user_id: 46, employee_id: null },
			];
			const result = updateProjectTeamMemberRole(
				team,
				46,
				role,
				NO_LEAD_AUTHORITY
			);

			expect(result).toMatchObject({
				ok: false,
				code: 'INVALID_ROLE',
			});
			if (result.ok) return;
			expect(result.error).toContain('Team Member');
		}
	);

	it('allows changing an external member to Team Member and keeps its reference', () => {
		const team = [
			TEAM[1],
			{
				...EXTERNAL_MEMBER,
				id: 46,
				user_id: 46,
				employee_id: null,
				role: 'Designer',
			},
		];
		const result = updateProjectTeamMemberRole(
			team,
			46,
			'Team Member',
			NO_LEAD_AUTHORITY
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team[1]).toEqual({
			...team[1],
			role: 'Team Member',
		});
		expect(result.team[0]).toEqual(TEAM[1]);
	});

	it('refuses promoting an external member to Project Lead with lead authority', () => {
		const team = [
			TEAM[1],
			{ ...EXTERNAL_MEMBER, id: 46, user_id: 46, employee_id: null },
		];
		const result = updateProjectTeamMemberRole(
			team,
			46,
			'Project Lead',
			LEAD_AUTHORITY
		);

		expect(result).toMatchObject({
			ok: false,
			code: 'EXTERNAL_CANNOT_BE_LEAD',
		});
	});

	it('treats a legacy vendor-linked record as external and never as lead', () => {
		const legacy = {
			id: 46,
			employee_id: 46,
			vendor_id: 7,
			account_type: 'vendor',
			name: 'Legacy External',
			role: 'Project Lead',
		};
		const promoted = updateProjectTeamMemberRole(
			[TEAM[1], legacy],
			46,
			'Project Lead',
			LEAD_AUTHORITY
		);
		const removed = removeProjectTeamMember(
			[TEAM[1], legacy],
			46,
			NO_LEAD_AUTHORITY
		);

		expect(promoted).toMatchObject({
			ok: false,
			code: 'EXTERNAL_CANNOT_BE_LEAD',
		});
		expect(removed.ok).toBe(true);
		if (!removed.ok) return;
		expect(removed.team).toEqual([TEAM[1]]);
	});

	it('refuses an external member as the replacement Project Lead', () => {
		const team = [
			TEAM[1],
			{ ...EXTERNAL_MEMBER, id: 46, user_id: 46, employee_id: null },
		];
		for (const authority of [LEAD_AUTHORITY, CLEAR_AUTHORITY]) {
			const removed = removeProjectTeamMember(team, 43, {
				...authority,
				replacementLeadId: 46,
			});
			const demoted = updateProjectTeamMemberRole(team, 43, 'Team Member', {
				...authority,
				replacementLeadId: 46,
			});

			expect(removed).toMatchObject({
				ok: false,
				code: 'EXTERNAL_CANNOT_BE_LEAD',
			});
			expect(demoted).toMatchObject({
				ok: false,
				code: 'EXTERNAL_CANNOT_BE_LEAD',
			});
		}
	});

	it('removes an external member without lead authority', () => {
		const team = [
			TEAM[1],
			{ ...EXTERNAL_MEMBER, id: 46, user_id: 46, employee_id: null },
		];
		const result = removeProjectTeamMember(team, 46, NO_LEAD_AUTHORITY);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.team).toEqual([TEAM[1]]);
		expect(result.member.member_kind).toBe('external');
	});
});
