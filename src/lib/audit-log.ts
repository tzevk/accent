/**
 * Shared contract of the audit log: `GET /api/audit-logs` returns it and
 * `/admin/audit-logs` renders it.
 *
 * Each source is one table, with its own read permission:
 * - `access`: `audit_logs`, permission changes. `users:read` or
 *   `admin_audit_logs:read`.
 * - `payroll`: `payroll_audit_logs`. `payroll:read`, because the values hold
 *   salary figures.
 * - `activity`: server-recorded business changes and sign-ins from
 *   `user_activity_logs`. `admin_audit_logs:read`.
 */
export const AUDIT_SOURCES = ['access', 'payroll', 'activity'] as const;

export type AuditSource = (typeof AUDIT_SOURCES)[number];

export const AUDIT_SOURCE_LABELS: Record<AuditSource, string> = {
	access: 'Access',
	payroll: 'Payroll',
	activity: 'Business activity',
};

/** Actions of `user_activity_logs` that belong in the audit log. */
export const AUDITED_ACTIVITY_ACTIONS = [
	'login',
	'logout',
	'create',
	'update',
	'delete',
	'assign',
	'approve',
	'reject',
	'upload',
] as const;

export const AUDIT_ACTION_LABELS: Record<string, string> = {
	update_permissions: 'Updated Permissions',
	create: 'Created',
	update: 'Updated',
	delete: 'Deleted',
	approve: 'Approved',
	reject: 'Rejected',
	assign: 'Assigned',
	upload: 'Uploaded',
	finalize: 'Finalized',
	lock: 'Locked',
	reopen: 'Reopened',
	correct: 'Corrected',
	revise: 'Revised',
	cancel: 'Cancelled',
	login: 'Logged In',
	logout: 'Logged Out',
};

/** Resource names whose stored key does not read well once humanized. */
const RESOURCE_LABELS: Record<string, string> = {
	leave_applications: 'Leave Applications',
	employee_leaves: 'Leave Allowances',
	deliverables_master: 'Deliverables',
	project_activity_save: 'Project Activity Progress',
	payroll_employee_allocation: 'Payroll Allocation',
	payroll_allocation_reconstruction: 'Payroll Allocation Reconstruction',
};

const humanize = (key: string): string =>
	key
		.split('_')
		.filter(Boolean)
		.map((word) => word[0].toUpperCase() + word.slice(1))
		.join(' ');

export const auditActionLabel = (action: string): string =>
	AUDIT_ACTION_LABELS[action] ?? humanize(action);

export const auditResourceLabel = (resource: string | null): string =>
	resource ? (RESOURCE_LABELS[resource] ?? humanize(resource)) : '—';

export interface AuditLogEntry {
	/** Unique across sources: `<source>:<id>`. */
	key: string;
	source: AuditSource;
	id: number;
	user_id: number;
	username: string | null;
	action: string;
	resource: string | null;
	resource_id: number | null;
	/** Parsed JSON, or the raw text when the stored value is not valid JSON. */
	old_value: unknown;
	/** For `activity` rows this is `details`, which has no previous value. */
	new_value: unknown;
	description: string | null;
	/** `activity` rows only: `success`, `failed` or `pending`. */
	status: string | null;
	ip_address: string | null;
	user_agent: string | null;
	created_at: string;
}

export interface AuditLogResponse {
	success: true;
	data: AuditLogEntry[];
	pagination: {
		page: number;
		limit: number;
		total: number;
		totalPages: number;
	};
	/** Sources this reader may see, in `AUDIT_SOURCES` order. */
	sources: AuditSource[];
	/** Resource keys this reader may filter by, sorted. */
	resources: string[];
}
