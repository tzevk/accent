/**
 * Server-side data fetch + pure transforms for the Timesheet report.
 *
 * Shared by:
 *   - GET /api/reports/timesheet-report          (JSON, route.ts)
 *   - GET /api/reports/timesheet-report/download (Excel, download/route.ts)
 *
 * The report renders a monthly timesheet matrix for one employee, in the
 * same shape as the Excel monthly-timesheet template used by the company
 * (see docs/extras/*_TIMESHEET_*). Day-level values come from
 * `employee_attendance` (status, leave fraction, overtime), holiday names from
 * `holiday_master`, and the project/activity rows from
 * `logged_activity_assignments`, whose effective `daily_entries` combines
 * legacy duration records with Work Period attribution. Pure helpers
 * (`statusKind`, `hoursForStatus`, `buildSummary`, …) are exported for unit tests.
 */

import { query } from '@/utils/database';
import { isWeeklyOff } from '@/utils/weekly-off';
import { parseDailyEntries, parseDailyEntryRecords } from '@/lib/logged-hours';
import {
	hasApplicationLeave,
	leaveDaysForStatus,
	statusKind,
} from '@/lib/leave-classification';
import { istDate } from '@/lib/work-periods';

export {
	LEAVE_STATUSES,
	hasApplicationLeave,
	leaveDaysForStatus,
	statusKind,
} from '@/lib/leave-classification';
export type { StatusKind } from '@/lib/leave-classification';

// ─── Public types ───────────────────────────────────────────────────

export type DayType = 'working' | 'weekly_off' | 'holiday';

export interface TsEmployee {
	id: number;
	employee_id: string;
	name: string;
	department: string | null;
	position: string | null;
	designation: string | null;
}

export interface TsDay {
	/** YYYY-MM-DD */
	date: string;
	/** 1–31 */
	day: number;
	/** Sun / Mon / … */
	weekday: string;
	status: string | null;
	/**
	 * Application-authored leave charged on this day: 0.5 for a true half
	 * day, 1 for a full leave, 0 when no application leave applies. A null
	 * legacy row falls back to its status (HD = 0.5, leave code = 1).
	 */
	leave_days: number;
	overtime_hours: number;
	is_weekly_off: boolean;
	is_holiday: boolean;
	/** Holiday name when the date is in holiday_master */
	holiday_name: string | null;
	/** Standard (regular) hours worked that day */
	hours: number;
	day_type: DayType;
}

export interface TsProject {
	project_id: number | null;
	project_code: string;
	project_name: string;
	activity_name: string;
	discipline_name: string | null;
	status: string | null;
	estimated_hours: number;
	/** All-time Logged Hours derived from the effective daily_entries projection. */
	actual_hours: number;
	qty_assigned: number;
	/** Quantity credited once on Date Completed within the displayed month. */
	qty_completed: number;
	start_date: string | null;
	due_date: string | null;
	/** Hours logged per YYYY-MM-DD (from the assignment's daily_entries, month-filtered) */
	days: Record<string, number>;
	/** Sum of `days` (rounded to 2dp) */
	total_hours: number;
}

/** Monthly normal-hours breakdown — the row/column the matrix totals use. */
export interface TsMonthlyHours {
	/** Normal hours per YYYY-MM-DD, capped at standard_working_hours when
	 *  they come from logged project time (excess is overtime) */
	daily: Record<string, number>;
	/** Sum of `daily` */
	normal: number;
	/**
	 * Overtime hours per YYYY-MM-DD. From logged project hours when the
	 * employee logged time (excess over standard_working_hours per day),
	 * else the attendance `overtime_hours` column.
	 */
	overtime_daily: Record<string, number>;
	/** Sum of `overtime_daily` */
	overtime: number;
	/** normal + overtime */
	total: number;
	/** Whether the normal hours come from logged project time */
	source: 'project' | 'attendance';
}

export interface TsSummary {
	present_days: number;
	half_days: number;
	weekly_offs: number;
	holidays: number;
	absent_days: number;
	/** Leave days charged; a paid half day contributes 0.5. */
	leave_days: number;
	standard_hours: number;
	overtime_hours: number;
	total_hours: number;
}

export interface TsSettings {
	standard_working_hours: number;
	half_day_hours: number;
}

export interface TimesheetData {
	/** Uncapped live Project hours. Null means the assignment read failed. */
	logged_hours: number | null;
	employee: TsEmployee | null;
	/** YYYY-MM */
	month: string;
	/** 2026 */
	year: number;
	/** e.g. "March 2026" */
	month_label: string;
	days: TsDay[];
	holidays: { name: string; date: string }[];
	projects: TsProject[];
	summary: TsSummary;
	hours: TsMonthlyHours;
	settings: TsSettings;
}

export interface TimesheetMeta {
	employees: TsEmployee[];
	/** YYYY-MM months with attendance or effective Logged Hours, newest first */
	months: string[];
	/** Newest available month, or the current month when none exists */
	latest_month: string | null;
}

// ─── Constants ──────────────────────────────────────────────────────

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const MONTH_NAMES = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
];

const DEFAULT_SETTINGS: TsSettings = {
	standard_working_hours: 8,
	half_day_hours: 4,
};

// mysql2 rows are plain objects keyed by column name; read them through
// narrow accessors so we never reach for `any`.
type DbRow = Record<string, unknown>;

function s(row: DbRow, key: string, fallback = ''): string {
	const v = row[key];
	if (v == null) return fallback;
	if (typeof v === 'string') return v;
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	return fallback;
}

function n(row: DbRow, key: string, fallback = 0): number {
	const v = row[key];
	if (v == null || v === '') return fallback;
	const num = typeof v === 'number' ? v : parseFloat(String(v));
	return Number.isFinite(num) ? num : fallback;
}

/** A nullable numeric cell: absent/blank stays null instead of becoming 0. */
function optionalN(row: DbRow | undefined, key: string): number | null {
	if (!row) return null;
	const v = row[key];
	if (v == null || v === '') return null;
	const num = typeof v === 'number' ? v : parseFloat(String(v));
	return Number.isFinite(num) ? num : null;
}

/**
 * First and last calendar day of a `YYYY-MM` month. The end is the real last
 * day (28/29/30/31), never a guessed `-31`, so date-range queries stay valid.
 */
export function monthBounds(
	month: string
): { start: string; end: string } | null {
	if (!/^\d{4}-\d{2}$/.test(month)) return null;
	const [year, monthNumber] = month.split('-').map(Number);
	if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12) {
		return null;
	}
	const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return {
		start: `${month}-01`,
		end: `${month}-${String(last).padStart(2, '0')}`,
	};
}

// ─── Pure helpers (unit-tested) ─────────────────────────────────────

/** Standard (regular) hours credited for an attendance status. */
export function hoursForStatus(
	status: string | null | undefined,
	settings: TsSettings = DEFAULT_SETTINGS
): number {
	const kind = statusKind(status);
	if (kind === 'present') return settings.standard_working_hours;
	if (kind === 'half_day') return settings.half_day_hours;
	return 0;
}

export function weekdayFor(date: string): string {
	const [y, m, d] = date.split('-').map(Number);
	if (!y || !m || !d) return '';
	// Date.UTC keeps the weekday stable regardless of server timezone.
	return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** Resolve the day type: holiday_master wins, then weekly off, else working. */
export function dayTypeFor(
	date: string,
	holidays: Set<string>,
	isWeeklyOff: boolean
): DayType {
	if (holidays.has(date)) return 'holiday';
	if (isWeeklyOff) return 'weekly_off';
	return 'working';
}

/**
 * Company weekly-off policy (Sundays + 2nd/4th Saturdays).
 * Thin alias over the shared predicate — new code imports `isWeeklyOff`
 * from `@/utils/weekly-off` directly.
 */
export function isScheduledWeeklyOff(date: string): boolean {
	return isWeeklyOff(date);
}

/**
 * Build the day matrix for a month from raw attendance rows.
 * `month` is 'YYYY-MM'; rows are { date: 'YYYY-MM-DD', status, overtime_hours,
 * is_weekly_off, is_holiday, leave_days }.
 * Dates with no attendance record are still included (status null) so the
 * grid always shows every day of the month, like the Excel template.
 */
export function buildDays(
	month: string,
	attendanceRows: DbRow[],
	holidays: { name: string; date: string }[],
	settings: TsSettings = DEFAULT_SETTINGS
): TsDay[] {
	const [yearStr, monthStr] = month.split('-');
	const year = Number(yearStr);
	const monthNum = Number(monthStr);
	if (!year || !monthNum || monthNum < 1 || monthNum > 12) return [];

	const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
	const holidaySet = new Set(holidays.map((h) => h.date));
	const holidayNameByDate = new Map(holidays.map((h) => [h.date, h.name]));
	const rowByDate = new Map<string, DbRow>();
	for (const row of attendanceRows) {
		const d = s(row, 'date');
		if (d) rowByDate.set(d, row);
	}

	const days: TsDay[] = [];
	for (let day = 1; day <= daysInMonth; day++) {
		const date = `${month}-${String(day).padStart(2, '0')}`;
		const row = rowByDate.get(date);
		const rawStatus = row ? row['status'] : undefined;
		const status =
			typeof rawStatus === 'string' && rawStatus !== '' ? rawStatus : null;
		const rawLeaveDays = optionalN(row, 'leave_days');
		const leaveDays = leaveDaysForStatus(status, rawLeaveDays);
		const applicationLeave = hasApplicationLeave(status, rawLeaveDays);
		const weekday = weekdayFor(date);
		// Weekly off comes from the attendance flag when a record exists;
		// without a record, apply the company rule (Sundays + 2nd/4th
		// Saturdays only — the other Saturdays are working days).
		const recordedWeeklyOff = row
			? n(row, 'is_weekly_off') === 1
			: isWeeklyOff(date);
		// An application leave on a scheduled off day is a Sandwich extra:
		// the approval's cleared flag must not turn the off day into a
		// working day. Explicit flags on non-leave rows still win.
		const weeklyOff =
			applicationLeave && isWeeklyOff(date) ? true : recordedWeeklyOff;
		const holidayName = holidayNameByDate.get(date) ?? null;
		// Holiday flag persists on H saves; historical rows without the flag
		// resolve via the status string (no backfill). Holiday-master
		// membership still counts so unrecorded holidays keep their identity.
		const rawHoliday = row?.['is_holiday'];
		const flagHoliday =
			rawHoliday === 1 || rawHoliday === true || rawHoliday === '1';
		const isHoliday = flagHoliday || status === 'H' || holidayName != null;
		days.push({
			date,
			day,
			weekday,
			status,
			leave_days: leaveDays,
			overtime_hours: row ? n(row, 'overtime_hours') : 0,
			is_weekly_off: weeklyOff,
			is_holiday: isHoliday,
			holiday_name: holidayName,
			hours: hoursForStatus(status, settings),
			day_type: dayTypeFor(date, holidaySet, weeklyOff),
		});
	}
	return days;
}

/** Aggregate the day matrix into the summary strip (mirrors the Excel totals). */
export function buildSummary(days: TsDay[]): TsSummary {
	let presentDays = 0;
	let halfDays = 0;
	let weeklyOffs = 0;
	let holidays = 0;
	let absentDays = 0;
	let leaveDays = 0;
	let standardHours = 0;
	let overtimeHours = 0;

	for (const day of days) {
		const kind = statusKind(day.status);
		if (kind === 'present') presentDays++;
		else if (kind === 'half_day') halfDays++;
		else if (kind === 'weekly_off') weeklyOffs++;
		else if (kind === 'holiday') holidays++;
		else if (kind === 'absent') absentDays++;
		else if (kind === 'leave') leaveDays += day.leave_days || 1;
		standardHours += day.hours;
		overtimeHours += day.overtime_hours;
	}

	return {
		present_days: presentDays,
		half_days: halfDays,
		weekly_offs: weeklyOffs,
		holidays,
		absent_days: absentDays,
		leave_days: leaveDays,
		standard_hours: round2(standardHours),
		overtime_hours: round2(overtimeHours),
		total_hours: round2(standardHours + overtimeHours),
	};
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

function quantityForMonth(raw: unknown, month: string): number {
	let total = 0;
	for (const { date, entry } of parseDailyEntryRecords(raw)) {
		if (
			!date.startsWith(month) ||
			entry.qty_done == null ||
			entry.qty_done === ''
		) {
			continue;
		}
		const quantity = Number(entry.qty_done);
		if (Number.isFinite(quantity)) total += quantity;
	}
	return round2(total);
}

export function monthLabel(month: string): string {
	const [y, m] = month.split('-').map(Number);
	if (!y || !m || m < 1 || m > 12) return month;
	return `${MONTH_NAMES[m - 1]} ${y}`;
}

// ─── Project hours (logged_activity_assignments.daily_entries) ───────

/**
 * Build the per-day project-hour rows for a month from effective assignment
 * rows. Each raw row must carry the assignment columns plus the view's
 * `daily_entries` (legacy entries merged with Work Period daily attribution)
 * and the project lookup columns (project_code / project_name). Entries outside
 * the month are dropped; duplicate dates within one assignment are summed.
 * `actual_hours` is re-derived across all dates because the view intentionally
 * preserves the base table's potentially stale aggregate.
 */
export function buildProjectRows(rawRows: DbRow[], month: string): TsProject[] {
	const rows: TsProject[] = [];
	for (const r of rawRows) {
		const entries = parseDailyEntries(r.daily_entries);
		const days: Record<string, number> = {};
		let totalHours = 0;
		// Keep elapsed time precise until the grid formats it as a clock.
		for (const { date, hours } of entries) {
			if (!date.startsWith(month)) continue;
			days[date] = (days[date] ?? 0) + hours;
			totalHours += hours;
		}
		rows.push({
			project_id: n(r, 'project_id') || null,
			project_code: s(r, 'project_code'),
			project_name: s(r, 'project_name'),
			activity_name: s(r, 'activity_name') || 'Unnamed',
			discipline_name: s(r, 'discipline_name', '') || null,
			status: s(r, 'status', '') || null,
			estimated_hours: n(r, 'estimated_hours'),
			actual_hours: round2(
				entries.reduce((total, entry) => total + entry.hours, 0)
			),
			qty_assigned: n(r, 'qty_assigned'),
			qty_completed: quantityForMonth(r.daily_entries, month),
			start_date: s(r, 'start_date', '') || null,
			due_date: s(r, 'due_date', '') || null,
			days,
			total_hours: totalHours,
		});
	}
	return rows;
}

/**
 * Resolve the monthly normal hours.
 *
 * When the employee logged project time in the month, the man-hours grid
 * shows those hours capped at the standard working day per day, and any
 * daily excess over the cap goes to overtime.
 * Otherwise fall back to attendance-derived hours (status → 8h/4h) with
 * the attendance `overtime_hours` column.
 */
export function computeMonthlyHours(
	projects: TsProject[],
	days: TsDay[],
	settings: TsSettings = DEFAULT_SETTINGS
): TsMonthlyHours {
	const withProjectHours = projects.filter((p) => p.total_hours > 0);
	const daily: Record<string, number> = {};
	const overtimeDaily: Record<string, number> = {};

	if (withProjectHours.length > 0) {
		for (const p of withProjectHours) {
			for (const [date, hours] of Object.entries(p.days)) {
				daily[date] = (daily[date] ?? 0) + hours;
			}
		}
		// Rules: the man-hours grid shows at most the standard working day
		// per day; anything logged above the cap goes to overtime.
		const std =
			settings.standard_working_hours > 0
				? settings.standard_working_hours
				: DEFAULT_SETTINGS.standard_working_hours;
		for (const [date, hours] of Object.entries(daily)) {
			overtimeDaily[date] = Math.max(0, hours - std);
			daily[date] = Math.min(hours, std);
		}
	} else {
		for (const day of days) {
			if (day.hours > 0) daily[day.date] = day.hours;
			if (day.overtime_hours > 0) overtimeDaily[day.date] = day.overtime_hours;
		}
	}

	const normal = Object.values(daily).reduce((a, b) => a + b, 0);
	const overtime = Object.values(overtimeDaily).reduce((a, b) => a + b, 0);
	return {
		daily,
		normal,
		overtime_daily: overtimeDaily,
		overtime,
		total: normal + overtime,
		source: withProjectHours.length > 0 ? 'project' : 'attendance',
	};
}

// ─── Server data fetch ──────────────────────────────────────────────

/** Employees + available months for the filter bar. */
export async function fetchTimesheetMeta(): Promise<TimesheetMeta> {
	const [employeeRows] = (await query(
		`SELECT id, employee_id,
		        CONCAT_WS(' ', first_name, last_name) AS name,
		        department, position, designation
		 FROM employees
		 WHERE isDelete = 0 AND status = 'active'
		 ORDER BY first_name, last_name`
	)) as [DbRow[], unknown];

	const employees: TsEmployee[] = employeeRows.map((r) => ({
		id: n(r, 'id'),
		employee_id: s(r, 'employee_id'),
		name: s(r, 'name') || `Employee ${s(r, 'id')}`,
		department: s(r, 'department', '') || null,
		position: s(r, 'position', '') || null,
		designation: s(r, 'designation', '') || null,
	}));

	let months: string[] = [];
	try {
		const [monthRows] = (await query(
			`SELECT DATE_FORMAT(attendance_date, '%Y-%m') AS month
			 FROM employee_attendance
			 GROUP BY month
			 ORDER BY month DESC`
		)) as [DbRow[], unknown];
		months = monthRows.map((r) => s(r, 'month')).filter(Boolean);
	} catch {
		/* employee_attendance may be empty — treat as no months */
	}

	// Union in months from the view's effective daily_entries, including Work
	// Period attribution, so a timesheet is reachable even when no attendance
	// was entered for that month.
	try {
		const [asgRows] = (await query(
			`SELECT daily_entries FROM logged_activity_assignments
			 WHERE daily_entries IS NOT NULL AND daily_entries NOT IN ('', '[]')`
		)) as [DbRow[], unknown];
		const monthSet = new Set(months);
		for (const row of asgRows) {
			for (const { date } of parseDailyEntryRecords(row.daily_entries)) {
				if (date.length >= 7) monthSet.add(date.slice(0, 7));
			}
		}
		// YYYY-MM sorts lexically, so reverse() = newest first.
		months = Array.from(monthSet).sort().reverse();
	} catch {
		/* logged_activity_assignments may not exist */
	}

	// Always offer the current month so the grid can be viewed even when
	// no attendance has been entered yet.
	const currentMonth = istDate(Date.now()).slice(0, 7);
	if (!months.includes(currentMonth)) months.push(currentMonth);

	return { employees, months, latest_month: months[0] ?? currentMonth };
}

/** Full timesheet payload for one employee + month. */
export async function fetchTimesheetData(
	employeeId: number,
	month: string
): Promise<TimesheetData> {
	const [employeeRows] = (await query(
		`SELECT id, employee_id,
		        CONCAT_WS(' ', first_name, last_name) AS name,
		        department, position, designation
		 FROM employees
		 WHERE id = ? AND isDelete = 0`,
		[employeeId]
	)) as [DbRow[], unknown];

	const employee: TsEmployee | null =
		employeeRows.length > 0
			? {
					id: n(employeeRows[0], 'id'),
					employee_id: s(employeeRows[0], 'employee_id'),
					name: s(employeeRows[0], 'name') || `Employee ${employeeId}`,
					department: s(employeeRows[0], 'department', '') || null,
					position: s(employeeRows[0], 'position', '') || null,
					designation: s(employeeRows[0], 'designation', '') || null,
				}
			: null;
	// Assignment ownership is determined only by its recorded Employee id
	// or the canonical Employee link on its user account.
	const [attendanceRows] = (await query(
		`SELECT DATE_FORMAT(attendance_date, '%Y-%m-%d') AS date,
		        status, leave_days, overtime_hours, is_weekly_off, is_holiday
		 FROM employee_attendance
		 WHERE employee_id = ? AND DATE_FORMAT(attendance_date, '%Y-%m') = ?
		 ORDER BY attendance_date`,
		[employeeId, month]
	)) as [DbRow[], unknown];

	const bounds = monthBounds(month);
	let holidays: { name: string; date: string }[] = [];
	if (bounds) {
		const [holidayRows] = (await query(
			`SELECT name, DATE_FORMAT(date, '%Y-%m-%d') AS date
			 FROM holiday_master
			 WHERE is_active = 1 AND COALESCE(is_optional, 0) = 0
			    AND date BETWEEN ? AND ?
			 ORDER BY date`,
			[bounds.start, bounds.end]
		)) as [DbRow[], unknown];
		holidays = holidayRows.map((r) => ({
			name: s(r, 'name'),
			date: s(r, 'date'),
		}));
	}

	// attendance_settings is optional; fall back to the standard defaults.
	let settings: TsSettings = { ...DEFAULT_SETTINGS };
	try {
		const [settingsRows] = (await query(
			'SELECT standard_working_hours, half_day_hours FROM attendance_settings LIMIT 1'
		)) as [DbRow[], unknown];
		if (settingsRows.length > 0) {
			const std = n(settingsRows[0], 'standard_working_hours');
			const half = n(settingsRows[0], 'half_day_hours');
			settings = {
				standard_working_hours:
					std > 0 ? std : DEFAULT_SETTINGS.standard_working_hours,
				half_day_hours: half > 0 ? half : DEFAULT_SETTINGS.half_day_hours,
			};
		}
	} catch {
		/* table may not exist */
	}

	const days = buildDays(month, attendanceRows, holidays, settings);
	const summary = buildSummary(days);

	// Project/activity rows use a recorded assignment Employee id when
	// present; only rows without one fall back to the linked account.
	let projects: TsProject[] = [];
	let loggedHours: number | null = null;
	try {
		const [projectRows] = (await query(
			`SELECT uaa.project_id, uaa.activity_name, uaa.discipline_name, uaa.status,
			        uaa.estimated_hours,
			        uaa.qty_assigned, uaa.daily_entries,
			        DATE_FORMAT(uaa.start_date, '%Y-%m-%d') AS start_date,
			        DATE_FORMAT(uaa.due_date, '%Y-%m-%d') AS due_date,
			        p.project_code,
			        COALESCE(NULLIF(p.project_title, ''), NULLIF(p.name, ''), '') AS project_name
			 FROM logged_activity_assignments uaa
			 LEFT JOIN projects p ON p.project_id = uaa.project_id
			 LEFT JOIN users u ON u.id = uaa.user_id
			 WHERE uaa.status <> 'Cancelled'
			   AND (
			     uaa.employee_id = ?
			     OR (uaa.employee_id IS NULL AND u.employee_id = ?)
			   )
			 ORDER BY uaa.updated_at DESC`,
			[employeeId, employeeId]
		)) as [DbRow[], unknown];
		projects = buildProjectRows(projectRows, month);
		loggedHours = projects.reduce(
			(total, project) => total + project.total_hours,
			0
		);
	} catch {
		/* table may not exist */
	}

	const hours = computeMonthlyHours(projects, days, settings);

	const y = Number(month.split('-')[0]);
	return {
		logged_hours: loggedHours,
		employee,
		month,
		year: y || 0,
		month_label: monthLabel(month),
		days,
		holidays,
		projects,
		summary,
		hours,
		settings,
	};
}
