/**
 * Merge helpers for the user permission editor.
 *
 * The editor only owns the modules it renders. Everything else in
 * `users.permissions` and `users.field_permissions` belongs to the account
 * and must survive a save, including flat grants with no editor control and
 * custom nested sections/fields written by other tools.
 */

import {
	buildProjectScopesPayload,
	buildSectionPayload,
	type PermissionFieldState,
	type PermissionModuleDefinition,
} from '@/lib/project-rights/permission-config';
import type { ProjectAction, ProjectScope } from '@/lib/project-rights/grants';

type JsonRecord = Record<string, unknown>;

export type PermissionActionState = Record<string, boolean | undefined>;

export type PermissionEditorState = {
	enabledModules: Record<string, boolean | undefined>;
	modulePermissions: Record<string, PermissionActionState | undefined>;
	enabledSections: Record<string, Record<string, boolean> | undefined>;
	fieldPermissions: Record<
		string,
		Record<string, Record<string, string | undefined> | undefined> | undefined
	>;
	projectScopes: Partial<Record<ProjectAction, ProjectScope | undefined>>;
};

export type ParsedUserGrantSnapshot = {
	/** Parsed editor baseline. Missing values become empty, never null. */
	permissions: string[];
	fieldPermissions: JsonRecord;
	/** Exact persisted values for the permission_edit before snapshot. */
	before: {
		permissions: string[] | null;
		field_permissions: JsonRecord | null;
	};
};

export type UserPermissionEdit = {
	before: ParsedUserGrantSnapshot['before'];
	after: {
		permissions: string[];
		field_permissions: JsonRecord;
	};
};

export type BuildUserPermissionEditArgs = {
	modules: Record<string, PermissionModuleDefinition>;
	actionsByModule: Record<string, readonly string[]>;
	projectScopedActions: readonly ProjectAction[];
	scopeModule: string;
	base: {
		permissions: string[];
		fieldPermissions: JsonRecord;
		before: ParsedUserGrantSnapshot['before'];
	};
	current: PermissionEditorState;
	original: PermissionEditorState;
};

function asRecord(value: unknown): JsonRecord | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as JsonRecord;
}

function parsePermissions(value: unknown): string[] | null {
	if (value === null || value === undefined) return null;

	let parsed = value;
	if (typeof value === 'string') {
		const text = value.trim();
		if (!text) return [];
		try {
			parsed = JSON.parse(text);
		} catch {
			return null;
		}
	}

	if (!Array.isArray(parsed)) return null;
	return parsed.filter((item): item is string => typeof item === 'string');
}

function parseFieldPermissions(value: unknown): JsonRecord | null {
	if (value === null || value === undefined) return null;

	let parsed = value;
	if (typeof value === 'string') {
		const text = value.trim();
		if (!text) return null;
		try {
			parsed = JSON.parse(text);
		} catch {
			return null;
		}
	}

	return asRecord(parsed);
}

/** Parse the persisted grant columns while retaining their nullable shape. */
export function parseUserGrantSnapshot(
	rawPermissions: unknown,
	rawFieldPermissions: unknown
): ParsedUserGrantSnapshot {
	const beforePermissions = parsePermissions(rawPermissions);
	const beforeFieldPermissions = parseFieldPermissions(rawFieldPermissions);

	return {
		permissions: beforePermissions ?? [],
		fieldPermissions: beforeFieldPermissions ?? {},
		before: {
			permissions: beforePermissions,
			field_permissions: beforeFieldPermissions,
		},
	};
}

function moduleFingerprint(
	moduleKey: string,
	moduleDefinition: PermissionModuleDefinition,
	actions: readonly string[],
	state: PermissionEditorState,
	scopedModuleKey: string,
	projectScopedActions: readonly ProjectAction[]
): string {
	const sections = Object.entries(moduleDefinition.sections ?? {}).map(
		([sectionKey, section]) => ({
			enabled: state.enabledSections[moduleKey]?.[sectionKey] === true,
			fields: Object.keys(section.fields ?? {}).map(
				(fieldKey) =>
					state.fieldPermissions[moduleKey]?.[sectionKey]?.[fieldKey] ?? null
			),
		})
	);

	return JSON.stringify({
		enabled: state.enabledModules[moduleKey] === true,
		actions: actions.map(
			(action) => state.modulePermissions[moduleKey]?.[action] === true
		),
		sections,
		projectScopes:
			moduleKey === scopedModuleKey
				? projectScopedActions.map(
						(action) => state.projectScopes[action] ?? null
					)
				: undefined,
	});
}

/**
 * Modules whose editor state differs from the state that was loaded. Comparing
 * the state slices avoids treating an untouched module as edited just because
 * its checkbox was already on.
 */
export function getEditedPermissionModules(
	args: Pick<
		BuildUserPermissionEditArgs,
		| 'modules'
		| 'actionsByModule'
		| 'projectScopedActions'
		| 'scopeModule'
		| 'current'
		| 'original'
	>
): string[] {
	const edited: string[] = [];

	for (const [moduleKey, moduleDefinition] of Object.entries(args.modules)) {
		const actions = args.actionsByModule[moduleKey] ?? [];
		const current = moduleFingerprint(
			moduleKey,
			moduleDefinition,
			actions,
			args.current,
			args.scopeModule,
			args.projectScopedActions
		);
		const original = moduleFingerprint(
			moduleKey,
			moduleDefinition,
			actions,
			args.original,
			args.scopeModule,
			args.projectScopedActions
		);
		if (current !== original) edited.push(moduleKey);
	}

	return edited;
}

function mergeModuleDefinition(
	moduleKey: string,
	moduleDefinition: PermissionModuleDefinition,
	existingModule: JsonRecord,
	state: PermissionEditorState,
	actions: readonly string[]
): JsonRecord {
	const existingCrud = asRecord(existingModule.crud) ?? {};
	const crud: JsonRecord = { ...existingCrud };
	for (const action of actions) {
		crud[action] = state.modulePermissions[moduleKey]?.[action] === true;
	}

	const builtSections = buildSectionPayload(
		moduleDefinition.sections ?? {},
		state.fieldPermissions[moduleKey] as PermissionFieldState | undefined,
		state.enabledSections[moduleKey]
	);
	const existingSections = asRecord(existingModule.sections) ?? {};
	const sections: JsonRecord = { ...existingSections };

	for (const [sectionKey, builtSection] of Object.entries(builtSections)) {
		const existingSection = asRecord(existingSections[sectionKey]) ?? {};
		sections[sectionKey] = {
			...existingSection,
			enabled: builtSection.enabled,
			name: builtSection.name,
			fields: {
				...(asRecord(existingSection.fields) ?? {}),
				...builtSection.fields,
			},
		};
	}

	return {
		...existingModule,
		enabled: state.enabledModules[moduleKey] === true,
		name: moduleDefinition.name,
		category: moduleDefinition.category,
		crud,
		sections,
	};
}

/**
 * Build the `permission_edit` payload from the parsed baseline. Only edited
 * modules are rewritten; unedited flat grants, nested modules, sections and
 * fields are carried through unchanged.
 */
export function buildUserPermissionEdit(
	args: BuildUserPermissionEditArgs
): UserPermissionEdit {
	const editedModules = getEditedPermissionModules(args);
	const editedSet = new Set(editedModules);

	// Flat grants are a separate consumer surface. Only an effective action
	// change may add or remove one: an unchanged nested-only grant must not be
	// projected into the flat array, which would expand flat-only access.
	const revokedKeys = new Set<string>();
	const addedKeys: string[] = [];
	for (const moduleKey of editedModules) {
		const isEnabled = args.current.enabledModules[moduleKey] === true;
		const wasEnabled = args.original.enabledModules[moduleKey] === true;
		for (const action of args.actionsByModule[moduleKey] ?? []) {
			const granted =
				isEnabled &&
				args.current.modulePermissions[moduleKey]?.[action] === true;
			const wasGranted =
				wasEnabled &&
				args.original.modulePermissions[moduleKey]?.[action] === true;
			if (granted === wasGranted) continue;

			const key = `${moduleKey}:${action}`;
			if (granted) addedKeys.push(key);
			else revokedKeys.add(key);
		}
	}

	const permissions = args.base.permissions.filter(
		(permission) => !revokedKeys.has(permission)
	);
	for (const key of addedKeys) {
		if (!permissions.includes(key)) permissions.push(key);
	}

	const fieldPermissions: JsonRecord = { ...args.base.fieldPermissions };
	const existingModules = asRecord(fieldPermissions.modules) ?? {};
	const modules: JsonRecord = { ...existingModules };

	for (const moduleKey of editedModules) {
		const moduleDefinition = args.modules[moduleKey];
		if (!moduleDefinition) continue;

		modules[moduleKey] = mergeModuleDefinition(
			moduleKey,
			moduleDefinition,
			asRecord(existingModules[moduleKey]) ?? {},
			args.current,
			args.actionsByModule[moduleKey] ?? []
		);
	}

	if (editedModules.length > 0 || 'modules' in args.base.fieldPermissions) {
		fieldPermissions.modules = modules;
	}

	if (editedSet.has(args.scopeModule)) {
		const existingScopes = asRecord(fieldPermissions.projectScopes) ?? {};
		const existingModuleScopes =
			asRecord(existingScopes[args.scopeModule]) ?? {};
		const grantedActions = args.projectScopedActions.filter(
			(action) =>
				args.current.modulePermissions[args.scopeModule]?.[action] === true
		);
		const savedScopes = buildProjectScopesPayload(
			args.current.projectScopes,
			grantedActions
		);

		if (
			grantedActions.length > 0 ||
			Object.keys(existingModuleScopes).length > 0
		) {
			fieldPermissions.projectScopes = {
				...existingScopes,
				[args.scopeModule]: {
					...existingModuleScopes,
					...savedScopes,
				},
			};
		}
	}

	return {
		before: args.base.before,
		after: {
			permissions,
			field_permissions: fieldPermissions,
		},
	};
}
