import { describe, expect, it } from 'vitest';
import {
	DEFAULT_LEAD_POLICY,
	normalizeLeadPolicy,
	resolveProjectRights,
	type ProjectRightsUser,
} from './policy';
import {
	PROJECT_PERMISSION_SECTIONS,
	buildProjectScopesPayload,
	buildSectionPayload,
	type FieldPermissionLevel,
} from './permission-config';
import {
	PROJECT_ACTIONS,
	type ProjectAction,
	type ProjectScope,
} from './grants';
import { MEMBER_READ_SECTIONS, WORK_SECTION_IDS } from './sections';

const TEAM = [
	{ id: 42, name: 'Member', email: 'member@example.com', role: 'Team Member' },
	{ id: 43, name: 'Lead', email: 'lead@example.com', role: 'Project Lead' },
];

function user(overrides: Partial<ProjectRightsUser> = {}): ProjectRightsUser {
	return {
		id: 42,
		email: 'member@example.com',
		is_super_admin: false,
		permissions: [],
		role_permissions: [],
		merged_permissions: [],
		field_permissions: {},
		...overrides,
	};
}

function withScopes(scopes: Record<string, string>) {
	return { projectScopes: { projects: scopes } };
}

/**
 * Build the exact `field_permissions` tree the permission editor saves.
 * Sections and fields come from the shared config, not from a hand-written
 * fixture, so the round-trip follows the editor's shape.
 */
function editorFieldPermissions(
	grantedActions: ProjectAction[],
	scopes: Partial<Record<ProjectAction, ProjectScope>>,
	sectionPermission: FieldPermissionLevel = 'hidden'
) {
	const fieldState: Record<string, Record<string, FieldPermissionLevel>> = {};
	const enabledState: Record<string, boolean> = {};
	for (const [sectionKey, section] of Object.entries(
		PROJECT_PERMISSION_SECTIONS
	)) {
		fieldState[sectionKey] = {};
		enabledState[sectionKey] = true;
		for (const fieldKey of Object.keys(section.fields)) {
			fieldState[sectionKey][fieldKey] = sectionPermission;
		}
	}

	return {
		modules: {
			projects: {
				enabled: true,
				name: 'Projects',
				category: 'module',
				crud: Object.fromEntries(
					PROJECT_ACTIONS.map((action) => [
						action,
						grantedActions.includes(action),
					])
				),
				sections: buildSectionPayload(
					PROJECT_PERMISSION_SECTIONS,
					fieldState,
					enabledState
				),
			},
		},
		projectScopes: {
			projects: buildProjectScopesPayload(scopes, grantedActions),
		},
	};
}

function editorSectionPermissions(
	overrides: Record<string, Record<string, FieldPermissionLevel>>
) {
	const fieldState: Record<string, Record<string, FieldPermissionLevel>> = {};
	const enabledState: Record<string, boolean> = {};
	for (const [sectionKey, section] of Object.entries(
		PROJECT_PERMISSION_SECTIONS
	)) {
		fieldState[sectionKey] = {};
		enabledState[sectionKey] = true;
		for (const fieldKey of Object.keys(section.fields)) {
			fieldState[sectionKey][fieldKey] =
				overrides[sectionKey]?.[fieldKey] ?? 'hidden';
		}
	}
	return buildSectionPayload(
		PROJECT_PERMISSION_SECTIONS,
		fieldState,
		enabledState
	);
}

describe('resolveProjectRights workspace entry', () => {
	it('opens for an ordinary team member without any project grant', () => {
		const rights = resolveProjectRights({
			user: user(),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.isMember).toBe(true);
		expect(rights.isLead).toBe(false);
		expect(rights.readableSections).toEqual([
			'scope',
			'project_schedule',
			'project_team',
			'documents_received',
			'documents_issued',
			'query_log',
			'assumption',
			'lessons_learnt',
			'discussion',
			'upload_documents',
		]);
		expect(rights.editableSections).toEqual([]);
		expect(rights.canManageTeam).toBe(false);
	});

	it('opens for a project lead without any project permission grant', () => {
		const rights = resolveProjectRights({
			user: user({ id: 43, email: 'lead@example.com' }),
			project: { project_team: JSON.stringify(TEAM) },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.isLead).toBe(true);
		expect(rights.readableSections).toHaveLength(16);
		expect(rights.editableSections).toHaveLength(16);
		expect(rights.canManageTeam).toBe(true);
		expect(rights.canChangeLeadDesignation).toBe(true);
		expect(rights.canPerform).toEqual({
			create: false,
			delete: false,
			close: false,
			reopen: false,
		});
	});

	it('denies an authenticated user with no relationship and no grant', () => {
		const rights = resolveProjectRights({
			user: user({ id: 99, email: 'stranger@example.com' }),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(false);
		expect(rights.readableSections).toEqual([]);
	});

	it('does not treat an activity assignment as membership', () => {
		// The policy has no assignment input; relationships come from the team list.
		const rights = resolveProjectRights({
			user: user({ id: 77, email: 'assignee@example.com' }),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(false);
	});

	it('gives a super admin the workspace without membership', () => {
		const rights = resolveProjectRights({
			user: user({ id: 1, email: 'root@example.com', is_super_admin: true }),
			project: { project_team: [] },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.readableSections).toHaveLength(16);
		expect(rights.editableSections).toHaveLength(16);
		expect(rights.canPerform).toEqual({
			create: true,
			delete: true,
			close: true,
			reopen: true,
		});
		expect(rights.canManageTeam).toBe(true);
	});
});

describe('resolveProjectRights external team members', () => {
	const EXTERNAL_TEAM = [
		{
			member_kind: 'external',
			user_id: 77,
			employee_id: null,
			vendor_id: 9,
			vendor_name: 'Acme Staffing',
			name: 'External Person',
			email: 'external@example.com',
			role: 'Team Member',
		},
		...TEAM,
	];
	const externalUser = user({
		id: 77,
		email: 'external@example.com',
	});

	it('grants activity participation only and denies workspace access', () => {
		const rights = resolveProjectRights({
			user: externalUser,
			project: { project_team: EXTERNAL_TEAM },
		});

		expect(rights.canOpen).toBe(false);
		expect(rights.canParticipate).toBe(true);
		expect(rights.isMember).toBe(false);
		expect(rights.isExternalTeamMember).toBe(true);
		expect(rights.isLead).toBe(false);
		expect(rights.canContribute).toBe(false);
		expect(rights.readableSections).toEqual([]);
		expect(rights.editableSections).toEqual([]);
		expect(
			Object.values(rights.sections).every(
				(section) => !section.read && !section.edit
			)
		).toBe(true);
		expect(rights.canManageTeam).toBe(false);
		expect(rights.canChangeLeadDesignation).toBe(false);
		expect(rights.canClearFinalLead).toBe(false);
		expect(rights.canAssignActivity).toBe(false);
		expect(rights.canPerform).toEqual({
			create: false,
			delete: false,
			close: false,
			reopen: false,
		});
	});

	it('treats a legacy vendor-linked member as external participation only', () => {
		const legacyTeam = [
			{
				id: 77,
				employee_id: 77,
				vendor_id: 9,
				vendor_name: 'Acme Staffing',
				email: 'external@example.com',
				role: 'Project Lead',
			},
			...TEAM,
		];

		const rights = resolveProjectRights({
			user: externalUser,
			project: { project_team: JSON.stringify(legacyTeam) },
		});

		expect(rights.canOpen).toBe(false);
		expect(rights.canParticipate).toBe(true);
		expect(rights.isMember).toBe(false);
		expect(rights.isExternalTeamMember).toBe(true);
		expect(rights.isLead).toBe(false);
		expect(rights.readableSections).toEqual([]);
		expect(rights.canManageTeam).toBe(false);
		expect(rights.canAssignActivity).toBe(false);
	});

	it('keeps an internal member with an explicit employee kind unchanged', () => {
		const rights = resolveProjectRights({
			user: user(),
			project: {
				project_team: [{ ...TEAM[0], member_kind: 'employee' }, TEAM[1]],
			},
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.canParticipate).toBe(true);
		expect(rights.isMember).toBe(true);
		expect(rights.isExternalTeamMember).toBe(false);
		expect(rights.readableSections).toContain('project_team');
	});

	it('keeps an internal lead unchanged alongside external members', () => {
		const rights = resolveProjectRights({
			user: user({ id: 43, email: 'lead@example.com' }),
			project: { project_team: EXTERNAL_TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.isLead).toBe(true);
		expect(rights.isMember).toBe(true);
		expect(rights.isExternalTeamMember).toBe(false);
		expect(rights.canManageTeam).toBe(true);
		expect(rights.canAssignActivity).toBe(true);
		expect(rights.editableSections).toHaveLength(16);
	});
});

describe('resolveProjectRights scopes', () => {
	it('read scope led opens a led project and reads every work section', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 43,
				email: 'lead@example.com',
				merged_permissions: ['projects:read'],
				field_permissions: withScopes({ read: 'led' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.directScopes.read).toBe('led');
		expect(rights.readableSections).toHaveLength(16);
		// Lead policy still grants edit rights on led projects.
		expect(rights.editableSections).toHaveLength(16);
	});

	it('fails a missing grant scope closed to led', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:read'],
				field_permissions: {},
			}),
			project: { project_team: TEAM },
		});

		// Member keeps entry, but the grant's narrowest scope is led.
		expect(rights.canOpen).toBe(true);
		expect(rights.directScopes.read).toBe('led');
		expect(rights.readableSections).toEqual([
			'scope',
			'project_schedule',
			'project_team',
			'documents_received',
			'documents_issued',
			'query_log',
			'assumption',
			'lessons_learnt',
			'discussion',
			'upload_documents',
		]);
	});

	it('read scope assigned covers every member and reads all sections', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:read'],
				field_permissions: withScopes({ read: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.readableSections).toHaveLength(16);
		expect(rights.editableSections).toEqual([]);
	});

	it('read scope all covers a non-member', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 99,
				email: 'viewer@example.com',
				merged_permissions: ['projects:read'],
				field_permissions: withScopes({ read: 'all' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.readableSections).toHaveLength(16);
		expect(rights.editableSections).toEqual([]);
	});

	it('update scope grants edit only inside its scope', () => {
		const scoped = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:update'],
				field_permissions: withScopes({ update: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});
		const outside = resolveProjectRights({
			user: user({
				id: 99,
				email: 'outside@example.com',
				merged_permissions: ['projects:update'],
				field_permissions: withScopes({ update: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(scoped.editableSections).toHaveLength(16);
		expect(outside.canOpen).toBe(false);
		expect(outside.editableSections).toEqual([]);
	});

	it('assign scope manages the team and may change the lead designation', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.canManageTeam).toBe(true);
		expect(rights.canChangeLeadDesignation).toBe(true);
		expect(rights.readableSections).toContain('project_team');
		// Team authority is not a general update grant.
		expect(rights.editableSections).toEqual([]);
	});

	it('gives an assign-only manager the team section and nothing else', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 99,
				email: 'assigner@example.com',
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'all' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.isMember).toBe(false);
		expect(rights.canManageTeam).toBe(true);
		expect(rights.canChangeLeadDesignation).toBe(true);
		expect(rights.readableSections).toEqual(['project_team']);
		expect(rights.editableSections).toEqual([]);
	});

	it('keeps an update-only user out of team management', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:update'],
				field_permissions: withScopes({ update: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.editableSections).toHaveLength(16);
		expect(rights.canManageTeam).toBe(false);
		expect(rights.canChangeLeadDesignation).toBe(false);
		expect(rights.canClearFinalLead).toBe(false);
	});

	it('does not let lead-only authority clear the final lead', () => {
		const rights = resolveProjectRights({
			user: user({ id: 43, email: 'lead@example.com' }),
			project: { project_team: JSON.stringify(TEAM) },
		});

		expect(rights.isLead).toBe(true);
		expect(rights.canManageTeam).toBe(true);
		expect(rights.canChangeLeadDesignation).toBe(true);
		expect(rights.canClearFinalLead).toBe(false);
	});

	it('lets an explicit assign scope clear the final lead', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canManageTeam).toBe(true);
		expect(rights.canClearFinalLead).toBe(true);
	});

	it('lets a super admin clear the final lead', () => {
		const rights = resolveProjectRights({
			user: user({ is_super_admin: true }),
			project: { project_team: TEAM },
		});

		expect(rights.canClearFinalLead).toBe(true);
	});

	it('keeps the team section readable for a manager who hides it', () => {
		const rights = resolveProjectRights({
			user: user({
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'all' }),
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { project_team: 'hidden' } },
		});

		expect(rights.canManageTeam).toBe(true);
		expect(rights.sections.project_team.read).toBe(true);
		expect(rights.sections.project_team.edit).toBe(false);
	});

	it.each([
		['close', 'canPerform.close'],
		['reopen', 'canPerform.reopen'],
		['delete', 'canPerform.delete'],
	] as const)(
		'%s scope all enables only that lifecycle action',
		(action, path) => {
			const rights = resolveProjectRights({
				user: user({
					merged_permissions: [`projects:${action}`],
					field_permissions: withScopes({ [action]: 'all' }),
				}),
				project: { project_team: TEAM },
			});

			const value = path
				.split('.')
				.reduce<Record<string, unknown> | undefined>(
					(current, key) =>
						current?.[key] as Record<string, unknown> | undefined,
					rights as unknown as Record<string, unknown>
				);
			expect(value).toBe(true);
			expect(rights.canPerform.create).toBe(false);
		}
	);
});

describe('resolveProjectRights contribution', () => {
	const contributionSections = [
		'query_log',
		'assumption',
		'discussion',
		'lessons_learnt',
	] as const;

	it('lets an ordinary team member contribute without edit rights', () => {
		const rights = resolveProjectRights({
			user: user(),
			project: { project_team: TEAM },
		});

		expect(rights.isMember).toBe(true);
		expect(rights.canContribute).toBe(true);
		// Read is the member baseline; child workflows still accept entries.
		for (const section of contributionSections) {
			expect(rights.sections[section].read).toBe(true);
			expect(rights.sections[section].edit).toBe(false);
		}
	});

	it('lets a project lead contribute', () => {
		const rights = resolveProjectRights({
			user: user({ id: 43, email: 'lead@example.com' }),
			project: { project_team: TEAM },
		});

		expect(rights.isLead).toBe(true);
		expect(rights.canContribute).toBe(true);
	});

	it('lets a super admin contribute without membership', () => {
		const rights = resolveProjectRights({
			user: user({ is_super_admin: true }),
			project: { project_team: [] },
		});

		expect(rights.isMember).toBe(false);
		expect(rights.canContribute).toBe(true);
	});

	it('denies a read-only grant even when it opens the workspace', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 99,
				email: 'reader@example.com',
				merged_permissions: ['projects:read'],
				field_permissions: {
					...withScopes({ read: 'all' }),
					modules: {
						projects: {
							enabled: true,
							sections: {
								query_log: {
									enabled: true,
									fields: {
										query_description: { permission: 'view' },
									},
								},
							},
						},
					},
				},
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(true);
		expect(rights.sections.query_log.read).toBe(true);
		expect(rights.canContribute).toBe(false);
	});

	it('allows an explicit update grant inside its scope', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 99,
				email: 'editor@example.com',
				merged_permissions: ['projects:update'],
				field_permissions: withScopes({ update: 'all' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.isMember).toBe(false);
		expect(rights.canContribute).toBe(true);
	});

	it('denies an update grant whose scope excludes the project', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 99,
				email: 'outside@example.com',
				merged_permissions: ['projects:update'],
				field_permissions: withScopes({ update: 'assigned' }),
			}),
			project: { project_team: TEAM },
		});

		expect(rights.canOpen).toBe(false);
		expect(rights.canContribute).toBe(false);
	});

	it('denies a user holding only financial or team-management grants', () => {
		const assignOnly = resolveProjectRights({
			user: user({
				id: 99,
				email: 'assigner@example.com',
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'all' }),
			}),
			project: { project_team: TEAM },
		});
		const financialOnly = resolveProjectRights({
			user: user({ id: 98, email: 'finance@example.com' }),
			project: { project_team: TEAM },
			financialPermissions: {
				quotation: true,
				purchase_order: true,
				invoice: true,
			},
		});

		expect(assignOnly.canOpen).toBe(true);
		expect(assignOnly.canContribute).toBe(false);
		expect(financialOnly.canOpen).toBe(false);
		expect(financialOnly.canContribute).toBe(false);
	});
});

describe('resolveProjectRights sections', () => {
	it('applies a hidden lead policy section and a view-only section', () => {
		const rights = resolveProjectRights({
			user: user({ id: 43, email: 'lead@example.com' }),
			project: { project_team: TEAM },
			leadPolicy: {
				sections: { project_details: 'hidden', scope: 'view' },
			},
		});

		expect(rights.sections.project_details).toEqual({
			read: false,
			edit: false,
		});
		expect(rights.sections.scope).toEqual({ read: true, edit: false });
		expect(rights.readableSections).not.toContain('project_details');
		expect(rights.editableSections).not.toContain('scope');
		expect(rights.editableSections).toContain('documents_issued');
	});

	it('adds an explicit section that the lead policy hides', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 43,
				email: 'lead@example.com',
				field_permissions: {
					modules: {
						projects: {
							enabled: true,
							sections: {
								project_details: {
									enabled: true,
									fields: {
										name: { permission: 'edit' },
									},
								},
							},
						},
					},
				},
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { project_details: 'hidden' } },
		});

		expect(rights.sections.project_details.read).toBe(true);
		// The explicit edit still needs the update action in scope.
		expect(rights.sections.project_details.edit).toBe(false);
	});

	it('does not let explicit edit sections bypass the update action', () => {
		const rights = resolveProjectRights({
			user: user({
				field_permissions: {
					modules: {
						projects: {
							enabled: true,
							sections: {
								scope: {
									enabled: true,
									fields: { scope_of_work: { permission: 'edit' } },
								},
							},
						},
					},
				},
			}),
			project: { project_team: TEAM },
		});

		expect(rights.sections.scope.read).toBe(true);
		expect(rights.sections.scope.edit).toBe(false);
	});
});

describe('resolveProjectRights commercial and financial rights', () => {
	const fieldPermissions = {
		modules: {
			projects: {
				enabled: true,
				sections: {
					commercial: {
						enabled: true,
						fields: {
							budget: { permission: 'view' },
							profitability: { permission: 'edit' },
							project_value: { permission: 'hidden' },
						},
					},
				},
			},
		},
	};

	it('maps commercial field permissions to protected columns', () => {
		const rights = resolveProjectRights({
			user: user({ field_permissions: fieldPermissions }),
			project: { project_team: TEAM },
		});

		expect(rights.commercial.view).toEqual([
			'budget',
			'profitability_estimate',
		]);
		expect(rights.commercial.edit).toEqual(['profitability_estimate']);
	});

	it('shows every commercial column to a super admin', () => {
		const rights = resolveProjectRights({
			user: user({ is_super_admin: true }),
			project: { project_team: [] },
		});

		expect(rights.commercial.view).toEqual(
			expect.arrayContaining([
				'budget',
				'project_value',
				'cost_to_company',
				'profitability_estimate',
				'actual_profit_loss',
			])
		);
	});

	it('carries financial areas without granting workspace entry', () => {
		const rights = resolveProjectRights({
			user: user({ id: 99, email: 'finance@example.com' }),
			project: { project_team: TEAM },
			financialPermissions: { quotation: true },
		});

		expect(rights.financialAreas).toEqual({
			quotation: true,
			purchase_order: false,
			invoice: false,
		});
		expect(rights.canOpen).toBe(false);
	});

	it('does not reveal commercial columns for a document grant alone', () => {
		const rights = resolveProjectRights({
			user: user({ id: 42, email: 'member@example.com' }),
			project: { project_team: TEAM },
			financialPermissions: {
				quotation: true,
				purchase_order: true,
				invoice: true,
			},
		});

		expect(rights.financialAreas).toEqual({
			quotation: true,
			purchase_order: true,
			invoice: true,
		});
		expect(rights.commercial).toEqual({ view: [], edit: [] });
		expect(rights.canOpen).toBe(true);
	});
});

describe('resolveProjectRights payroll rights', () => {
	it('grants no payroll access without a payroll permission', () => {
		const rights = resolveProjectRights({
			user: user(),
			project: { project_team: TEAM },
		});

		expect(rights.payroll).toEqual({ read: false, update: false });
	});

	it('carries payroll:read and payroll:update independently', () => {
		const reader = resolveProjectRights({
			user: user({ merged_permissions: ['payroll:read'] }),
			project: { project_team: TEAM },
		});
		const updater = resolveProjectRights({
			user: user({ merged_permissions: ['payroll:update'] }),
			project: { project_team: TEAM },
		});

		expect(reader.payroll).toEqual({ read: true, update: false });
		expect(updater.payroll).toEqual({ read: false, update: true });
	});

	it('reads the enabled payroll module crud flags', () => {
		const rights = resolveProjectRights({
			user: user({
				field_permissions: {
					modules: {
						payroll: {
							enabled: true,
							crud: { read: true, update: false },
						},
					},
				},
			}),
			project: { project_team: TEAM },
		});

		expect(rights.payroll).toEqual({ read: true, update: false });
	});

	it('uses the canonical parser shapes for module crud grants', () => {
		// Enabled module with a truthy (non-boolean) crud flag counts, exactly
		// as `checkPermission` reads it on the billing/legacy surfaces.
		const enabled = resolveProjectRights({
			user: user({
				field_permissions: {
					modules: {
						payroll: {
							enabled: true,
							crud: { read: 'view' },
						},
					},
				},
			}),
			project: { project_team: TEAM },
		});
		expect(enabled.payroll).toEqual({ read: true, update: false });

		// A module without `enabled` grants nothing, and a direct
		// `permissions` entry outside `merged_permissions` grants nothing —
		// the canonical parser is the only payroll shape, so project detail
		// can never expose wages another surface would withhold.
		const disabled = resolveProjectRights({
			user: user({
				permissions: ['payroll:read'],
				field_permissions: {
					modules: {
						payroll: {
							crud: { read: true, update: true },
						},
					},
				},
			}),
			project: { project_team: TEAM },
		});
		expect(disabled.payroll).toEqual({ read: false, update: false });
	});

	it('gives a super admin both payroll actions', () => {
		const rights = resolveProjectRights({
			user: user({ is_super_admin: true }),
			project: { project_team: TEAM },
		});

		expect(rights.payroll).toEqual({ read: true, update: true });
	});
});

describe('DEFAULT_LEAD_POLICY', () => {
	it('starts with every work section editable', () => {
		expect(Object.values(DEFAULT_LEAD_POLICY.sections)).toEqual(
			Array.from({ length: 16 }, () => 'edit')
		);
	});
});

describe('editor payload round-trip', () => {
	const lead = { id: 43, email: 'lead@example.com' };
	const member = { id: 42, email: 'member@example.com' };
	const stranger = { id: 99, email: 'stranger@example.com' };

	function rightsFor(
		actor: { id: number; email: string },
		granted: ProjectAction[],
		scopes: Partial<Record<ProjectAction, ProjectScope>>
	) {
		return resolveProjectRights({
			user: user({
				...actor,
				merged_permissions: granted.map((action) => `projects:${action}`),
				// Round-trip through JSON, as the database column stores it.
				field_permissions: JSON.parse(
					JSON.stringify(editorFieldPermissions(granted, scopes))
				),
			}),
			project: { project_team: TEAM },
		});
	}

	it('honours read scope led for a lead and refuses a non-lead member', () => {
		const inside = rightsFor(lead, ['read'], { read: 'led' });
		const outside = rightsFor(member, ['read'], { read: 'led' });

		expect(inside.canOpen).toBe(true);
		expect(inside.readableSections).toHaveLength(16);
		// The member keeps the baseline membership view, not the grant.
		expect(outside.readableSections).toHaveLength(10);
	});

	it('honours read scope assigned inside the team and refuses a stranger', () => {
		const inside = rightsFor(member, ['read'], { read: 'assigned' });
		const outside = rightsFor(stranger, ['read'], { read: 'assigned' });

		expect(inside.readableSections).toHaveLength(16);
		expect(outside.canOpen).toBe(false);
		expect(outside.readableSections).toEqual([]);
	});

	it('honours read scope all for a user with no relationship', () => {
		const rights = rightsFor(stranger, ['read'], { read: 'all' });

		expect(rights.canOpen).toBe(true);
		expect(rights.readableSections).toHaveLength(16);
	});

	it('honours update scope assigned inside the team and refuses a stranger', () => {
		const inside = rightsFor(member, ['update'], { update: 'assigned' });
		const outside = rightsFor(stranger, ['update'], { update: 'assigned' });

		expect(inside.editableSections).toHaveLength(16);
		expect(outside.canOpen).toBe(false);
		expect(outside.editableSections).toEqual([]);
	});

	it('honours update scope led for a lead and refuses a non-lead member', () => {
		const inside = rightsFor(lead, ['update'], { update: 'led' });
		const outside = rightsFor(member, ['update'], { update: 'led' });

		expect(inside.editableSections).toHaveLength(16);
		expect(outside.editableSections).toEqual([]);
	});

	it('honours update scope all for a user with no relationship', () => {
		const rights = rightsFor(stranger, ['update'], { update: 'all' });

		expect(rights.canOpen).toBe(true);
		expect(rights.editableSections).toHaveLength(16);
	});

	it('honours assign scope assigned inside the team and refuses a stranger', () => {
		const inside = rightsFor(member, ['assign'], { assign: 'assigned' });
		const outside = rightsFor(stranger, ['assign'], { assign: 'assigned' });

		expect(inside.canManageTeam).toBe(true);
		expect(outside.canManageTeam).toBe(false);
		expect(outside.canOpen).toBe(false);
	});

	it('honours assign scope led for a lead and refuses a non-lead member', () => {
		const inside = rightsFor(lead, ['assign'], { assign: 'led' });
		const outside = rightsFor(member, ['assign'], { assign: 'led' });

		expect(inside.canManageTeam).toBe(true);
		expect(outside.canManageTeam).toBe(false);
	});

	it('honours assign scope all for a user with no relationship', () => {
		const rights = rightsFor(stranger, ['assign'], { assign: 'all' });

		expect(rights.canManageTeam).toBe(true);
	});

	it.each(['close', 'reopen', 'delete'] as const)(
		'honours %s scope assigned inside the team and refuses a stranger',
		(action) => {
			const inside = rightsFor(member, [action], { [action]: 'assigned' });
			const outside = rightsFor(stranger, [action], { [action]: 'assigned' });

			expect(inside.canPerform[action]).toBe(true);
			expect(outside.canPerform[action]).toBe(false);
		}
	);

	it.each(['close', 'reopen', 'delete'] as const)(
		'honours %s scope led for a lead and refuses a non-lead member',
		(action) => {
			const inside = rightsFor(lead, [action], { [action]: 'led' });
			const outside = rightsFor(member, [action], { [action]: 'led' });

			expect(inside.canPerform[action]).toBe(true);
			expect(outside.canPerform[action]).toBe(false);
			// The member's own membership still opens the workspace.
			expect(outside.isMember).toBe(true);
		}
	);

	it.each(['close', 'reopen', 'delete'] as const)(
		'honours %s scope all for a user with no relationship',
		(action) => {
			const inside = rightsFor(stranger, [action], { [action]: 'all' });
			const outside = rightsFor(stranger, [action], { [action]: 'led' });

			expect(inside.canPerform[action]).toBe(true);
			expect(outside.canPerform[action]).toBe(false);
		}
	);

	it('treats a granted action without a saved scope as led, not all', () => {
		const memberRights = resolveProjectRights({
			user: user({
				...member,
				merged_permissions: ['projects:update'],
				field_permissions: editorFieldPermissions(['update'], {}),
			}),
			project: { project_team: TEAM },
		});
		const leadRights = resolveProjectRights({
			user: user({
				...lead,
				merged_permissions: ['projects:update'],
				field_permissions: editorFieldPermissions(['update'], {}),
			}),
			project: { project_team: TEAM },
		});

		expect(memberRights.directScopes.update).toBe('led');
		expect(memberRights.editableSections).toEqual([]);
		expect(leadRights.directScopes.update).toBe('led');
		expect(leadRights.editableSections).toHaveLength(16);
	});
});

describe('editor payload section enforcement', () => {
	it('adds a read-only section that the shared lead policy hides', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 43,
				email: 'lead@example.com',
				field_permissions: {
					modules: {
						projects: {
							enabled: true,
							sections: editorSectionPermissions({
								project_details: { project_name: 'view' },
							}),
						},
					},
				},
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { project_details: 'hidden' } },
		});

		expect(rights.sections.project_details).toEqual({
			read: true,
			edit: false,
		});
	});

	it('adds an editable section that the shared lead policy hides when update is in scope', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 43,
				email: 'lead@example.com',
				merged_permissions: ['projects:update'],
				field_permissions: {
					modules: {
						projects: {
							enabled: true,
							sections: editorSectionPermissions({
								scope: { original_scope: 'edit' },
							}),
						},
					},
					projectScopes: { projects: { update: 'led' } },
				},
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { scope: 'hidden' } },
		});

		expect(rights.sections.scope).toEqual({ read: true, edit: true });
	});

	it('grants nothing for a hidden section field permission', () => {
		const rights = resolveProjectRights({
			user: user({
				id: 43,
				email: 'lead@example.com',
				field_permissions: {
					modules: {
						projects: {
							enabled: true,
							sections: editorSectionPermissions({
								project_details: { project_name: 'hidden' },
							}),
						},
					},
				},
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { project_details: 'hidden' } },
		});

		expect(rights.sections.project_details).toEqual({
			read: false,
			edit: false,
		});
		expect(rights.readableSections).not.toContain('project_details');
	});
});

describe('every configurable work section is enforced', () => {
	it.each(WORK_SECTION_IDS)(
		'grants read for the %s section through its saved field permission',
		(sectionId) => {
			const section = PROJECT_PERMISSION_SECTIONS[sectionId];
			expect(section).toBeDefined();
			const [firstField] = Object.keys(section.fields);
			expect(firstField).toBeDefined();

			const rights = resolveProjectRights({
				user: user({
					id: 99,
					email: 'outside@example.com',
					field_permissions: {
						modules: {
							projects: {
								enabled: true,
								sections: editorSectionPermissions({
									[sectionId]: { [firstField]: 'view' },
								}),
							},
						},
					},
				}),
				project: { project_team: TEAM },
				leadPolicy: { sections: { [sectionId]: 'hidden' } },
			});

			expect(rights.sections[sectionId]).toEqual({
				read: true,
				edit: false,
			});
		}
	);
});

describe('canAssignActivity authority', () => {
	const member = { id: 42, email: 'member@example.com' };
	const lead = { id: 43, email: 'lead@example.com' };
	const stranger = { id: 99, email: 'stranger@example.com' };

	function rightsFor(
		actor: { id: number; email: string },
		granted: ProjectAction[] = [],
		scopes: Partial<Record<ProjectAction, ProjectScope>> = {}
	) {
		return resolveProjectRights({
			user: user({
				...actor,
				merged_permissions: granted.map((action) => `projects:${action}`),
				field_permissions: withScopes(scopes),
			}),
			project: { project_team: TEAM },
		});
	}

	it('grants a super admin assignment authority', () => {
		const rights = resolveProjectRights({
			user: user({ id: 1, email: 'root@example.com', is_super_admin: 1 }),
			project: { project_team: [] },
		});

		expect(rights.canAssignActivity).toBe(true);
	});

	it('grants a lead assignment authority through the lead policy', () => {
		expect(rightsFor(lead).canAssignActivity).toBe(true);
	});

	it.each(['view', 'hidden'] as const)(
		'does not let a lead assign when the policy makes project_activity %s',
		(setting) => {
			const rights = resolveProjectRights({
				user: user({
					...lead,
					merged_permissions: [],
					field_permissions: {},
				}),
				project: { project_team: TEAM },
				leadPolicy: { sections: { project_activity: setting } },
			});

			expect(rights.isLead).toBe(true);
			expect(rights.sections.project_activity.read).toBe(setting === 'view');
			expect(rights.sections.project_activity.edit).toBe(false);
			expect(rights.canAssignActivity).toBe(false);
		}
	);

	it('keeps an explicit assign grant for a lead whose activity section is view-only', () => {
		const rights = resolveProjectRights({
			user: user({
				...lead,
				merged_permissions: ['projects:assign'],
				field_permissions: withScopes({ assign: 'all' }),
			}),
			project: { project_team: TEAM },
			leadPolicy: { sections: { project_activity: 'view' } },
		});

		expect(rights.sections.project_activity.edit).toBe(false);
		expect(rights.canAssignActivity).toBe(true);
	});

	it('does not let a non-lead member assign without a grant', () => {
		expect(rightsFor(member).canAssignActivity).toBe(false);
	});

	it('does not let an unrelated authenticated user assign', () => {
		const rights = rightsFor(stranger);
		expect(rights.canOpen).toBe(false);
		expect(rights.canAssignActivity).toBe(false);
	});

	it('does not let a read grant assign', () => {
		expect(
			rightsFor(member, ['read'], { read: 'assigned' }).canAssignActivity
		).toBe(false);
		expect(
			rightsFor(stranger, ['read'], { read: 'all' }).canAssignActivity
		).toBe(false);
	});

	it('grants explicit assign scope to a member', () => {
		expect(
			rightsFor(member, ['assign'], { assign: 'assigned' }).canAssignActivity
		).toBe(true);
	});

	it('grants explicit assign scope to a non-member when the scope is all', () => {
		expect(
			rightsFor(stranger, ['assign'], { assign: 'all' }).canAssignActivity
		).toBe(true);
	});

	it('grants an update grant in scope', () => {
		expect(
			rightsFor(member, ['update'], { update: 'assigned' }).canAssignActivity
		).toBe(true);
		expect(
			rightsFor(lead, ['update'], { update: 'led' }).canAssignActivity
		).toBe(true);
	});

	it('refuses an update grant whose scope does not cover the actor', () => {
		const rights = rightsFor(member, ['update'], { update: 'led' });
		expect(rights.canAssignActivity).toBe(false);
	});
});

describe('one shared lead policy across projects', () => {
	const lead = user({ id: 43, email: 'lead@example.com' });
	const storedPolicy = normalizeLeadPolicy({
		sections: {
			project_details: 'hidden',
			scope: 'view',
			documents_issued: 'edit',
		},
	});

	it('resolves identical rights for every project the actor leads', () => {
		const first = resolveProjectRights({
			user: lead,
			project: { project_team: TEAM },
			leadPolicy: storedPolicy,
		});
		// A second project stores the team as a JSON string, as the column does.
		const second = resolveProjectRights({
			user: lead,
			project: { project_team: JSON.stringify(TEAM) },
			leadPolicy: storedPolicy,
		});

		expect(second.sections).toEqual(first.sections);
		expect(second.readableSections).toEqual(first.readableSections);
		expect(second.editableSections).toEqual(first.editableSections);
		expect(first.sections.project_details).toEqual({
			read: false,
			edit: false,
		});
		expect(first.sections.scope).toEqual({ read: true, edit: false });
		expect(first.sections.documents_issued).toEqual({
			read: true,
			edit: true,
		});
	});

	it('applies the one stored policy to a lead of a different project', () => {
		const policy = normalizeLeadPolicy({ sections: { scope: 'hidden' } });
		const otherLead = user({ id: 44, email: 'other-lead@example.com' });
		const otherTeam = [
			{ id: 44, email: 'other-lead@example.com', role: 'Project Lead' },
		];

		const first = resolveProjectRights({
			user: lead,
			project: { project_team: TEAM },
			leadPolicy: policy,
		});
		const second = resolveProjectRights({
			user: otherLead,
			project: { project_team: otherTeam },
			leadPolicy: policy,
		});

		expect(first.sections.scope).toEqual({ read: false, edit: false });
		expect(second.sections.scope).toEqual({ read: false, edit: false });
		expect(second.sections.documents_issued).toEqual({
			read: true,
			edit: true,
		});
	});
});

describe('lead policy leaves the ordinary member section set unchanged', () => {
	const member = user();
	const allHidden = normalizeLeadPolicy({
		sections: Object.fromEntries(
			WORK_SECTION_IDS.map((section) => [section, 'hidden'])
		),
	});

	it('keeps the ten baseline readable sections and no edit rights', () => {
		const open = resolveProjectRights({
			user: member,
			project: { project_team: TEAM },
			leadPolicy: DEFAULT_LEAD_POLICY,
		});
		const hidden = resolveProjectRights({
			user: member,
			project: { project_team: TEAM },
			leadPolicy: allHidden,
		});

		expect([...open.readableSections].sort()).toEqual(
			[...MEMBER_READ_SECTIONS].sort()
		);
		expect(open.editableSections).toEqual([]);
		expect(hidden.readableSections).toEqual(open.readableSections);
		expect(hidden.editableSections).toEqual(open.editableSections);
	});
});
