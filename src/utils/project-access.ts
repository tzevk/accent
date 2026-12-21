import type { PoolConnection } from 'mysql2/promise';

function normalizeText(value: unknown): string {
	return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Explicit stored kind of one project team member. */
export const PROJECT_TEAM_MEMBER_KINDS = ['employee', 'external'] as const;

export type ProjectTeamMemberKind = (typeof PROJECT_TEAM_MEMBER_KINDS)[number];

/**
 * One stored member in a project's JSON team list.
 *
 * Internal employees keep the existing record shape and may omit
 * `member_kind`. External Team Members store `member_kind: 'external'`, their
 * User Account id in `user_id`, the vendor reference, and `employee_id: null`.
 * Legacy vendor-linked records without `member_kind` are normalized by their
 * non-empty `vendor_id`.
 */
export type ProjectTeamMember = {
	member_kind?: ProjectTeamMemberKind | string | null;
	user_id?: number | string | null;
	id?: number | string | null;
	employee_id?: number | string | null;
	vendor_id?: number | string | null;
	vendor_name?: string | null;
	email?: string | null;
	name?: string | null;
	role?: string | null;
	[key: string]: unknown;
};
type ProjectTeamRecord = ProjectTeamMember;

function hasIdentifierValue(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	const text = String(value).trim();
	return text !== '' && text !== 'null' && text !== 'undefined';
}

/**
 * Resolve the stored member kind. An explicit `member_kind` wins; a record
 * without one is External when it carries a vendor reference (the legacy
 * vendor-linked team shape), otherwise an internal Employee.
 */
export function normalizeProjectTeamMemberKind(
	member: unknown
): ProjectTeamMemberKind {
	if (!member || typeof member !== 'object' || Array.isArray(member)) {
		return 'employee';
	}
	const record = member as Record<string, unknown>;
	const explicit = normalizeText(record.member_kind);
	if (explicit === 'external') return 'external';
	if (explicit === 'employee') return 'employee';
	if (record.is_external_team_member === true) return 'external';
	if (normalizeText(record.account_type) === 'vendor') return 'external';
	if (hasIdentifierValue(record.vendor_id)) return 'external';
	if (normalizeText(record.vendor_name) !== '') return 'external';
	return 'employee';
}

/** True when the stored member is an External Team Member. */
export function isExternalTeamMemberRecord(member: unknown): boolean {
	return normalizeProjectTeamMemberKind(member) === 'external';
}

/**
 * The single display label for an External Team Member. The vendor name
 * identifies the worker in project UI; the linked User Account's personal
 * name stays out of visible labels.
 */
export function externalTeamMemberLabel(vendorName: unknown): string {
	const vendor = typeof vendorName === 'string' ? vendorName.trim() : '';
	return vendor ? `External - ${vendor}` : 'External';
}

/**
 * Parse the stored JSON team list without trusting malformed data.
 * Exported so team mutations read the same records as membership checks.
 */
export function parseProjectTeam(projectTeam: unknown): ProjectTeamRecord[] {
	if (projectTeam === null || projectTeam === undefined) return [];

	let team: unknown = projectTeam;
	if (typeof projectTeam === 'string') {
		try {
			team = JSON.parse(projectTeam);
		} catch {
			return [];
		}
	}

	if (!Array.isArray(team)) return [];
	return team.filter(
		(member): member is ProjectTeamRecord =>
			Boolean(member) && typeof member === 'object'
	);
}

/**
 * Lead identity is the team member's role value exactly `Project Lead`
 * after trimming and case folding. Designation, position, and account role
 * never establish lead authority.
 */
export function isProjectLeadRole(role: unknown): boolean {
	return normalizeText(role) === 'project lead';
}

/**
 * Resolve a user's relationship to one project from the stored team list.
 * Identity matching keeps the existing tolerance for user id, legacy id, and
 * email (case-insensitive). External Team Members are still current team
 * members for activity participation, but never read as Project Lead.
 */
export function getProjectTeamMembership(
	projectTeam: unknown,
	userId: number | string,
	userEmail?: string | null
): {
	isMember: boolean;
	isLead: boolean;
	isExternal: boolean;
	isInternal: boolean;
	memberKind: ProjectTeamMemberKind | null;
	member: ProjectTeamRecord | null;
} {
	const normalizedUserId = String(userId ?? '').trim();
	const normalizedEmail = normalizeText(userEmail);

	const member =
		parseProjectTeam(projectTeam).find((record) => {
			const external = isExternalTeamMemberRecord(record);
			// Legacy vendor-linked records may carry the overloaded User
			// Account id in employee_id; explicit external records keep it null.
			const memberIds = [
				record.user_id,
				record.id,
				...(external ? [record.employee_id] : []),
			]
				.filter(hasIdentifierValue)
				.map((value) => String(value).trim());
			const memberEmail = normalizeText(record.email);

			return (
				(Boolean(normalizedUserId) && memberIds.includes(normalizedUserId)) ||
				(Boolean(normalizedEmail) && memberEmail === normalizedEmail)
			);
		}) ?? null;

	const isMember = member !== null;
	const isExternal = isMember && isExternalTeamMemberRecord(member);
	const memberKind: ProjectTeamMemberKind | null = isMember
		? isExternal
			? 'external'
			: 'employee'
		: null;

	return {
		isMember,
		// Lead authority is internal-only; external membership never grants it.
		isLead: isMember && !isExternal && isProjectLeadRole(member?.role),
		isExternal,
		isInternal: isMember && !isExternal,
		memberKind,
		member,
	};
}

/**
 * Check whether a user is represented in a project's JSON team list.
 * Both internal and External Team Members match; assignment membership is
 * activity participation, not workspace access. The stored list has appeared
 * with both user IDs and employee-like IDs, so all supported identity fields
 * are checked without trusting malformed data.
 */
export function isUserInProjectTeam(
	projectTeam: unknown,
	userId: number | string,
	userEmail?: string | null
): boolean {
	return getProjectTeamMembership(projectTeam, userId, userEmail).isMember;
}

/**
 * Check normalized activity assignments for any identifier belonging to the
 * resolved project row. Dashboard assignments use project_id, while other
 * project relations may use the numeric row id or project_code.
 */
export async function hasUserProjectAssignment(
	db: Pick<PoolConnection, 'execute'>,
	project: {
		id?: number | string;
		project_id?: number | string;
		project_code?: number | string;
	},
	userId: number | string
): Promise<boolean> {
	const projectIdentifiers = [
		project?.id,
		project?.project_id,
		project?.project_code,
	]
		.filter((value) => value !== null && value !== undefined)
		.map((value) => String(value).trim())
		.filter(Boolean);

	const uniqueIdentifiers = [...new Set(projectIdentifiers)];
	if (uniqueIdentifiers.length === 0) return false;

	const placeholders = uniqueIdentifiers.map(() => '?').join(', ');
	const [rows] = await db.execute(
		`SELECT 1 FROM user_activity_assignments
         WHERE user_id = ? AND project_id IN (${placeholders})
         LIMIT 1`,
		[userId, ...uniqueIdentifiers]
	);

	return Array.isArray(rows) && rows.length > 0;
}
