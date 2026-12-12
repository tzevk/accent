/**
 * Project Lead review of a Project's recorded work for payroll evidence.
 *
 * A review is per Project, Employee, and IST month. It is optional supporting
 * evidence for payroll: payroll never requires it, never reads pay from it,
 * and the review surface never receives pay amounts, Pay Basis, or Payroll
 * Slip data.
 *
 * Rows are append-only versions. A correction or a withdrawal inserts the next
 * version for the same Project + Employee + month, so the prior state remains
 * stored history. Only the highest version is current. A Lead may review only
 * work recorded on a Project they lead; the route enforces that through the
 * shared Project Lead policy.
 *
 * This module is pure: no database, framework, or clock reads.
 */

import type { TimesheetEvidenceSnapshot } from './timesheet-submission';

/** The stored states of one review version. */
export const PROJECT_WORK_REVIEW_STATUSES = ['reviewed', 'withdrawn'] as const;

export type ProjectWorkReviewStatus =
	(typeof PROJECT_WORK_REVIEW_STATUSES)[number];

/** The two recorded actions. A correction is another `review`. */
export const PROJECT_WORK_REVIEW_ACTIONS = ['review', 'withdraw'] as const;

export type ProjectWorkReviewAction =
	(typeof PROJECT_WORK_REVIEW_ACTIONS)[number];

export const PROJECT_WORK_REVIEW_NOTE_MAX_LENGTH = 1000;

/** Named refusals a caller can act on. */
export type ProjectWorkReviewProblem =
	| 'month_invalid'
	| 'employee_invalid'
	| 'action_invalid'
	| 'note_invalid'
	| 'project_invalid'
	| 'project_not_found'
	| 'review_not_found'
	| 'work_not_found'
	| 'work_read_failed'
	| 'work_evidence_invalid';

/** One stored review version with the display identity around it. */
export interface ProjectWorkReviewSummary {
	id: number;
	project_id: number;
	employee_id: number;
	/** `YYYY-MM`, always the IST month. */
	month: string;
	version: number;
	status: ProjectWorkReviewStatus;
	note: string | null;
	/** User Account that recorded this version. */
	reviewed_by: number;
	reviewed_by_name: string | null;
	/** UTC DATETIME string, as stored. */
	reviewed_at: string;
	project_code: string | null;
	project_name: string | null;
}

const REVIEW_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const STORED_REVIEW_MONTH = /^(\d{4})-(0[1-9]|1[0-2])/;

/** Validate a request month, returning `YYYY-MM` or null. */
export function normalizeProjectWorkReviewMonth(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return REVIEW_MONTH.test(trimmed) ? trimmed : null;
}

/** Normalize a stored `month` date to `YYYY-MM`. */
export function projectWorkReviewMonthFromDate(value: unknown): string | null {
	if (value instanceof Date) {
		const year = value.getUTCFullYear();
		const month = value.getUTCMonth() + 1;
		if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
		return `${year}-${String(month).padStart(2, '0')}`;
	}
	if (typeof value !== 'string') return null;
	const match = STORED_REVIEW_MONTH.exec(value);
	return match ? `${match[1]}-${match[2]}` : null;
}

export function normalizeProjectWorkReviewAction(
	value: unknown
): ProjectWorkReviewAction | null {
	return value === 'review' || value === 'withdraw' ? value : null;
}

/** The Employee is chosen by the browser, but identity must be a positive id. */
export function normalizeReviewEmployeeId(value: unknown): number | null {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && value.trim() !== ''
				? Number(value)
				: NaN;
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * The optional note is trimmed. Blank means no note. Anything above the stored
 * limit is refused rather than silently truncated.
 */
export function normalizeProjectWorkReviewNote(
	value: unknown
):
	| { ok: true; note: string | null }
	| { ok: false; problem: 'note_invalid'; detail: string } {
	if (value === null || value === undefined) return { ok: true, note: null };
	if (typeof value !== 'string') {
		return {
			ok: false,
			problem: 'note_invalid',
			detail: 'The review note must be text.',
		};
	}
	const note = value.trim();
	if (note === '') return { ok: true, note: null };
	if (note.length > PROJECT_WORK_REVIEW_NOTE_MAX_LENGTH) {
		return {
			ok: false,
			problem: 'note_invalid',
			detail: `The review note must be ${PROJECT_WORK_REVIEW_NOTE_MAX_LENGTH} characters or fewer.`,
		};
	}
	return { ok: true, note };
}

/** The next version follows the highest recorded version. */
export function nextProjectWorkReviewVersion(
	latestVersion: number | null
): number {
	const latest =
		latestVersion !== null &&
		Number.isFinite(latestVersion) &&
		latestVersion > 0
			? Math.floor(latestVersion)
			: 0;
	return latest + 1;
}

function nullableText(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== ''
		? value.trim()
		: null;
}

function isStatus(value: unknown): value is ProjectWorkReviewStatus {
	return (
		typeof value === 'string' &&
		(PROJECT_WORK_REVIEW_STATUSES as readonly string[]).includes(value)
	);
}

/** Map a joined database row; null when it is not a valid review version. */
export function mapProjectWorkReviewRow(
	row: Record<string, unknown>
): ProjectWorkReviewSummary | null {
	const id = Number(row.id);
	const projectId = Number(row.project_id);
	const employeeId = Number(row.employee_id);
	const version = Number(row.version);
	const reviewedBy = Number(row.reviewed_by);
	const month = projectWorkReviewMonthFromDate(row.month);
	const reviewedAt =
		typeof row.reviewed_at === 'string' ? row.reviewed_at : '';
	if (
		!Number.isSafeInteger(id) ||
		id <= 0 ||
		!Number.isSafeInteger(projectId) ||
		projectId <= 0 ||
		!Number.isSafeInteger(employeeId) ||
		employeeId <= 0 ||
		!Number.isSafeInteger(version) ||
		version <= 0 ||
		!Number.isSafeInteger(reviewedBy) ||
		reviewedBy <= 0 ||
		!month ||
		!reviewedAt ||
		!isStatus(row.status)
	) {
		return null;
	}
	return {
		id,
		project_id: projectId,
		employee_id: employeeId,
		month,
		version,
		status: row.status,
		note: nullableText(row.note),
		reviewed_by: reviewedBy,
		reviewed_by_name: nullableText(row.reviewed_by_name),
		reviewed_at: reviewedAt,
		project_code: nullableText(row.project_code),
		project_name: nullableText(row.project_name),
	};
}

/**
 * True when the submitted work evidence includes this Project's recorded work.
 * A Lead of one Project must not be able to review another Project's work, so
 * the route refuses when no assignment matches this Project's identity or code.
 */
export function evidenceCoversProject(
	evidence: TimesheetEvidenceSnapshot,
	project: { project_id?: unknown; project_code?: unknown }
): boolean {
	const projectId = Number(project.project_id);
	const hasId = Number.isSafeInteger(projectId) && projectId > 0;
	const projectCode =
		typeof project.project_code === 'string'
			? project.project_code.trim().toLowerCase()
			: '';
	return evidence.assignments.some((assignment) => {
		if (hasId && assignment.project_id === projectId) return true;
		return (
			projectCode !== '' &&
			typeof assignment.project_code === 'string' &&
			assignment.project_code.trim().toLowerCase() === projectCode
		);
	});
}

/** The label beside the Employee row in the admin Timesheet report. */
export function projectWorkReviewStateLabel(
	status: ProjectWorkReviewStatus | null
): string {
	if (status === 'reviewed') return 'Reviewed';
	if (status === 'withdrawn') return 'Review withdrawn';
	return 'Not reviewed';
}
