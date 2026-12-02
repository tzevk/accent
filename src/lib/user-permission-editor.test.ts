import { describe, expect, it } from 'vitest';
import {
	buildUserPermissionEdit,
	parseUserGrantSnapshot,
	type PermissionEditorState,
} from '@/lib/user-permission-editor';
import type { ProjectAction } from '@/lib/project-rights/grants';
import type { PermissionModuleDefinition } from '@/lib/project-rights/permission-config';

const MODULES: Record<string, PermissionModuleDefinition> = {
	leaves: {
		name: 'Leave',
		description: 'Leave applications and approvals',
		category: 'admin',
		sections: {
			leave_details: {
				name: 'Leave Details',
				fields: {
					leave_type: { label: 'Leave Type', type: 'select' },
				},
			},
		},
	},
	employees: {
		name: 'Employee Master',
		description: 'Employee records',
		category: 'master',
		sections: {
			employee_details: {
				name: 'Employee Details',
				fields: {
					full_name: { label: 'Full Name', type: 'text' },
				},
			},
		},
	},
	projects: {
		name: 'Projects',
		description: 'Project management',
		category: 'module',
		sections: {
			project_details: {
				name: 'Project Details',
				fields: {
					project_name: { label: 'Project Name', type: 'text' },
				},
			},
		},
	},
};

const ACTIONS: Record<string, readonly string[]> = {
	leaves: ['read', 'create', 'delete', 'approve'],
	employees: ['read', 'create', 'update', 'delete'],
	projects: ['read', 'create', 'update', 'delete', 'assign', 'close', 'reopen'],
};

const PROJECT_SCOPED_ACTIONS: readonly ProjectAction[] = [
	'read',
	'update',
	'assign',
	'close',
	'delete',
	'reopen',
];

function state(overrides: Partial<PermissionEditorState> = {}) {
	return {
		enabledModules: {},
		modulePermissions: {},
		enabledSections: {},
		fieldPermissions: {},
		projectScopes: {},
		...overrides,
	} satisfies PermissionEditorState;
}

function leaveState({
	enabled = true,
	create = false,
	fieldPermission = 'view',
}: {
	enabled?: boolean;
	create?: boolean;
	fieldPermission?: string;
}) {
	return state({
		enabledModules: { leaves: enabled },
		modulePermissions: {
			leaves: {
				read: enabled,
				create: enabled && create,
				delete: false,
				approve: enabled,
			},
		},
		enabledSections: { leaves: { leave_details: enabled } },
		fieldPermissions: {
			leaves: { leave_details: { leave_type: fieldPermission } },
		},
	});
}

describe('buildUserPermissionEdit', () => {
	it('keeps unmatched grants and custom nested data when Leave changes', () => {
		const baseFieldPermissions = {
			modules: {
				leaves: {
					enabled: true,
					name: 'Leave',
					category: 'admin',
					crud: { read: true, approve: true },
					sections: {
						leave_details: {
							enabled: true,
							name: 'Leave Details',
							fields: {
								leave_type: {
									label: 'Leave Type',
									permission: 'view',
									sensitive: false,
								},
								custom_field: {
									label: 'Custom',
									permission: 'edit',
									sensitive: false,
								},
							},
						},
						custom_section: { enabled: true, name: 'Custom' },
					},
					custom_key: 'keep',
				},
				future_module: { enabled: true, custom: true },
			},
			custom_top_level: { keep: true },
		};
		const basePermissions = [
			'leaves:read',
			'leaves:approve',
			'leaves:update',
			'future:read',
		];
		const base = parseUserGrantSnapshot(basePermissions, baseFieldPermissions);
		const original = leaveState({ create: false });
		const current = leaveState({ create: true });

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current,
			original,
		});

		expect(result.before).toEqual({
			permissions: basePermissions,
			field_permissions: baseFieldPermissions,
		});
		expect(result.after.permissions.sort()).toEqual([
			'future:read',
			'leaves:approve',
			'leaves:create',
			'leaves:read',
			'leaves:update',
		]);

		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		expect(modules.future_module).toEqual({
			enabled: true,
			custom: true,
		});
		expect(modules.leaves.custom_key).toBe('keep');
		const sections = modules.leaves.sections as Record<
			string,
			Record<string, unknown>
		>;
		expect(sections.custom_section).toEqual({
			enabled: true,
			name: 'Custom',
		});
		const fields = sections.leave_details.fields as Record<
			string,
			Record<string, unknown>
		>;
		expect(fields.custom_field).toEqual({
			label: 'Custom',
			permission: 'edit',
			sensitive: false,
		});
		expect(result.after.field_permissions.custom_top_level).toEqual({
			keep: true,
		});
	});

	it('merges a changed field without dropping unknown fields or sections', () => {
		const baseFieldPermissions = {
			modules: {
				employees: {
					enabled: true,
					name: 'Employee Master',
					category: 'master',
					crud: { read: true },
					sections: {
						employee_details: {
							enabled: true,
							name: 'Employee Details',
							fields: {
								full_name: {
									label: 'Full Name',
									permission: 'view',
									sensitive: false,
								},
								custom_field: {
									label: 'Custom',
									permission: 'view',
									sensitive: false,
								},
							},
						},
						custom_section: { enabled: true, name: 'Custom' },
					},
				},
			},
		};
		const base = parseUserGrantSnapshot(
			['employees:read'],
			baseFieldPermissions
		);
		const original = state({
			enabledModules: { employees: true },
			modulePermissions: { employees: { read: true } },
			enabledSections: { employees: { employee_details: true } },
			fieldPermissions: {
				employees: { employee_details: { full_name: 'view' } },
			},
		});
		const current = state({
			enabledModules: { employees: true },
			modulePermissions: { employees: { read: true } },
			enabledSections: { employees: { employee_details: true } },
			fieldPermissions: {
				employees: { employee_details: { full_name: 'edit' } },
			},
		});

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current,
			original,
		});

		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		const sections = modules.employees.sections as Record<
			string,
			Record<string, unknown>
		>;
		expect(sections.custom_section).toEqual({
			enabled: true,
			name: 'Custom',
		});
		const fields = sections.employee_details.fields as Record<
			string,
			Record<string, unknown>
		>;
		expect(fields.full_name.permission).toBe('edit');
		expect(fields.custom_field).toEqual({
			label: 'Custom',
			permission: 'view',
			sensitive: false,
		});
	});

	it('disables only managed actions and leaves unmatched grants alone', () => {
		const baseFieldPermissions = {
			modules: {
				leaves: {
					enabled: true,
					name: 'Leave',
					crud: { read: true, approve: true },
					sections: {},
				},
				future_module: { enabled: true },
			},
		};
		const base = parseUserGrantSnapshot(
			[
				'leaves:read',
				'leaves:approve',
				'leaves:update',
				'leaves:custom',
				'future:read',
			],
			baseFieldPermissions
		);

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current: leaveState({ enabled: false }),
			original: leaveState({ enabled: true }),
		});

		expect(result.after.permissions.sort()).toEqual([
			'future:read',
			'leaves:custom',
			'leaves:update',
		]);
		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		expect(modules.leaves.enabled).toBe(false);
		expect(modules.future_module).toEqual({ enabled: true });
	});

	it('keeps existing project scopes when another project field changes', () => {
		const baseFieldPermissions = {
			modules: {
				projects: {
					enabled: true,
					name: 'Projects',
					category: 'module',
					crud: { read: true, update: true },
					sections: {
						project_details: {
							enabled: true,
							name: 'Project Details',
							fields: {
								project_name: {
									label: 'Project Name',
									permission: 'view',
									sensitive: false,
								},
							},
						},
					},
				},
			},
			projectScopes: {
				projects: { read: 'all', update: 'assigned' },
			},
			custom_top_level: { keep: true },
		};
		const base = parseUserGrantSnapshot(
			['projects:read', 'projects:update', 'unrelated:read'],
			baseFieldPermissions
		);
		const original = state({
			enabledModules: { projects: true },
			modulePermissions: { projects: { read: true, update: true } },
			enabledSections: { projects: { project_details: true } },
			fieldPermissions: {
				projects: { project_details: { project_name: 'view' } },
			},
			projectScopes: { read: 'all', update: 'assigned' },
		});
		const current = state({
			...original,
			fieldPermissions: {
				projects: { project_details: { project_name: 'edit' } },
			},
		});

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current,
			original,
		});

		expect(result.after.field_permissions.projectScopes).toEqual({
			projects: { read: 'all', update: 'assigned' },
		});
		expect(result.after.field_permissions.custom_top_level).toEqual({
			keep: true,
		});
		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		const sections = modules.projects.sections as Record<
			string,
			Record<string, unknown>
		>;
		const fields = sections.project_details.fields as Record<
			string,
			Record<string, unknown>
		>;
		expect(fields.project_name.permission).toBe('edit');
	});

	it('does not project unchanged nested-only actions into flat grants', () => {
		const baseFieldPermissions = {
			modules: {
				employees: {
					enabled: true,
					name: 'Employee Master',
					category: 'master',
					crud: { read: true },
					sections: {
						employee_details: {
							enabled: true,
							name: 'Employee Details',
							fields: {
								full_name: {
									label: 'Full Name',
									permission: 'view',
									sensitive: false,
								},
							},
						},
					},
				},
			},
		};
		const base = parseUserGrantSnapshot([], baseFieldPermissions);
		const original = state({
			enabledModules: { employees: true },
			modulePermissions: { employees: { read: true } },
			enabledSections: { employees: { employee_details: true } },
			fieldPermissions: {
				employees: { employee_details: { full_name: 'view' } },
			},
		});
		const current = state({
			...original,
			fieldPermissions: {
				employees: { employee_details: { full_name: 'edit' } },
			},
		});

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current,
			original,
		});

		expect(result.after.permissions).toEqual([]);
		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		expect(modules.employees.crud).toMatchObject({ read: true });
	});

	it('keeps unchanged flat-only grants while projecting the touched module', () => {
		const base = parseUserGrantSnapshot(['employees:read'], {});
		const original = state({
			enabledModules: { employees: true },
			modulePermissions: { employees: { read: true } },
			enabledSections: { employees: { employee_details: true } },
			fieldPermissions: {
				employees: { employee_details: { full_name: 'view' } },
			},
		});
		const current = state({
			...original,
			fieldPermissions: {
				employees: { employee_details: { full_name: 'edit' } },
			},
		});

		const result = buildUserPermissionEdit({
			modules: MODULES,
			actionsByModule: ACTIONS,
			projectScopedActions: PROJECT_SCOPED_ACTIONS,
			scopeModule: 'projects',
			base,
			current,
			original,
		});

		expect(result.after.permissions).toEqual(['employees:read']);
		const modules = result.after.field_permissions.modules as Record<
			string,
			Record<string, unknown>
		>;
		expect(modules.employees.crud).toMatchObject({ read: true });
	});

	it('retains the exact nullable before shape', () => {
		expect(parseUserGrantSnapshot(null, null).before).toEqual({
			permissions: null,
			field_permissions: null,
		});
		expect(parseUserGrantSnapshot([], {}).before).toEqual({
			permissions: [],
			field_permissions: {},
		});
		expect(
			parseUserGrantSnapshot('["leaves:read"]', '{"modules":{}}').before
		).toEqual({
			permissions: ['leaves:read'],
			field_permissions: { modules: {} },
		});
	});
});
