/**
 * POST /api/projects/[id]/team
 *
 * A team change is one named operation over the stored `projects.project_team`
 * list. The route never accepts project content: only `project_team` is read
 * under a row lock and only `project_team` is written.
 */

import type { PoolConnection } from 'mysql2/promise';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import {
	int,
	mysqlEnum,
	mysqlTable,
	tinyint,
	varchar,
} from 'drizzle-orm/mysql-core';
import { logActivity } from '@/utils/activity-logger';
import { parseProjectTeam } from '@/utils/project-access';
import {
	PROJECT_ACCESS_DENIED,
	addProjectTeamMember,
	loadLeadPolicy,
	removeProjectTeamMember,
	requireProjectAccess,
	resolveProjectRights,
	updateProjectTeamMemberRole,
	type ProjectAccessOk,
	type TeamOperationFailure,
	type TeamOperationResult,
} from '@/lib/project-rights';

type TeamDbConnection = ProjectAccessOk['db'] & {
	beginTransaction?: () => Promise<void>;
	commit?: () => Promise<void>;
	rollback?: () => Promise<void>;
};

const OPERATIONS = ['add_member', 'remove_member', 'update_role'] as const;
type TeamOperation = (typeof OPERATIONS)[number];

const ALLOWED_FIELDS: Record<string, true> = {
	operation: true,
	member: true,
	memberId: true,
	role: true,
	replacementLeadId: true,
};

function badRequest(error: string): Response {
	return Response.json({ success: false, error }, { status: 400 });
}

function conflict(result: TeamOperationFailure): Response {
	return Response.json(
		{ success: false, error: result.error, code: result.code },
		{ status: 409 }
	);
}

function memberLabel(
	member: Record<string, unknown> | null | undefined
): string {
	if (!member) return 'team member';
	const name = member.name ?? member.full_name ?? member.email ?? member.id;
	return typeof name === 'string' && name.trim() ? name.trim() : 'team member';
}

const EXTERNAL_MEMBER_ERROR =
	'The External Team Member must be an active vendor-linked User Account with a live Vendor.';
const INTERNAL_MEMBER_ERROR = 'The team member must be an active User Account.';
const MEMBER_IDENTITY_ERROR =
	'Select a valid User Account for the team member.';

type MemberRow = Record<string, unknown>;

const users = mysqlTable('users', {
	id: int('id').primaryKey(),
	username: varchar('username', { length: 50 }),
	fullName: varchar('full_name', { length: 100 }),
	email: varchar('email', { length: 100 }),
	department: varchar('department', { length: 100 }),
	employeeId: int('employee_id'),
	vendorId: int('vendor_id'),
	accountType: mysqlEnum('account_type', ['employee', 'vendor']),
	isActive: tinyint('is_active'),
	status: mysqlEnum('status', ['active', 'inactive']),
	isDelete: tinyint('isDelete'),
});

const vendors = mysqlTable('vendors', {
	id: int('id').primaryKey(),
	vendorName: varchar('vendor_name', { length: 255 }),
	isDelete: tinyint('isDelete'),
});

const employees = mysqlTable('employees', {
	id: int('id').primaryKey(),
	employeeId: varchar('employee_id', { length: 20 }),
	firstName: varchar('first_name', { length: 50 }),
	lastName: varchar('last_name', { length: 50 }),
	department: varchar('department', { length: 50 }),
	position: varchar('position', { length: 100 }),
	isDelete: tinyint('isDelete'),
});

function hasValue(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	const text = String(value).trim();
	return text !== '' && text !== 'null' && text !== 'undefined';
}

function textValue(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function trueFlag(value: unknown): boolean {
	return value === true || value === 1 || value === '1';
}

function positiveId(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	}
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const parsed = Number(trimmed);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseMemberIdentity(
	member: unknown
): { ok: true; id: number | null; email: string } | TeamOperationFailure {
	if (!member || typeof member !== 'object' || Array.isArray(member)) {
		return { ok: false, code: 'INVALID_MEMBER', error: MEMBER_IDENTITY_ERROR };
	}
	const record = member as Record<string, unknown>;
	const ids: number[] = [];
	for (const key of ['user_id', 'id'] as const) {
		const value = record[key];
		if (value === null || value === undefined) continue;
		if (typeof value === 'string' && value.trim() === '') continue;
		const parsed = positiveId(value);
		if (parsed === null) {
			return {
				ok: false,
				code: 'INVALID_MEMBER',
				error: MEMBER_IDENTITY_ERROR,
			};
		}
		ids.push(parsed);
	}
	const uniqueIds = [...new Set(ids)];
	if (uniqueIds.length > 1) {
		return { ok: false, code: 'INVALID_MEMBER', error: MEMBER_IDENTITY_ERROR };
	}
	const id = uniqueIds[0] ?? null;
	const email = typeof record.email === 'string' ? record.email.trim() : '';
	if (id === null && !email) {
		return { ok: false, code: 'INVALID_MEMBER', error: MEMBER_IDENTITY_ERROR };
	}
	return { ok: true, id, email };
}

async function loadTargetMemberRow(
	teamDb: TeamDbConnection,
	identity: { id: number | null; email: string }
): Promise<MemberRow | null> {
	const ddb = drizzle({ client: teamDb as unknown as PoolConnection });
	const rows = (await ddb
		.select({
			user_id: users.id,
			username: users.username,
			full_name: users.fullName,
			email: users.email,
			department: users.department,
			employee_id: users.employeeId,
			vendor_id: users.vendorId,
			account_type: users.accountType,
			is_active: users.isActive,
			status: users.status,
			user_is_deleted: users.isDelete,
			vendor_row_id: vendors.id,
			vendor_name: vendors.vendorName,
			vendor_is_deleted: vendors.isDelete,
			employee_row_id: employees.id,
			employee_code: employees.employeeId,
			first_name: employees.firstName,
			last_name: employees.lastName,
			employee_department: employees.department,
			employee_position: employees.position,
		})
		.from(users)
		.leftJoin(vendors, eq(vendors.id, users.vendorId))
		.leftJoin(
			employees,
			and(eq(employees.id, users.employeeId), eq(employees.isDelete, 0))
		)
		.where(
			identity.id !== null
				? eq(users.id, identity.id)
				: sql`LOWER(${users.email}) = ${identity.email.toLowerCase()}`
		)
		.limit(1)) as unknown as MemberRow[];
	const row = Array.isArray(rows) ? rows[0] : undefined;
	return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

function isActiveUserRow(row: MemberRow): boolean {
	return (
		trueFlag(row.is_active) &&
		textValue(row.status).toLowerCase() === 'active' &&
		!trueFlag(row.user_is_deleted)
	);
}

function isVendorAccountRow(row: MemberRow): boolean {
	return (
		textValue(row.account_type).toLowerCase() === 'vendor' ||
		hasValue(row.vendor_id) ||
		hasValue(row.vendor_row_id)
	);
}

function isEligibleExternalRow(row: MemberRow): boolean {
	const vendorId = positiveId(row.vendor_id);
	return (
		isActiveUserRow(row) &&
		textValue(row.account_type).toLowerCase() === 'vendor' &&
		!hasValue(row.employee_id) &&
		vendorId !== null &&
		positiveId(row.vendor_row_id) === vendorId &&
		!trueFlag(row.vendor_is_deleted) &&
		textValue(row.vendor_name) !== ''
	);
}

function buildExternalMember(
	row: MemberRow,
	rawMember: unknown
): Record<string, unknown> {
	const userId = positiveId(row.user_id);
	const role = (rawMember as Record<string, unknown>).role ?? 'Team Member';
	return {
		member_kind: 'external',
		user_id: userId,
		id: userId,
		vendor_id: positiveId(row.vendor_id),
		vendor_name: textValue(row.vendor_name),
		employee_id: null,
		account_type: 'vendor',
		name:
			textValue(row.full_name) ||
			textValue(row.username) ||
			textValue(row.email),
		email: textValue(row.email),
		department: textValue(row.department),
		position: '',
		role,
	};
}

function buildEmployeeMember(
	row: MemberRow,
	rawMember: unknown
): Record<string, unknown> {
	const userId = positiveId(row.user_id);
	const employeeId = positiveId(row.employee_row_id);
	const role = (rawMember as Record<string, unknown>).role ?? 'Team Member';
	const employeeName = employeeId
		? [textValue(row.first_name), textValue(row.last_name)]
				.filter(Boolean)
				.join(' ')
		: '';
	return {
		member_kind: 'employee',
		user_id: userId,
		id: userId,
		employee_id: employeeId,
		employee_pk: employeeId,
		employee_code: employeeId ? textValue(row.employee_code) || null : null,
		account_type: 'employee',
		vendor_id: null,
		name:
			employeeName ||
			textValue(row.full_name) ||
			textValue(row.username) ||
			textValue(row.email),
		email: textValue(row.email),
		department: textValue(row.employee_department) || textValue(row.department),
		position: textValue(row.employee_position),
		role,
	};
}

async function resolveMemberForAdd(
	teamDb: TeamDbConnection,
	rawMember: unknown
): Promise<{ ok: true; member: unknown } | TeamOperationFailure> {
	const identity = parseMemberIdentity(rawMember);
	if (!identity.ok) return identity;
	const row = await loadTargetMemberRow(teamDb, identity);
	if (!row || positiveId(row.user_id) === null) {
		return {
			ok: false,
			code: 'INVALID_MEMBER',
			error: 'The selected User Account was not found',
		};
	}
	if (isVendorAccountRow(row)) {
		if (!isEligibleExternalRow(row)) {
			return {
				ok: false,
				code: 'EXTERNAL_MEMBER_NOT_ELIGIBLE',
				error: EXTERNAL_MEMBER_ERROR,
			};
		}
		return { ok: true, member: buildExternalMember(row, rawMember) };
	}
	const accountType = textValue(row.account_type).toLowerCase();
	if (accountType && accountType !== 'employee') {
		return { ok: false, code: 'INVALID_MEMBER', error: INTERNAL_MEMBER_ERROR };
	}
	if (!isActiveUserRow(row)) {
		return { ok: false, code: 'INVALID_MEMBER', error: INTERNAL_MEMBER_ERROR };
	}
	return { ok: true, member: buildEmployeeMember(row, rawMember) };
}

function applyOperation(
	operation: TeamOperation,
	storedTeam: unknown,
	body: Record<string, unknown>,
	rights: { canChangeLeadDesignation: boolean; canClearFinalLead: boolean }
): TeamOperationResult {
	const options = {
		canChangeLeadDesignation: rights.canChangeLeadDesignation,
		canClearFinalLead: rights.canClearFinalLead,
		replacementLeadId: body.replacementLeadId,
	};
	if (operation === 'add_member') {
		return addProjectTeamMember(storedTeam, body.member, options);
	}
	if (operation === 'remove_member') {
		return removeProjectTeamMember(storedTeam, body.memberId, options);
	}
	return updateProjectTeamMemberRole(
		storedTeam,
		body.memberId,
		body.role,
		options
	);
}

export async function POST(
	request: Request,
	context: { params: Promise<{ id: string }> }
) {
	const { id } = await context.params;
	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;

	const { user, project, rights, leadPolicy, db, ownsDb } = access;
	const teamDb = db as TeamDbConnection;

	try {
		// Team management is its own authority; an update grant alone cannot
		// change the team.
		if (!rights.canManageTeam) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		let body: Record<string, unknown>;
		try {
			const parsed = await request.json();
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return badRequest('A team operation is required');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return badRequest('A team operation is required');
		}

		const unknownField = Object.keys(body).find(
			(key) => ALLOWED_FIELDS[key] !== true
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a team operation`
			);
		}

		const operation = body.operation;
		if (
			typeof operation !== 'string' ||
			!(OPERATIONS as readonly string[]).includes(operation)
		) {
			return badRequest('A valid team operation is required');
		}
		const namedOperation = operation as TeamOperation;

		if (namedOperation === 'add_member' && body.member === undefined) {
			return badRequest('member is required to add a team member');
		}
		if (
			namedOperation === 'add_member' &&
			body.member &&
			typeof body.member === 'object' &&
			!Array.isArray(body.member)
		) {
			const kind = (body.member as Record<string, unknown>).member_kind;
			if (
				kind !== undefined &&
				kind !== null &&
				kind !== '' &&
				kind !== 'employee' &&
				kind !== 'external'
			) {
				return badRequest('A valid member kind is required');
			}
		}
		if (
			(namedOperation === 'remove_member' ||
				namedOperation === 'update_role') &&
			body.memberId === undefined
		) {
			return badRequest('memberId is required for this team operation');
		}
		if (namedOperation === 'update_role' && body.role === undefined) {
			return badRequest('role is required to update a team member role');
		}

		// The stored row is the source of truth. Resolve its real key exactly
		// as the section PUT does, then lock just that row.
		const keyColumn =
			project.id !== undefined && project.id !== null ? 'id' : 'project_id';
		const keyValue = project[keyColumn];
		if (keyValue === undefined || keyValue === null) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		if (!teamDb.beginTransaction || !teamDb.commit || !teamDb.rollback) {
			throw new Error('The project connection cannot start a transaction');
		}

		await teamDb.beginTransaction();

		let committed = false;
		try {
			const [rows] = await teamDb.execute(
				`SELECT project_team FROM projects WHERE ${keyColumn} = ? AND isDelete = 0 FOR UPDATE`,
				[keyValue]
			);
			const storedRow = Array.isArray(rows) ? rows[0] : null;
			if (!storedRow) {
				await teamDb.rollback();
				return Response.json(
					{ success: false, error: PROJECT_ACCESS_DENIED },
					{ status: 403 }
				);
			}

			const storedTeam = storedRow.project_team;
			// The pre-lock decision is stale by definition. Recompute against
			// the locked team so a manager who lost authority between the
			// initial read and the lock cannot save through the old rights.
			const lockedRights = resolveProjectRights({
				user,
				project: { ...project, project_team: storedTeam },
				leadPolicy,
				financialPermissions: rights.financialAreas,
			});
			if (!lockedRights.canManageTeam) {
				await teamDb.rollback();
				return Response.json(
					{ success: false, error: PROJECT_ACCESS_DENIED },
					{ status: 403 }
				);
			}

			let effectiveBody = body;
			if (namedOperation === 'add_member') {
				const resolvedMember = await resolveMemberForAdd(teamDb, body.member);
				if (!resolvedMember.ok) {
					await teamDb.rollback();
					return conflict(resolvedMember);
				}
				effectiveBody = { ...body, member: resolvedMember.member };
			}

			const result = applyOperation(
				namedOperation,
				storedTeam,
				effectiveBody,
				lockedRights
			);
			if (!result.ok) {
				await teamDb.rollback();
				return conflict(result);
			}

			const [updateResult] = await teamDb.execute(
				`UPDATE projects SET project_team = ? WHERE ${keyColumn} = ? AND isDelete = 0`,
				[JSON.stringify(result.team), keyValue]
			);
			const affectedRows =
				(updateResult as { affectedRows?: number } | undefined)?.affectedRows ??
				0;
			if (affectedRows === 0) {
				await teamDb.rollback();
				return Response.json(
					{ success: false, error: PROJECT_ACCESS_DENIED },
					{ status: 403 }
				);
			}

			await teamDb.commit();
			committed = true;

			const before = parseProjectTeam(storedTeam);
			await logActivity({
				userId: user.id ?? '',
				actionType: 'update',
				resourceType: 'project',
				resourceId: String(keyValue),
				description:
					namedOperation === 'add_member'
						? `Added ${memberLabel(result.member)} to the project team`
						: namedOperation === 'remove_member'
							? `Removed ${memberLabel(result.member)} from the project team`
							: `Changed the project role of ${memberLabel(result.member)}`,
				details: {
					operation: namedOperation,
					before,
					after: result.team,
					member: result.member,
				},
				request,
			});

			const nextRights = resolveProjectRights({
				user,
				project: { ...project, project_team: JSON.stringify(result.team) },
				leadPolicy,
				financialPermissions: rights.financialAreas,
			});

			return Response.json({
				success: true,
				data: { project_team: result.team, rights: nextRights },
			});
		} catch (error) {
			if (!committed) {
				try {
					await teamDb.rollback();
				} catch (rollbackError) {
					console.error('Team update rollback failed:', rollbackError);
				}
			}
			throw error;
		}
	} catch (error) {
		console.error('Project team update error:', error);
		return Response.json(
			{ success: false, error: 'Failed to update the project team' },
			{ status: 500 }
		);
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn('Error releasing DB connection in team route:', error);
			}
		}
	}
}
