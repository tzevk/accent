import type { PoolConnection } from 'mysql2/promise';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import { z } from 'zod';
import {
	PROJECT_ACTIONS,
	hasProjectAction,
	parseProjectScopes,
} from '@/lib/project-rights/grants';
import {
	canModifyTargetUser,
	validateUserGrants,
} from '@/utils/api-permissions';
import { checkPermission } from '@/utils/permissions';

/**
 * User permission editor persistence.
 *
 * The editor sends the grant snapshot it rendered (`before`) and the grants it
 * wants to save (`after`). The current grants are locked and compared with
 * `before` inside one transaction so a stale editor cannot silently overwrite
 * a concurrent change. Only `permissions` and `field_permissions` are written;
 * the audit row uses the actual persisted values on both sides of the write.
 */

export class PermissionEditorError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = 'PermissionEditorError';
		this.status = status;
	}
}

type JsonObject = Record<string, unknown>;
type Row = Record<string, unknown>;

export type PermissionEditorActor = {
	id: number;
	username?: string | null;
	full_name?: string | null;
	is_super_admin?: boolean | number | null;
	merged_permissions?: unknown;
	permissions?: unknown;
	field_permissions?: unknown;
	role?: { hierarchy?: number | string | null } | null;
	role_hierarchy?: number | string | null;
};

export type PermissionEditorAuditMeta = {
	ipAddress?: string | null;
	userAgent?: string | null;
};

export type PermissionEditorResult = {
	permissions: string[];
	field_permissions: JsonObject;
};

type GrantSnapshot = {
	permissions: string[] | null;
	field_permissions: JsonObject | null;
};

const jsonObjectSchema = z.custom<JsonObject>(
	(value) =>
		value !== null && typeof value === 'object' && !Array.isArray(value),
	{ error: 'field_permissions must be an object' }
);

const permissionEditorSchema = z.object({
	id: z.coerce.number().int().positive(),
	permission_edit: z.object({
		before: z.object({
			permissions: z.array(z.string()).nullable(),
			field_permissions: jsonObjectSchema.nullable(),
		}),
		after: z.object({
			permissions: z.array(z.string()),
			field_permissions: jsonObjectSchema,
		}),
	}),
});

export type PermissionEditorPayload = z.infer<typeof permissionEditorSchema>;

export function isPermissionEditorRequest(body: unknown): boolean {
	return (
		body !== null &&
		typeof body === 'object' &&
		!Array.isArray(body) &&
		Object.prototype.hasOwnProperty.call(body, 'permission_edit')
	);
}

export function parsePermissionEditorPayload(
	body: unknown
): PermissionEditorPayload {
	const result = permissionEditorSchema.safeParse(body);
	if (!result.success) {
		throw new PermissionEditorError(
			400,
			result.error.issues[0]?.message ?? 'Invalid permission edit request'
		);
	}
	return result.data;
}

function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function structurallyEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (left === null || right === null) return false;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right)) return false;
		if (left.length !== right.length) return false;
		return left.every((value, index) => structurallyEqual(value, right[index]));
	}
	if (typeof left === 'object' && typeof right === 'object') {
		const leftRecord = left as Record<string, unknown>;
		const rightRecord = right as Record<string, unknown>;
		const leftKeys = Object.keys(leftRecord);
		const rightKeys = Object.keys(rightRecord);
		if (leftKeys.length !== rightKeys.length) return false;
		return leftKeys.every(
			(key) =>
				Object.prototype.hasOwnProperty.call(rightRecord, key) &&
				structurallyEqual(leftRecord[key], rightRecord[key])
		);
	}
	return false;
}

function staleGrantError(): PermissionEditorError {
	return new PermissionEditorError(
		409,
		'These permissions were changed by another request. Reload and try again.'
	);
}

function parseStoredPermissions(value: unknown): string[] | null {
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
	return parsed.filter((entry): entry is string => typeof entry === 'string');
}

function parseStoredFieldPermissions(value: unknown): JsonObject | null {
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
	return isJsonObject(parsed) ? parsed : null;
}

function readStoredSnapshot(row: Row): GrantSnapshot {
	return {
		permissions: parseStoredPermissions(row.permissions),
		field_permissions: parseStoredFieldPermissions(row.field_permissions),
	};
}

function readPersistedSnapshot(row: Row): PermissionEditorResult {
	const permissions = parseStoredPermissions(row.permissions);
	const fieldPermissions = parseStoredFieldPermissions(row.field_permissions);
	if (!Array.isArray(permissions) || !fieldPermissions) {
		throw new PermissionEditorError(
			500,
			'Permissions were saved but could not be verified.'
		);
	}
	return {
		permissions,
		field_permissions: fieldPermissions,
	};
}

function rowsOf(value: unknown): Row[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(row): row is Row =>
			row !== null && typeof row === 'object' && !Array.isArray(row)
	);
}

function addedPermissions(after: string[], before: string[] | null): string[] {
	const beforeSet = new Set(before ?? []);
	return [...new Set(after)].filter((permission) => !beforeSet.has(permission));
}

type ModuleChangeSet = {
	changedModules: JsonObject;
	newActions: { moduleKey: string; action: string }[];
};

function collectModuleChanges(
	before: JsonObject | null,
	after: JsonObject,
	directlyGranted: Set<string>
): ModuleChangeSet {
	const beforeModulesValue = before ? before.modules : undefined;
	const afterModulesValue = after.modules;
	const beforeModules: JsonObject = isJsonObject(beforeModulesValue)
		? beforeModulesValue
		: {};
	const afterModules: JsonObject = isJsonObject(afterModulesValue)
		? afterModulesValue
		: {};
	const changedModules: JsonObject = {};
	const newActions: { moduleKey: string; action: string }[] = [];

	for (const [moduleKey, afterModuleValue] of Object.entries(afterModules)) {
		if (!isJsonObject(afterModuleValue) || !afterModuleValue.enabled) {
			continue;
		}
		const beforeModuleValue = beforeModules[moduleKey];
		if (!structurallyEqual(beforeModuleValue, afterModuleValue)) {
			changedModules[moduleKey] = afterModuleValue;
		}

		const beforeModule = isJsonObject(beforeModuleValue)
			? beforeModuleValue
			: null;
		const beforeEnabled = Boolean(beforeModule?.enabled);
		const beforeCrudValue = beforeModule ? beforeModule.crud : undefined;
		const afterCrudValue = afterModuleValue.crud;
		const beforeCrud: JsonObject = isJsonObject(beforeCrudValue)
			? beforeCrudValue
			: {};
		const afterCrud: JsonObject = isJsonObject(afterCrudValue)
			? afterCrudValue
			: {};

		for (const [action, granted] of Object.entries(afterCrud)) {
			if (!granted) continue;
			const alreadyGranted =
				directlyGranted.has(`${moduleKey}:${action}`) ||
				(beforeEnabled && Boolean(beforeCrud[action]));
			if (!alreadyGranted) {
				newActions.push({ moduleKey, action });
			}
		}
	}

	return { changedModules, newActions };
}

async function inTransaction<T>(
	db: PoolConnection,
	work: () => Promise<T>
): Promise<T> {
	await db.beginTransaction();
	try {
		const result = await work();
		await db.commit();
		return result;
	} catch (error) {
		try {
			await db.rollback();
		} catch {
			// Preserve the original failure.
		}
		throw error;
	}
}

export async function updateUserPermissions(options: {
	db: PoolConnection;
	actor: PermissionEditorActor;
	payload: PermissionEditorPayload;
	audit?: PermissionEditorAuditMeta;
}): Promise<PermissionEditorResult> {
	const { db, actor, payload, audit } = options;

	return inTransaction(db, async () => {
		const ddb = drizzle({ client: db });

		const [targetResult] = (await ddb.execute(sql`
			SELECT u.id, u.permissions, u.field_permissions, u.is_super_admin,
			       u.role_id, r.role_hierarchy
			FROM users u
			LEFT JOIN roles_master r ON u.role_id = r.id
			WHERE u.id = ${payload.id} AND u.isDelete = 0
			LIMIT 1
			FOR UPDATE
		`)) as unknown as [unknown, unknown];
		const target = rowsOf(targetResult)[0];
		if (!target) {
			throw new PermissionEditorError(404, 'User not found');
		}

		const targetCheck = canModifyTargetUser(actor, target);
		if (!targetCheck.allowed) {
			throw new PermissionEditorError(403, targetCheck.reason ?? 'Forbidden');
		}

		const isSelfUpdate = Number(payload.id) === Number(actor.id);
		const selfCheck = await validateUserGrants(actor, { permissions: [] }, db, {
			targetIsSelf: isSelfUpdate,
		});
		if (!selfCheck.allowed) {
			throw new PermissionEditorError(403, selfCheck.reason ?? 'Forbidden');
		}

		const current = readStoredSnapshot(target);
		const { before, after } = payload.permission_edit;
		if (
			!structurallyEqual(current.permissions, before.permissions) ||
			!structurallyEqual(current.field_permissions, before.field_permissions)
		) {
			throw staleGrantError();
		}

		const newFlatPermissions = addedPermissions(
			after.permissions,
			current.permissions
		);
		const { changedModules, newActions } = collectModuleChanges(
			current.field_permissions,
			after.field_permissions,
			new Set(current.permissions ?? [])
		);

		const grantProbe: Record<string, unknown> = {
			permissions: newFlatPermissions,
		};
		if (Object.keys(changedModules).length > 0) {
			grantProbe.field_permissions = { modules: changedModules };
		}
		const grantCheck = await validateUserGrants(actor, grantProbe, db, {
			targetIsSelf: isSelfUpdate,
		});
		if (!grantCheck.allowed) {
			throw new PermissionEditorError(403, grantCheck.reason ?? 'Forbidden');
		}

		for (const { moduleKey, action } of newActions) {
			if (!checkPermission(actor, moduleKey, action)) {
				throw new PermissionEditorError(
					403,
					`Forbidden: Cannot grant field permission "${moduleKey}:${action}" that you do not possess`
				);
			}
		}

		const currentProjectScopes = parseProjectScopes(current.field_permissions);
		const afterProjectScopes = parseProjectScopes(after.field_permissions);
		for (const action of PROJECT_ACTIONS) {
			const afterScope = afterProjectScopes[action];
			if (!afterScope || afterScope === currentProjectScopes[action]) {
				continue;
			}
			if (!hasProjectAction(actor, action)) {
				throw new PermissionEditorError(
					403,
					`Forbidden: Cannot change the project scope for "projects:${action}" without that Project permission`
				);
			}
		}

		const permissionsJson = JSON.stringify(after.permissions);
		const fieldPermissionsJson = JSON.stringify(after.field_permissions);
		await ddb.execute(sql`
			UPDATE users
			SET permissions = ${permissionsJson},
			    field_permissions = ${fieldPermissionsJson}
			WHERE id = ${payload.id} AND isDelete = 0
		`);

		const [persistedResult] = (await ddb.execute(sql`
			SELECT permissions, field_permissions
			FROM users
			WHERE id = ${payload.id} AND isDelete = 0
			LIMIT 1
		`)) as unknown as [unknown, unknown];
		const persistedRow = rowsOf(persistedResult)[0];
		if (!persistedRow) {
			throw new PermissionEditorError(404, 'User not found');
		}
		const persisted = readPersistedSnapshot(persistedRow);

		const oldValue = JSON.stringify({
			permissions: current.permissions,
			field_permissions: current.field_permissions,
		});
		const newValue = JSON.stringify(persisted);
		const actorName = actor.username || actor.full_name || 'Unknown';
		const ipAddress = audit?.ipAddress || 'unknown';
		const userAgent = audit?.userAgent || 'unknown';

		await ddb.execute(sql`
			INSERT INTO audit_logs
				(user_id, username, action, resource, resource_id,
				 old_value, new_value, ip_address, user_agent)
			VALUES
				(${actor.id}, ${actorName}, 'update_permissions',
				 'user_permissions', ${payload.id}, ${oldValue}, ${newValue},
				 ${ipAddress}, ${userAgent})
		`);

		return persisted;
	});
}
