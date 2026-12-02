/**
 * Client-safe attendance/leave classification shared by the server report
 * readers and the Timesheet grid. Pure — no DB imports — so a `'use client'`
 * component can apply the same rules as `timesheet-report/data-source.ts`
 * without pulling MySQL into the browser bundle.
 */

export type StatusKind =
	| 'present'
	| 'half_day'
	| 'weekly_off'
	| 'holiday'
	| 'absent'
	| 'leave'
	| 'other';

/** Authored leave statuses, spelled the way the Excel template spells them. */
export const LEAVE_STATUSES = new Set([
	'PL',
	'CL',
	'SL',
	'ML',
	'EL',
	'L',
	'LWP',
	'UL',
]);

/** Classify an attendance status into a display kind. */
export function statusKind(status: string | null | undefined): StatusKind {
	if (!status) return 'other';
	const st = status.toUpperCase();
	if (st === 'P') return 'present';
	if (st === 'OT') return 'present'; // overtime day still counts as present
	if (st === 'HD') return 'half_day';
	if (st === 'WO') return 'weekly_off';
	if (st === 'H') return 'holiday';
	if (st === 'A') return 'absent';
	if (LEAVE_STATUSES.has(st)) return 'leave';
	return 'other';
}

/**
 * Approved leave charged on one attendance day: 1 full, 0.5 half, 0 none.
 *
 * `employee_attendance.leave_days` is authoritative for newly approved rows
 * (DECIMAL, 0.5 or 1). A null/absent value is a legacy row and falls back to
 * its status: `HD` is a half day, a leave code is a full day. Anything else
 * (ordinary present/absent/off rows) charges no leave.
 */
export function leaveDaysForStatus(
	status: string | null | undefined,
	leaveDays?: number | string | null
): number {
	const raw =
		typeof leaveDays === 'string'
			? leaveDays.trim() === ''
				? null
				: Number(leaveDays)
			: typeof leaveDays === 'number'
				? leaveDays
				: null;
	if (raw !== null && Number.isFinite(raw) && (raw === 0.5 || raw === 1)) {
		return raw;
	}
	const kind = statusKind(status);
	if (kind === 'half_day') return 0.5;
	if (kind === 'leave') return 1;
	return 0;
}

/**
 * Whether the row carries *application-authored* leave evidence: an explicit
 * fraction (including an unpaid HD with 0.5), or a leave status on a legacy
 * row without the column. A plain `HD` row with no fraction is HR's half-day
 * intent, not a leave application, so an explicit weekly-off override on it
 * still wins.
 */
export function hasApplicationLeave(
	status: string | null | undefined,
	leaveDays?: number | string | null
): boolean {
	if (leaveDays != null && leaveDays !== '') {
		const value = typeof leaveDays === 'string' ? Number(leaveDays) : leaveDays;
		if (Number.isFinite(value) && (value === 0.5 || value === 1)) return true;
	}
	return statusKind(status) === 'leave';
}
