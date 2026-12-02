/**
 * Canonical monthly Attendance Summary refresh.
 *
 * `employee_attendance` is the source of truth for a month. This module
 * rebuilds the derived `employee_attendance_summary` row for an Employee and
 * every unique month touched by the supplied dates, or removes the row when
 * the month has no Attendance Records left.
 *
 * Counting rules (shared with src/lib/attendance-summary.ts):
 * - P / A / WO / H are whole-day flags;
 * - OT keeps the existing summary convention: it is not a separate Present
 *   count, but its recorded hours still add to the overtime total;
 * - PL / CL / SL / EL are paid leave and use the row's `leave_days` fraction
 *   (NULL means a legacy/full day, 0.5 means half-day leave);
 * - LWP / UL are unpaid and use the same fraction; UL groups with LWP;
 * - HD keeps one half-day row; an application-authored `leave_days = 0.5`
 *   marks the non-worked, unpaid half and adds 0.5 to LWP only. HD's own
 *   payable/convention contribution is unchanged.
 *
 * The caller owns the Employee mutex and passes its mysql2 connection; this
 * helper wraps Drizzle around that same connection, opens no transaction, and
 * never mutates Attendance Records.
 */
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';

/** Raw `employee_attendance` evidence used by the summary projection. */
export interface AttendanceSummaryRow {
	status?: unknown;
	overtime_hours?: unknown;
	in_time?: unknown;
	out_time?: unknown;
	idle_time?: unknown;
	leave_days?: unknown;
}

/** The monthly columns this module owns in `employee_attendance_summary`. */
export interface AttendanceMonthSummary {
	totalPresent: number;
	totalAbsent: number;
	totalWeeklyOff: number;
	totalHoliday: number;
	totalPrivilegeLeave: number;
	totalCasualLeave: number;
	totalSickLeave: number;
	totalEarnedLeave: number;
	totalLwp: number;
	totalHalfDay: number;
	totalOvertimeHours: number;
	totalWorkingHours: number;
	stdInTime: string | null;
	stdOutTime: string | null;
}

type SummaryRow = Record<string, unknown>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isSummaryRow(row: unknown): row is SummaryRow {
	return (
		row !== null &&
		typeof row === 'object' &&
		!Array.isArray(row) &&
		'status' in row
	);
}

/**
 * Drizzle/mysql2 returns `[rows, fields]` for a SELECT. Any other shape is a
 * contract failure rather than an empty month, so only a genuine zero-row
 * result can delete the derived summary.
 */
function selectRows(value: unknown): SummaryRow[] {
	let rows: unknown[];
	if (Array.isArray(value) && Array.isArray(value[0])) {
		rows = value[0];
	} else if (Array.isArray(value)) {
		rows = value;
	} else if (
		value !== null &&
		typeof value === 'object' &&
		'rows' in value &&
		Array.isArray(value.rows)
	) {
		rows = value.rows;
	} else {
		throw new Error('Unexpected employee_attendance query result');
	}

	const typed = rows.filter(isSummaryRow);
	if (typed.length !== rows.length) {
		throw new Error('Unexpected employee_attendance row shape');
	}
	return typed;
}

function normalizeStatus(value: unknown): string {
	return value === null || value === undefined
		? ''
		: String(value).trim().toUpperCase();
}

function numberValue(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

/**
 * Leave quantity for one date. Legacy/NULL rows are full application days;
 * application-authored rows carry 0.5 or 1 (DECIMAL(3,1)).
 */
function leaveFraction(row: AttendanceSummaryRow): number {
	const value = numberValue(row.leave_days);
	return value !== null && value >= 0 ? value : 1;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function timeText(value: unknown): string | null {
	if (value === null || value === undefined || value === '') return null;
	return String(value);
}

/** Minutes since midnight from a mysql2 TIME value ("09:00:00"). */
function clockMinutes(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const [hours, minutes] = String(value).substring(0, 5).split(':').map(Number);
	if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
	return hours * 60 + minutes;
}

/**
 * Existing `employee_attendance_summary.total_working_hours` convention:
 * P/HD/OT days use the stored in/out span (09:00–17:30 when blank), with
 * recorded idle minutes removed; HD credits half of that span. Leave days
 * contribute no worked hours.
 */
function workedHours(row: AttendanceSummaryRow, status: string): number {
	if (status !== 'P' && status !== 'HD' && status !== 'OT') return 0;
	const inMinutes = clockMinutes(row.in_time) ?? 9 * 60;
	const outMinutes = clockMinutes(row.out_time) ?? 17 * 60 + 30;
	if (outMinutes <= inMinutes) return 0;
	const idleMinutes = numberValue(row.idle_time) ?? 0;
	let hours = Math.max(0, (outMinutes - inMinutes - idleMinutes) / 60);
	if (status === 'HD') hours /= 2;
	return hours;
}

/**
 * Pure projection of one month's canonical Attendance Records. Exported so
 * the counting rules can be tested without a database.
 */
export function summarizeAttendanceRows(
	rows: readonly AttendanceSummaryRow[]
): AttendanceMonthSummary {
	const summary: AttendanceMonthSummary = {
		totalPresent: 0,
		totalAbsent: 0,
		totalWeeklyOff: 0,
		totalHoliday: 0,
		totalPrivilegeLeave: 0,
		totalCasualLeave: 0,
		totalSickLeave: 0,
		totalEarnedLeave: 0,
		totalLwp: 0,
		totalHalfDay: 0,
		totalOvertimeHours: 0,
		totalWorkingHours: 0,
		stdInTime: null,
		stdOutTime: null,
	};

	for (const row of rows) {
		const status = normalizeStatus(row.status);
		const fraction = leaveFraction(row);

		switch (status) {
			case 'P':
				summary.totalPresent += 1;
				break;
			case 'A':
				summary.totalAbsent += 1;
				break;
			case 'WO':
				summary.totalWeeklyOff += 1;
				break;
			case 'H':
				summary.totalHoliday += 1;
				break;
			case 'PL':
				summary.totalPrivilegeLeave += fraction;
				break;
			case 'CL':
				summary.totalCasualLeave += fraction;
				break;
			case 'SL':
				summary.totalSickLeave += fraction;
				break;
			case 'EL':
				summary.totalEarnedLeave += fraction;
				break;
			case 'LWP':
			case 'UL':
				summary.totalLwp += fraction;
				break;
			case 'HD': {
				summary.totalHalfDay += 1;
				const unpaidHalf = numberValue(row.leave_days);
				if (unpaidHalf !== null && unpaidHalf > 0) {
					summary.totalLwp += unpaidHalf;
				}
				break;
			}
			default:
				break;
		}

		summary.totalOvertimeHours += numberValue(row.overtime_hours) ?? 0;
		summary.totalWorkingHours += workedHours(row, status);

		const inTime = timeText(row.in_time);
		if (inTime !== null) summary.stdInTime = inTime;
		const outTime = timeText(row.out_time);
		if (outTime !== null) summary.stdOutTime = outTime;
	}

	summary.totalPrivilegeLeave = round1(summary.totalPrivilegeLeave);
	summary.totalCasualLeave = round1(summary.totalCasualLeave);
	summary.totalSickLeave = round1(summary.totalSickLeave);
	summary.totalEarnedLeave = round1(summary.totalEarnedLeave);
	summary.totalLwp = round1(summary.totalLwp);
	summary.totalOvertimeHours = round2(summary.totalOvertimeHours);
	summary.totalWorkingHours = round2(summary.totalWorkingHours);
	return summary;
}

function monthOf(date: string): string {
	if (!DATE_RE.test(date)) {
		throw new Error(`Invalid attendance date: ${date}`);
	}
	const parsed = new Date(`${date}T00:00:00Z`);
	if (
		Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== date
	) {
		throw new Error(`Invalid attendance date: ${date}`);
	}
	return date.slice(0, 7);
}

/** Sargable half-open bounds for `attendance_date` (YYYY-MM-DD strings). */
function monthBounds(month: string): { start: string; endExclusive: string } {
	const year = Number(month.slice(0, 4));
	const monthNumber = Number(month.slice(5, 7));
	const endExclusive =
		monthNumber === 12
			? `${year + 1}-01-01`
			: `${year}-${String(monthNumber + 1).padStart(2, '0')}-01`;
	return { start: `${month}-01`, endExclusive };
}

/**
 * Rebuild `employee_attendance_summary` for the unique months containing
 * `dates`. Reads the whole month (not only the supplied dates) so deletions
 * and edits produce a coherent summary. A month with no rows loses its
 * derived summary row.
 */
export async function refreshAttendanceSummaries(
	db: PoolConnection,
	employeeId: number,
	dates: readonly string[]
): Promise<void> {
	if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
		throw new Error('employeeId must be a positive integer');
	}
	const months = [...new Set(dates.map(monthOf))].sort();
	if (months.length === 0) return;
	const ddb = drizzle({ client: db });

	for (const month of months) {
		const { start, endExclusive } = monthBounds(month);
		const result = await ddb.execute(sql`
			SELECT status, overtime_hours, in_time, out_time, idle_time, leave_days
			FROM employee_attendance
			WHERE employee_id = ${employeeId}
			  AND attendance_date >= ${start}
			  AND attendance_date < ${endExclusive}
			ORDER BY attendance_date ASC, id ASC
		`);
		const rows = selectRows(result);

		if (rows.length === 0) {
			await ddb.execute(sql`
				DELETE FROM employee_attendance_summary
				WHERE employee_id = ${employeeId} AND month = ${month}
			`);
			continue;
		}

		const summary = summarizeAttendanceRows(rows);
		await ddb.execute(sql`
			INSERT INTO employee_attendance_summary
				(employee_id, month, total_present, total_absent, total_weekly_off,
				 total_holiday, total_privilege_leave, total_casual_leave,
				 total_sick_leave, total_earned_leave, total_lwp, total_half_day,
				 total_overtime_hours, total_working_hours, std_in_time, std_out_time)
			VALUES
				(${employeeId}, ${month}, ${summary.totalPresent}, ${summary.totalAbsent},
				 ${summary.totalWeeklyOff}, ${summary.totalHoliday},
				 ${summary.totalPrivilegeLeave}, ${summary.totalCasualLeave},
				 ${summary.totalSickLeave}, ${summary.totalEarnedLeave}, ${summary.totalLwp},
				 ${summary.totalHalfDay}, ${summary.totalOvertimeHours},
				 ${summary.totalWorkingHours}, ${summary.stdInTime}, ${summary.stdOutTime})
			ON DUPLICATE KEY UPDATE
				total_present = VALUES(total_present),
				total_absent = VALUES(total_absent),
				total_weekly_off = VALUES(total_weekly_off),
				total_holiday = VALUES(total_holiday),
				total_privilege_leave = VALUES(total_privilege_leave),
				total_casual_leave = VALUES(total_casual_leave),
				total_sick_leave = VALUES(total_sick_leave),
				total_earned_leave = VALUES(total_earned_leave),
				total_lwp = VALUES(total_lwp),
				total_half_day = VALUES(total_half_day),
				total_overtime_hours = VALUES(total_overtime_hours),
				total_working_hours = VALUES(total_working_hours),
				std_in_time = VALUES(std_in_time),
				std_out_time = VALUES(std_out_time),
				updated_at = CURRENT_TIMESTAMP
		`);
	}
}
