/**
 * Worker attribution for `logged_activity_assignments.daily_entries` readers.
 *
 * An assignment's recorded `employee_id` is authoritative, including for
 * historical rows. If it is absent, Employee ownership comes only from the
 * linked account's canonical `users.employee_id`; display and login identifiers
 * do not establish Employee ownership.
 *
 * An External Team Member is a vendor-linked User Account with no Employee
 * record. Its hours are attributed to the external User Account and never to
 * an Employee. Project-effort readers include both kinds; Employee-only
 * readers (utilisation, attendance, payroll, billing, cost) keep only Employee
 * hours. Every reader applies this one rule.
 *
 * Pure: rows in, attribution out — no database, framework, or clock reads.
 * Callers own their queries and aggregation; this module owns only attribution.
 */

export type LoggedHoursAttributionKind =
	| 'employee'
	| 'external'
	| 'unattributed';

export interface LoggedHoursAttribution {
	kind: LoggedHoursAttributionKind;
	/** Employee id for an Employee row; 0 otherwise. */
	employeeId: number;
	/** User Account id for a linked account; 0 when unknown. */
	userId: number;
}

/** Minimal shape of an assignment row and its linked account identity. */
export interface AssignmentResolutionRow {
	employee_id?: number | string | null;
	user_employee_id?: number | string | null;
	user_id?: number | string | null;
	/** Linked account's vendor id (`users.vendor_id`). */
	user_vendor_id?: number | string | null;
	/** Work Period external owner (`work_periods.external_user_id`). */
	external_user_id?: number | string | null;
}

function positiveId(value: unknown): number {
	const id = Number(value);
	return Number.isFinite(id) && id > 0 ? id : 0;
}

/**
 * The worker an assignment row belongs to. Recorded Employee wins over the
 * linked account; a vendor-linked account without an Employee is an External
 * Team Member; anything else is unattributed.
 */
export function resolveLoggedHoursAttribution(
	row: AssignmentResolutionRow
): LoggedHoursAttribution {
	const userId = positiveId(row.user_id);
	const recordedEmployeeId = positiveId(row.employee_id);
	if (recordedEmployeeId) {
		return { kind: 'employee', employeeId: recordedEmployeeId, userId };
	}
	const linkedEmployeeId = positiveId(row.user_employee_id);
	if (linkedEmployeeId) {
		return { kind: 'employee', employeeId: linkedEmployeeId, userId };
	}
	const externalUserId = positiveId(row.external_user_id);
	if (externalUserId) {
		return { kind: 'external', employeeId: 0, userId: externalUserId };
	}
	const vendorId = positiveId(row.user_vendor_id);
	if (vendorId && userId) {
		return { kind: 'external', employeeId: 0, userId };
	}
	return { kind: 'unattributed', employeeId: 0, userId };
}

/**
 * The Employee an assignment row belongs to, or 0 when neither recorded
 * assignment nor linked account identifies an Employee. External Team Member
 * rows always resolve to 0, so Employee-only readers exclude them.
 */
export function resolveLoggedHoursEmployeeId(
	row: AssignmentResolutionRow
): number {
	return resolveLoggedHoursAttribution(row).employeeId;
}

/**
 * The External Team Member User Account an assignment row belongs to, or 0
 * when the row is not External Team Member work.
 */
export function resolveLoggedHoursExternalUserId(
	row: AssignmentResolutionRow
): number {
	const attribution = resolveLoggedHoursAttribution(row);
	return attribution.kind === 'external' ? attribution.userId : 0;
}
