/**
 * Frappe-shaped payment calendar on Accent data (ADR-0040).
 *
 * For one payroll month this derives, per Employee:
 * - `totalWorkingDays` — the month's working days under Accent HR policy:
 *   every Sunday and the 2nd/4th Saturdays are Weekly Offs (the shared
 *   `isWeeklyOff` predicate, ADR-0004), and active non-optional
 *   `holiday_master` holidays are non-working. 1st/3rd/5th Saturdays work.
 * - `paymentDays` — working days inside the employment window clipped to
 *   the month (joining and relieving dates inclusive), minus confirmed
 *   unpaid leave. `partialEmployment` says the window is shorter than the
 *   month; `endDate` is the clipped window end (the relief date when the
 *   Employee leaves mid-month, otherwise the month end).
 *
 * Confirmed unpaid leave is read from `employee_attendance`, the canonical
 * per-date record (see docs/map/src/server/leaves/README.md): approved
 * applications materialize there, including quota-overflow UL days and
 * manual/sandwich conversions that have no LWP application of their own.
 * `UL`/`LWP` rows deduct their `leave_days` fraction (NULL is a legacy full
 * day); an `HD` row deducts its authored `leave_days` fraction, or the
 * legacy unpaid half when `leave_days` is NULL. A fraction only deducts on
 * a date that is a working day inside the clipped window, so Sandwich
 * conversions on off-days (a balance charge, already outside the working
 * count) never deduct twice. Missing punches and missing attendance rows
 * deduct nothing: Accent policy has never treated an unmarked day as an
 * absence, and this module does not read punches at all.
 *
 * Fixed divergences from the selectable upstream Payroll Settings
 * (hrms `payroll_settings.json` / `salary_slip.py`), with the exact reason:
 *
 * 1. `payroll_based_on` is fixed to the upstream "Leave" mode. Accent has
 *    no such setting; paying from attendance-derived absence would turn
 *    unmarked days into deductions, which Accent policy forbids.
 * 2. `consider_unmarked_attendance_as` is fixed to "Present" (also the
 *    upstream fallback when unset). Reason: same as (1) — a day with no
 *    confirmed record is paid, never inferred absent.
 * 3. `include_holidays_in_total_working_days` is fixed off. Reason: Accent
 *    HR policy excludes active non-optional holidays from working days in
 *    every existing reader (payroll working-days math, leave billable-day
 *    plans); there is no Accent setting to include them.
 * 4. `consider_marked_attendance_on_holidays` never applies. Reason: it is
 *    only consulted upstream when (3) is on; an Accent holiday is
 *    non-working whether or not an attendance row marks it (Sandwich
 *    conversions charge leave balance, not payment days — see above).
 * 5. `daily_wages_fraction_for_half_day` is fixed at 0.5 (the upstream
 *    default). Reason: Accent's `leave_days` schema only carries 0.5/1.0
 *    fractions (DECIMAL(3,1) with a CHECK), so no other fraction exists in
 *    the data to honour.
 * 6. Half-day holidays are unsupported. Reason: upstream deducts half a
 *    working day for a holiday flagged half-day; `holiday_master` has no
 *    half-day flag (only `is_optional`), so Accent cannot express one.
 * 7. Unpaid source differs from upstream Leave mode, which reads approved
 *    Leave Applications of LWP/partially-paid types. Reason: Accent
 *    approval writes the outcome into `employee_attendance`, and reading
 *    applications instead would miss quota-overflow UL days (the
 *    application type is paid) and manual/sandwich LWP marks (no
 *    application). Accent `leave_types.is_paid` is binary, so upstream
 *    partially-paid scaling (`is_ppl` fraction) has no equivalent; the
 *    per-type `include_holiday` flag likewise does not exist — Accent
 *    billable plans always exclude Weekly Offs and holidays.
 * 8. Unpaid leave is clipped to the employment window at both ends.
 *    Reason: upstream's Leave-mode loop starts at the slip start, so
 *    pre-joining LWP could erode post-joining payment days; an Employee
 *    cannot be on unpaid leave before joining or after relieving.
 * 9. Explicit `A` (Absent) attendance rows deduct nothing. Reason: the
 *    Frappe Leave mode deducts only leave-without-pay, and an `A` flag
 *    carries no leave provenance or fraction in the Accent schema;
 *    treating it as a full unpaid day would equate a bare flag with
 *    confirmed leave. (This supersedes the legacy ADR-0010 calculator,
 *    which deducted `A` rows; ADR-0040 replaces that pricing path.)
 *
 * The pure calculator (`calculateFrappePaymentCalendar`) takes already
 * loaded holidays and unpaid rows so fixtures need no database. The loader
 * batches both reads (one holiday query, one attendance query for every
 * member) and propagates database errors — a failed read is never treated
 * as "no holidays" or "no unpaid leave".
 */
import { isWeeklyOff } from '@/utils/weekly-off';

/** One roster member this module needs. Extra roster fields are ignored. */
export interface FrappePaymentCalendarMember {
	employee_id: number;
	employment_start: string | null;
	employment_end: string | null;
}

/** The payment calendar for one Employee in one month. */
export interface FrappePaymentCalendar {
	totalWorkingDays: number;
	paymentDays: number;
	partialEmployment: boolean;
	unpaidDays: number;
	endDate: string;
}

/** One confirmed attendance row that may carry an unpaid fraction. */
export interface FrappeUnpaidLeaveDay {
	date: string;
	status: string;
	/** `employee_attendance.leave_days`: NULL legacy, otherwise 0.5/1. */
	leave_days?: unknown;
}

/** Inputs for the pure calculator; holidays are active non-optional dates. */
export interface FrappePaymentCalendarInput {
	month: string;
	employmentStart?: string | Date | null;
	employmentEnd?: string | Date | null;
	holidays?: Iterable<string>;
	unpaidLeaveDays?: Iterable<FrappeUnpaidLeaveDay>;
}

/**
 * The slice of a connection this module uses. Structural so a pooled
 * connection, a transaction connection, or a focused test double all
 * satisfy it (mysql2 `execute` returns `[rows, fields]`).
 */
export interface FrappePaymentCalendarDb {
	execute(
		sql: string,
		params?: Array<string | number | boolean | null>
	): Promise<[unknown, unknown]>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^(\d{4})-(\d{2})(?:-(01))?$/;

function daysInMonth(year: number, month: number): number {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
		month - 1
	];
}

function formatDay(year: number, month: number, day: number): string {
	const y = String(year).padStart(4, '0');
	const m = String(month).padStart(2, '0');
	const d = String(day).padStart(2, '0');
	return `${y}-${m}-${d}`;
}

/**
 * Normalise `YYYY-MM` or `YYYY-MM-01` to half-open-friendly month bounds.
 * Anything else is a caller bug, not a reason to guess.
 */
function monthBounds(month: string): { start: string; end: string } {
	const match = typeof month === 'string' ? MONTH_RE.exec(month.trim()) : null;
	const monthNumber = Number(match?.[2]);
	if (!match || monthNumber < 1 || monthNumber > 12) {
		throw new Error(
			`Invalid payroll month "${month}" — expected YYYY-MM or YYYY-MM-01`
		);
	}
	const year = Number(match[1]);
	return {
		start: `${match[1]}-${match[2]}-01`,
		end: formatDay(year, monthNumber, daysInMonth(year, monthNumber)),
	};
}

/**
 * An employment date as a canonical `YYYY-MM-DD` day, or null when absent.
 * A present but malformed value throws: silently treating corrupt data as
 * an open-ended employment window would pay a full month by accident.
 */
function employmentDay(
	value: string | Date | null | undefined,
	field: string
): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime())) {
			throw new Error(`Invalid ${field} — expected a YYYY-MM-DD date`);
		}
		return formatDay(
			value.getUTCFullYear(),
			value.getUTCMonth() + 1,
			value.getUTCDate()
		);
	}
	const text = String(value).trim();
	if (!text) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(text);
	const monthNumber = Number(match?.[2]);
	const dayNumber = Number(match?.[3]);
	if (
		!match ||
		monthNumber < 1 ||
		monthNumber > 12 ||
		dayNumber < 1 ||
		dayNumber > daysInMonth(Number(match[1]), monthNumber)
	) {
		throw new Error(`Invalid ${field} "${value}" — expected YYYY-MM-DD`);
	}
	return `${match[1]}-${match[2]}-${match[3]}`;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

/** Authored `leave_days` when usable; NULL/blank/invalid stays undefined. */
function leaveFractionValue(value: unknown): number | undefined {
	if (value === null || value === undefined || value === '') return undefined;
	const number = typeof value === 'string' ? Number(value) : Number(value);
	return Number.isFinite(number) && number >= 0 ? number : undefined;
}

/**
 * Unpaid fraction carried by one confirmed attendance row, before the
 * working-day/window clip. UL/LWP use the authored fraction (legacy NULL
 * is a full day); HD uses its authored unpaid fraction, or the legacy
 * unpaid half for a NULL-fraction half day. Every other status (paid
 * leave, Present, explicit Absent) carries no confirmed unpaid leave.
 */
function unpaidFraction(row: FrappeUnpaidLeaveDay): number {
	const status =
		typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
	const fraction = leaveFractionValue(row.leave_days);
	if (status === 'UL' || status === 'LWP') {
		return Math.min(1, fraction ?? 1);
	}
	if (status === 'HD') {
		if (fraction !== undefined) return Math.min(1, fraction);
		return 0.5;
	}
	return 0;
}

/**
 * Pure payment calendar for one Employee. `holidays` are the month's active
 * non-optional holiday dates; `unpaidLeaveDays` are the Employee's confirmed
 * attendance rows for the month (any status — only unpaid ones deduct).
 */
export function calculateFrappePaymentCalendar(
	input: FrappePaymentCalendarInput
): FrappePaymentCalendar {
	const bounds = monthBounds(input.month);
	const employmentStart = employmentDay(
		input.employmentStart,
		'employment_start'
	);
	const employmentEnd = employmentDay(input.employmentEnd, 'employment_end');

	const holidays = new Set<string>();
	for (const holiday of input.holidays ?? []) {
		if (typeof holiday === 'string' && DATE_RE.test(holiday.trim())) {
			holidays.add(holiday.trim());
		}
	}

	const [yearText, monthText] = bounds.start.split('-');
	const year = Number(yearText);
	const month = Number(monthText);
	const totalWorking: string[] = [];
	for (let day = 1; day <= daysInMonth(year, month); day++) {
		const date = formatDay(year, month, day);
		if (!isWeeklyOff(date) && !holidays.has(date)) {
			totalWorking.push(date);
		}
	}

	const windowStart =
		employmentStart !== null && employmentStart > bounds.start
			? employmentStart
			: bounds.start;
	const windowEnd =
		employmentEnd !== null && employmentEnd < bounds.end
			? employmentEnd
			: bounds.end;
	const eligibleWorkingDays = new Set(
		totalWorking.filter((date) => date >= windowStart && date <= windowEnd)
	);

	let unpaid = 0;
	for (const row of input.unpaidLeaveDays ?? []) {
		const date = typeof row.date === 'string' ? row.date.trim() : '';
		if (!eligibleWorkingDays.has(date)) continue;
		unpaid += unpaidFraction(row);
	}

	return {
		totalWorkingDays: totalWorking.length,
		paymentDays: round1(Math.max(0, eligibleWorkingDays.size - unpaid)),
		partialEmployment:
			(employmentStart !== null && employmentStart > bounds.start) ||
			(employmentEnd !== null && employmentEnd < bounds.end),
		unpaidDays: round1(unpaid),
		endDate: windowEnd,
	};
}

type SqlRow = Record<string, unknown>;

/**
 * mysql2 returns `[rows, fields]` for a SELECT. Any other shape is a
 * contract failure rather than an empty result, so a malformed read can
 * never masquerade as "no holidays" or "no unpaid leave".
 */
function selectRows(value: unknown, label: string): SqlRow[] {
	if (!Array.isArray(value) || !Array.isArray(value[0])) {
		throw new Error(`Unexpected ${label} query result`);
	}
	const rows = value[0] as unknown[];
	for (const row of rows) {
		if (row === null || typeof row !== 'object' || Array.isArray(row)) {
			throw new Error(`Unexpected ${label} row shape`);
		}
	}
	return rows as SqlRow[];
}

function rowEmployeeId(row: SqlRow): number {
	const id = Number(row.employee_id);
	if (!Number.isSafeInteger(id) || id <= 0) {
		throw new Error('Unexpected employee_attendance row shape');
	}
	return id;
}

function rowDate(value: unknown, label: string): string {
	const date = employmentDay(typeof value === 'string' ? value : null, label);
	if (date === null) {
		throw new Error(`Unexpected ${label} row shape`);
	}
	return date;
}

async function loadActiveHolidays(
	db: FrappePaymentCalendarDb,
	bounds: { start: string; end: string }
): Promise<string[]> {
	const holidayRows = selectRows(
		await db.execute(
			`
				SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date
				FROM holiday_master
				WHERE is_active = 1
				  AND COALESCE(is_optional, 0) = 0
				  AND date BETWEEN ? AND ?
			`,
			[bounds.start, bounds.end]
		),
		'holiday_master'
	);
	return holidayRows.map((row) => rowDate(row.date, 'holiday date'));
}

/**
 * Total working days in `month` under the same calendar rules as payment
 * calendars. Used to derive hourly wages from monthly CTC so the divisor is
 * never an operator-entered field.
 */
export async function loadFrappeMonthWorkingDays(
	db: FrappePaymentCalendarDb,
	month: string
): Promise<number> {
	const bounds = monthBounds(month);
	const holidays = await loadActiveHolidays(db, bounds);
	return calculateFrappePaymentCalendar({ month, holidays }).totalWorkingDays;
}

/**
 * Load payment calendars for `members` in `month` (`YYYY-MM` or
 * `YYYY-MM-01`) with two batched reads: the month's active non-optional
 * holidays and every member's confirmed UL/LWP/HD attendance rows.
 * Database errors propagate unchanged.
 */
export async function loadFrappePaymentCalendars(
	db: FrappePaymentCalendarDb,
	month: string,
	members: readonly FrappePaymentCalendarMember[]
): Promise<Map<number, FrappePaymentCalendar>> {
	const bounds = monthBounds(month);

	const uniqueMembers = new Map<number, FrappePaymentCalendarMember>();
	for (const member of members) {
		const id = member?.employee_id;
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error(
				`Invalid employee_id "${String(id)}" — expected a positive integer`
			);
		}
		if (!uniqueMembers.has(id)) uniqueMembers.set(id, member);
	}
	const calendars = new Map<number, FrappePaymentCalendar>();
	if (uniqueMembers.size === 0) return calendars;

	const holidays = await loadActiveHolidays(db, bounds);

	const employeeIds = [...uniqueMembers.keys()];
	const placeholders = employeeIds.map(() => '?').join(', ');
	const attendanceRows = selectRows(
		await db.execute(
			`
				SELECT employee_id,
				       DATE_FORMAT(attendance_date, '%Y-%m-%d') AS attendance_date,
				       status,
				       leave_days
				FROM employee_attendance
				WHERE employee_id IN (${placeholders})
				  AND attendance_date BETWEEN ? AND ?
				  AND status IN ('UL', 'LWP', 'HD')
				ORDER BY employee_id ASC, attendance_date ASC
			`,
			[...employeeIds, bounds.start, bounds.end]
		),
		'employee_attendance'
	);

	const unpaidByEmployee = new Map<number, FrappeUnpaidLeaveDay[]>();
	for (const row of attendanceRows) {
		const employeeId = rowEmployeeId(row);
		const day: FrappeUnpaidLeaveDay = {
			date: rowDate(row.attendance_date, 'attendance_date'),
			status: typeof row.status === 'string' ? row.status : '',
			leave_days: row.leave_days,
		};
		const existing = unpaidByEmployee.get(employeeId);
		if (existing) existing.push(day);
		else unpaidByEmployee.set(employeeId, [day]);
	}

	for (const [employeeId, member] of uniqueMembers) {
		calendars.set(
			employeeId,
			calculateFrappePaymentCalendar({
				month,
				employmentStart: member.employment_start,
				employmentEnd: member.employment_end,
				holidays,
				unpaidLeaveDays: unpaidByEmployee.get(employeeId) ?? [],
			})
		);
	}
	return calendars;
}
