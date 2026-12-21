/**
 * Server-side data fetch + pure transforms for the Timesheet report.
 *
 * Shared by:
 *   - GET /api/reports/timesheet-report          (JSON, route.ts)
 *   - GET /api/reports/timesheet-report/download (Excel, download/route.ts)
 *
 * The report renders a monthly timesheet matrix for one Employee or one
 * External Team Member, in the same shape as the Excel monthly-timesheet
 * template used by the company
 * (see docs/extras/*_TIMESHEET_*). Day-level values come from
 * `employee_attendance` (status, leave fraction, overtime), holiday names from
 * `holiday_master`, and the project/activity rows from
 * `logged_activity_assignments`, whose effective `daily_entries` combines
 * legacy duration records with Work Period attribution. Pure helpers
 * (`statusKind`, `hoursForStatus`, `buildSummary`, …) are exported for unit tests.
 */

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { query, withDb } from '@/utils/database';
import { isWeeklyOff } from '@/utils/weekly-off';
import { parseDailyEntries, parseDailyEntryRecords } from '@/lib/logged-hours';
import {
	isExternalTeamMemberRecord,
	parseProjectTeam,
} from '@/utils/project-access';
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

/** A vendor-linked User Account included in a Project Team. */
export interface TsExternal {
	user_id: number;
	name: string;
	vendor_id: number;
	vendor_name: string;
}

export type TimesheetSubjectKind = 'employee' | 'external';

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
	/** External Timesheet only: days with Logged Hours. */
	worked_days?: number;
}

export interface TsSettings {
	standard_working_hours: number;
	half_day_hours: number;
}

export interface TimesheetData {
	/** Explicit subject kind; external selectors never overload an Employee id. */
	subject_kind?: TimesheetSubjectKind;
	/** Present for an External Team Member; null for an Employee. */
	external?: TsExternal | null;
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
	/** Active vendor-linked User Accounts eligible for an External Timesheet. */
	externals: TsExternal[];
	/** YYYY-MM months with attendance or effective Logged Hours, newest first */
	months: string[];
	/** Newest available month, or the current month when none exists */
	latest_month: string | null;
}

/** Normalize Drizzle/mysql2's row-or-header result tuple for this module. */
function rowsOf(result: unknown): DbRow[] {
	if (!Array.isArray(result)) return [];
	const rows = Array.isArray(result[0]) ? result[0] : result;
	return rows.filter(
		(row): row is DbRow =>
			row !== null && typeof row === 'object' && !Array.isArray(row)
	);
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
export function computeProjectMonthlyHours(
	projects: TsProject[],
	settings: TsSettings = DEFAULT_SETTINGS
): TsMonthlyHours {
	const withProjectHours = projects.filter((p) => p.total_hours > 0);
	const daily: Record<string, number> = {};
	const overtimeDaily: Record<string, number> = {};

	for (const p of withProjectHours) {
		for (const [date, hours] of Object.entries(p.days)) {
			daily[date] = (daily[date] ?? 0) + hours;
		}
	}
	// Rules: the man-hours grid shows at most the standard working day per
	// day; anything logged above the cap goes to overtime.
	const std =
		settings.standard_working_hours > 0
			? settings.standard_working_hours
			: DEFAULT_SETTINGS.standard_working_hours;
	for (const [date, hours] of Object.entries(daily)) {
		overtimeDaily[date] = Math.max(0, hours - std);
		daily[date] = Math.min(hours, std);
	}

	const normal = Object.values(daily).reduce((a, b) => a + b, 0);
	const overtime = Object.values(overtimeDaily).reduce((a, b) => a + b, 0);
	return {
		daily,
		normal,
		overtime_daily: overtimeDaily,
		overtime,
		total: normal + overtime,
		source: 'project',
	};
}

export function computeMonthlyHours(
	projects: TsProject[],
	days: TsDay[],
	settings: TsSettings = DEFAULT_SETTINGS
): TsMonthlyHours {
	if (projects.some((p) => p.total_hours > 0)) {
		return computeProjectMonthlyHours(projects, settings);
	}

	const daily: Record<string, number> = {};
	const overtimeDaily: Record<string, number> = {};
	for (const day of days) {
		if (day.hours > 0) daily[day.date] = day.hours;
		if (day.overtime_hours > 0) overtimeDaily[day.date] = day.overtime_hours;
	}

	const normal = Object.values(daily).reduce((a, b) => a + b, 0);
	const overtime = Object.values(overtimeDaily).reduce((a, b) => a + b, 0);
	return {
		daily,
		normal,
		overtime_daily: overtimeDaily,
		overtime,
		total: normal + overtime,
		source: 'attendance',
	};
}

/**
 * External Timesheet summary: project hours only, no attendance counts.
 * Worked days are the distinct dates with Logged Hours.
 */
export function buildExternalSummary(hours: TsMonthlyHours): TsSummary {
	const workedDates = new Set<string>();
	for (const [date, value] of Object.entries(hours.daily)) {
		if (value > 0) workedDates.add(date);
	}
	for (const [date, value] of Object.entries(hours.overtime_daily)) {
		if (value > 0) workedDates.add(date);
	}
	return {
		present_days: 0,
		half_days: 0,
		weekly_offs: 0,
		holidays: 0,
		absent_days: 0,
		leave_days: 0,
		standard_hours: round2(hours.normal),
		overtime_hours: round2(hours.overtime),
		total_hours: round2(hours.total),
		worked_days: workedDates.size,
	};
}

// ─── Server data fetch ──────────────────────────────────────────────

async function loadHolidays(
	month: string
): Promise<{ name: string; date: string }[]> {
	const bounds = monthBounds(month);
	if (!bounds) return [];
	const [holidayRows] = (await query(
		`SELECT name, DATE_FORMAT(date, '%Y-%m-%d') AS date
		 FROM holiday_master
		 WHERE is_active = 1 AND COALESCE(is_optional, 0) = 0
		    AND date BETWEEN ? AND ?
		 ORDER BY date`,
		[bounds.start, bounds.end]
	)) as [DbRow[], unknown];
	return holidayRows.map((r) => ({
		name: s(r, 'name'),
		date: s(r, 'date'),
	}));
}

async function loadAttendanceSettings(): Promise<TsSettings> {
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
	return settings;
}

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

	let externals: TsExternal[] = [];
	try {
		externals = await withDb(async (connection) => {
			const ddb = drizzle({ client: connection as unknown as PoolConnection });
			const externalRows = rowsOf(
				await ddb.execute(sql`
					SELECT u.id AS user_id,
					       COALESCE(NULLIF(TRIM(u.full_name), ''), NULLIF(TRIM(u.username), ''), CONCAT('User ', u.id)) AS name,
					       u.vendor_id AS vendor_id,
					       COALESCE(v.vendor_name, '') AS vendor_name
					FROM users u
					JOIN vendors v ON v.id = u.vendor_id AND v.isDelete = 0
					WHERE u.isDelete = 0
					  AND u.vendor_id IS NOT NULL
					  AND u.employee_id IS NULL
					  AND (u.status = 'active' OR u.status IS NULL)
					  AND (u.is_active = 1 OR u.is_active IS NULL)
					ORDER BY name, u.id
				`)
			);

			const candidates: TsExternal[] = externalRows.map((r) => ({
				user_id: n(r, 'user_id'),
				name: s(r, 'name') || `User ${s(r, 'user_id')}`,
				vendor_id: n(r, 'vendor_id'),
				vendor_name: s(r, 'vendor_name'),
			}));
			const candidateIds = new Set(
				candidates.map((candidate) => String(candidate.user_id))
			);
			const eligible = new Set<string>();

			if (candidateIds.size > 0) {
				// Current team membership: external team records only. Legacy
				// vendor-linked records are recognized by their vendor reference.
				try {
					const projectRows = rowsOf(
						await ddb.execute(sql`
							SELECT project_id, project_team, team_members
							FROM projects
							WHERE isDelete = 0
							  AND (
							    (project_team IS NOT NULL AND project_team <> '')
							    OR (team_members IS NOT NULL AND team_members <> '')
							  )
						`)
					);
					for (const row of projectRows) {
						const parsed = parseProjectTeam(row.project_team);
						const team =
							parsed.length > 0 ? parsed : parseProjectTeam(row.team_members);
						for (const member of team) {
							if (!isExternalTeamMemberRecord(member)) continue;
							const ids = [member.user_id, member.id, member.employee_id]
								.filter((value) => value !== null && value !== undefined)
								.map((value) => String(value).trim());
							for (const id of ids) {
								if (candidateIds.has(id)) eligible.add(id);
							}
						}
					}
				} catch {
					/* project table may not expose team columns */
				}

				// Effective Logged Hours: any positive entry in the merged
				// projection, including Work Period attribution.
				try {
					const ids = Array.from(candidateIds)
						.map(Number)
						.filter((id) => Number.isSafeInteger(id) && id > 0);
					if (ids.length > 0) {
						const assignmentRows = rowsOf(
							await ddb.execute(sql`
								SELECT user_id, daily_entries
								FROM logged_activity_assignments
								WHERE employee_id IS NULL
								  AND user_id IN (${sql.join(
										ids.map((id) => sql`${id}`),
										sql`, `
									)})
							`)
						);
						for (const row of assignmentRows) {
							const userId = String(n(row, 'user_id'));
							if (!candidateIds.has(userId)) continue;
							if (parseDailyEntries(row.daily_entries).length > 0) {
								eligible.add(userId);
							}
						}
					}
				} catch {
					/* view may not exist */
				}
			}

			return candidates.filter((candidate) =>
				eligible.has(String(candidate.user_id))
			);
		});
	} catch {
		/* users/vendors tables may not be readable */
	}

	return {
		employees,
		externals,
		months,
		latest_month: months[0] ?? currentMonth,
	};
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

	const holidays = await loadHolidays(month);
	const settings = await loadAttendanceSettings();

	const days = buildDays(month, attendanceRows, holidays, settings);
	const summary = buildSummary(days);

	// Project/activity rows use a recorded assignment Employee id when
	// present; only rows without one fall back to the linked account.
	let projects: TsProject[] = [];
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
	} catch {
		/* table may not exist */
	}

	const hours = computeMonthlyHours(projects, days, settings);

	const y = Number(month.split('-')[0]);
	return {
		subject_kind: 'employee',
		external: null,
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

/**
 * Full timesheet payload for one External Team Member + month.
 *
 * Reads project Logged Hours only: no attendance rows, no attendance fallback,
 * and no absent/leave/weekly-off counts. The identity lookup deliberately does
 * not filter account status or deletion so disabling or deleting a vendor-
 * linked User Account preserves historical Timesheets; the picker is where
 * active-only eligibility lives. Returns null when the id is not a
 * vendor-linked User Account.
 */
export async function fetchExternalTimesheetData(
	externalUserId: number,
	month: string
): Promise<TimesheetData | null> {
	const userRows = await withDb(async (connection) => {
		const ddb = drizzle({ client: connection as unknown as PoolConnection });
		return rowsOf(
			await ddb.execute(sql`
				SELECT u.id AS user_id,
				       COALESCE(NULLIF(TRIM(u.full_name), ''), NULLIF(TRIM(u.username), ''), CONCAT('User ', u.id)) AS name,
				       u.vendor_id AS vendor_id,
				       COALESCE(v.vendor_name, '') AS vendor_name
				FROM users u
				LEFT JOIN vendors v ON v.id = u.vendor_id
				WHERE u.id = ${externalUserId}
				  AND u.vendor_id IS NOT NULL
				  AND u.employee_id IS NULL
				LIMIT 1
			`)
		);
	});

	if (userRows.length === 0) return null;
	const external: TsExternal = {
		user_id: n(userRows[0], 'user_id'),
		name: s(userRows[0], 'name') || `User ${externalUserId}`,
		vendor_id: n(userRows[0], 'vendor_id'),
		vendor_name: s(userRows[0], 'vendor_name'),
	};

	const holidays = await loadHolidays(month);
	const settings = await loadAttendanceSettings();
	const days = buildDays(month, [], holidays, settings);

	let projects: TsProject[] = [];
	try {
		const projectRows = await withDb(async (connection) => {
			const ddb = drizzle({ client: connection as unknown as PoolConnection });
			return rowsOf(
				await ddb.execute(sql`
					SELECT uaa.project_id, uaa.activity_name, uaa.discipline_name, uaa.status,
					       uaa.estimated_hours,
					       uaa.qty_assigned, uaa.daily_entries,
					       DATE_FORMAT(uaa.start_date, '%Y-%m-%d') AS start_date,
					       DATE_FORMAT(uaa.due_date, '%Y-%m-%d') AS due_date,
					       p.project_code,
					       COALESCE(NULLIF(p.project_title, ''), NULLIF(p.name, ''), '') AS project_name
					FROM logged_activity_assignments uaa
					LEFT JOIN projects p ON p.project_id = uaa.project_id
					JOIN users u ON u.id = uaa.user_id
					WHERE uaa.status <> 'Cancelled'
					  AND uaa.user_id = ${externalUserId}
					  AND uaa.employee_id IS NULL
					  AND u.vendor_id IS NOT NULL
					  AND u.employee_id IS NULL
					ORDER BY uaa.updated_at DESC
				`)
			);
		});
		projects = buildProjectRows(projectRows, month);
	} catch {
		/* view may not exist */
	}

	const hours = computeProjectMonthlyHours(projects, settings);
	for (const day of days) {
		day.hours = hours.daily[day.date] ?? 0;
		day.overtime_hours = hours.overtime_daily[day.date] ?? 0;
	}
	const summary = buildExternalSummary(hours);
	const y = Number(month.split('-')[0]);
	return {
		subject_kind: 'external',
		external,
		employee: null,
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
