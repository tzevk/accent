/**
 * Leave system server helpers.
 *
 * Shared by the leave routes and the attendance grid. A leave write is a
 * three-system operation:
 *
 *  1. leave_applications — status + versioned `written_attendance` audit
 *  2. employee_attendance — canonical per-date status plus durable
 *     `leave_application_id` ownership and leave-day provenance
 *  3. employee_leaves — balance ledger per Leave Year (April to March)
 *
 * All database helpers run on the caller's connection. The caller owns the
 * READ COMMITTED transaction and the shared Employee mutex
 * (`lockLeaveEmployee`), so no helper opens a nested transaction. Dates are
 * calendar keys (`YYYY-MM-DD`); bracketing is delegated only to
 * `src/utils/sandwich.ts`.
 */

import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { leaveYearOf, paidLeaveForYear } from '@/lib/leave-year';
import { getSandwichConversions } from '@/utils/sandwich';
import { isWeeklyOff } from './weekly-off';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HALF_DAY = 0.5;
const DAY = 86_400_000;

/** Max calendar span for a single application. */
export const MAX_LEAVE_RANGE_DAYS = 365;

/** Statuses written by an approved application (plus unpaid HD). */
const APPLICATION_LEAVE_STATUSES: Readonly<Record<string, true>> = {
	PL: true,
	CL: true,
	SL: true,
	EL: true,
	UL: true,
	LWP: true,
	HD: true,
};

/** Current statuses a reversal must never overwrite with stale provenance. */
const REVERSAL_BLOCKED_STATUSES: Readonly<Record<string, true>> = {
	P: true,
	OT: true,
	A: true,
	WO: true,
	H: true,
};

type SqlRow = Record<string, unknown>;

type SqlMutation = {
	affectedRows: number;
};

type DrizzleClient = Pick<MySql2Database<Record<string, never>>, 'execute'>;

const drizzleClients = new WeakMap<PoolConnection, DrizzleClient>();

function drizzleFor(db: PoolConnection): DrizzleClient {
	const cached = drizzleClients.get(db);
	if (cached) return cached;
	const client = drizzle({ client: db });
	drizzleClients.set(db, client);
	return client;
}

function isRow(value: unknown): value is SqlRow {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsOf(value: unknown): SqlRow[] {
	if (Array.isArray(value)) {
		if (Array.isArray(value[0])) return value[0].filter(isRow);
		return value.filter(isRow);
	}
	if (value !== null && typeof value === 'object' && 'rows' in value) {
		const rows = value.rows;
		return Array.isArray(rows) ? rows.filter(isRow) : [];
	}
	return [];
}

function mutationOf(value: unknown): SqlMutation {
	let candidate: unknown = value;
	if (Array.isArray(value)) candidate = value[0];
	if (isRow(candidate)) {
		const affectedRows =
			typeof candidate.affectedRows === 'number'
				? candidate.affectedRows
				: Number(candidate.affectedRows);
		return {
			affectedRows: Number.isFinite(affectedRows) ? affectedRows : 0,
		};
	}
	return { affectedRows: 0 };
}

async function selectRows(db: PoolConnection, query: SQL): Promise<SqlRow[]> {
	const ddb = drizzleFor(db);
	const result = (await ddb.execute(query)) as unknown;
	return rowsOf(result);
}

async function mutate(db: PoolConnection, query: SQL): Promise<SqlMutation> {
	const ddb = drizzleFor(db);
	const result = (await ddb.execute(query)) as unknown;
	return mutationOf(result);
}

function statusText(value: unknown): string {
	return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function dateText(value: unknown): string {
	if (typeof value === 'string') return value.slice(0, 10);
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}
	return '';
}

function numeric(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

function integerOrNull(value: unknown): number | null {
	const number = numeric(value);
	return number !== null && Number.isSafeInteger(number) ? number : null;
}

function stringOrNull(value: unknown): string | null {
	return value === null || value === undefined ? null : String(value);
}

function datetimeOrNull(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 19).replace('T', ' ');
	}
	return String(value);
}

function flag(value: unknown): boolean {
	return value === true || value === 1 || value === '1';
}

function roundHalf(value: number): number {
	return Math.round(value * 2) / 2;
}

function uniqueSorted(dates: readonly string[]): string[] {
	return [...new Set(dates)].sort();
}

/**
 * Validate a YYYY-MM-DD string and return it, or null when invalid.
 * @param {unknown} value
 * @returns {string | null}
 */
export function parseDateInput(value: unknown): string | null {
	if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
	const date = new Date(`${value}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return null;
	// Guard against e.g. 2026-02-31 normalising into March
	return date.toISOString().slice(0, 10) === value ? value : null;
}

function enumerateDates(startDate: string, endDate: string): string[] {
	const start = Date.parse(`${startDate}T00:00:00Z`);
	const end = Date.parse(`${endDate}T00:00:00Z`);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
		return [];
	const dates: string[] = [];
	const cursor = new Date(start);
	const stop = new Date(end);
	while (cursor <= stop) {
		dates.push(cursor.toISOString().slice(0, 10));
		cursor.setUTCDate(cursor.getUTCDate() + 1);
	}
	return dates;
}

interface LeaveDatePlan {
	workingDates: string[];
	sandwichDates: string[];
	durationDays: number;
}

/**
 * One pure calendar plan shared by create, review and manual attendance.
 * Working dates exclude active non-optional Holidays and Weekly Offs.
 * Sandwich extras are the bracketed off-days inside the same range; the only
 * bracketing implementation is `getSandwichConversions`.
 */
function buildLeaveDatePlan(
	startDate: string,
	endDate: string,
	halfDay: boolean,
	holidays: ReadonlySet<string>
): LeaveDatePlan {
	if (parseDateInput(startDate) === null || parseDateInput(endDate) === null) {
		return { workingDates: [], sandwichDates: [], durationDays: 0 };
	}
	if (halfDay) {
		if (
			startDate !== endDate ||
			isWeeklyOff(startDate) ||
			holidays.has(startDate)
		) {
			return { workingDates: [], sandwichDates: [], durationDays: 0 };
		}
		return {
			workingDates: [startDate],
			sandwichDates: [],
			durationDays: HALF_DAY,
		};
	}

	const dates = enumerateDates(startDate, endDate);
	if (dates.length === 0) {
		return { workingDates: [], sandwichDates: [], durationDays: 0 };
	}

	const workingDates: string[] = [];
	const statusByDate: Record<string, string> = {};
	for (const date of dates) {
		const holiday = holidays.has(date);
		const weeklyOff = isWeeklyOff(date);
		if (!holiday && !weeklyOff) {
			workingDates.push(date);
			statusByDate[date] = 'PL';
		} else {
			statusByDate[date] = holiday ? 'H' : 'WO';
		}
	}

	const sandwichDates = Object.keys(
		getSandwichConversions(statusByDate)
	).sort();

	return {
		workingDates,
		sandwichDates,
		durationDays: workingDates.length,
	};
}

/**
 * Pure creation/review result: billable working days and the exact extra
 * Sandwich dates the application will additionally deduct.
 */
export function calculateLeaveDays(
	start: string,
	end: string,
	halfDay: boolean,
	holidays: Set<string> = new Set()
): { duration_days: number; sandwich_dates: string[] } {
	const plan = buildLeaveDatePlan(start, end, halfDay, holidays);
	return {
		duration_days: plan.durationDays,
		sandwich_dates: plan.sandwichDates,
	};
}

/**
 * Inclusive billable day count between two validated dates. In-range Weekly
 * Off days and active non-optional Holidays are excluded. A half-day
 * single-date range still yields 0.5 unchanged.
 */
export function computeDurationDays(
	startDate: string,
	endDate: string,
	halfDay = false,
	holidays: Set<string> = new Set()
): number {
	return buildLeaveDatePlan(startDate, endDate, halfDay, holidays).durationDays;
}

/**
 * Split an inclusive date range into billable day counts per Leave Year so
 * approvals across 31 March hit the right employee_leaves rows. Weekly Off and
 * Holiday days are excluded; years with zero billable days are omitted.
 */
export function splitDaysByYear(
	startDate: string,
	endDate: string,
	halfDay = false,
	holidays: Set<string> = new Set()
): Array<{ year: number; days: number }> {
	if (halfDay) {
		return [{ year: leaveYearOf(startDate), days: HALF_DAY }];
	}
	const plan = buildLeaveDatePlan(startDate, endDate, false, holidays);
	const perYear = new Map<number, number>();
	for (const date of plan.workingDates) {
		const year = leaveYearOf(date);
		perYear.set(year, (perYear.get(year) ?? 0) + 1);
	}
	return [...perYear.entries()]
		.sort(([a], [b]) => a - b)
		.map(([year, days]) => ({ year, days }));
}

/**
 * Sandwich extras inside a single application range. In-range Weekly Off /
 * Holiday days bracketed by billable working days on both sides within the
 * same application are Sandwich days. Half-days never bracket.
 */
export function deriveSandwichDatesInRange(
	startDate: string,
	endDate: string,
	halfDay = false,
	holidays: Set<string> = new Set()
): string[] {
	return buildLeaveDatePlan(startDate, endDate, halfDay, holidays)
		.sandwichDates;
}

/**
 * Coerce the acknowledged Sandwich date list. Missing/blank means no extra
 * days. A present value must be an exact list of valid, unique YYYY-MM-DD
 * dates; otherwise null so the route can reject the body.
 */
export function parseLeaveAcknowledgment(body: unknown): string[] | null {
	if (body === undefined || body === null) return [];
	if (typeof body !== 'object' || Array.isArray(body)) return null;
	const record = body as Record<string, unknown>;
	let raw =
		record.sandwich_acknowledged_dates ?? record.acknowledged_sandwich_dates;
	if (raw === undefined || raw === null || raw === '') return [];
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return [];
		try {
			raw = JSON.parse(trimmed) as unknown;
		} catch {
			return null;
		}
	}
	if (!Array.isArray(raw)) return null;
	const dates: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== 'string') return null;
		const date = parseDateInput(item);
		if (!date || seen.has(date)) return null;
		seen.add(date);
		dates.push(date);
	}
	return dates.sort();
}

const LEAVE_CONFLICT_MESSAGES: Readonly<Record<string, string>> = {
	leave_employee_missing:
		'The linked Employee no longer exists. Relink the account and retry.',
	leave_invalid_range: 'The leave date range is invalid.',
	leave_overlap: 'This leave overlaps another pending or approved leave.',
	leave_type_invalid: 'The selected leave type is unavailable.',
	leave_invalid_date: 'A leave date is invalid.',
	leave_duplicate_date: 'The same leave date was supplied more than once.',
	leave_invalid_days: 'Each leave date must be a full day or a half day.',
	leave_balance_inconsistent:
		'The leave balance ledger is inconsistent; reconcile it before retrying.',
	leave_overflow_type_missing:
		'No unpaid leave type is configured for the balance overflow.',
	leave_balance_reversal_missing:
		'The leave balance ledger no longer contains this charge.',
	leave_balance_reversal_underfilled:
		'The leave balance ledger no longer contains the full charge.',
	leave_audit_missing: 'The approval audit is missing; reversal was refused.',
	leave_audit_invalid: 'The approval audit is malformed; reversal was refused.',
	leave_audit_unsupported:
		'The approval audit version is not supported; reversal was refused.',
	leave_application_invalid: 'The leave application is invalid.',
	leave_half_day_range_invalid: 'A half day applies only to a single date.',
	leave_range_too_long: 'The leave range is too long.',
	leave_no_billable_days: 'The leave range contains no billable working days.',
	leave_sandwich_acknowledgment_mismatch:
		'The confirmed Sandwich dates do not match the current plan.',
	leave_already_applied:
		'This leave application has already written this attendance date.',
	leave_attendance_owned:
		'This attendance date belongs to another leave application.',
	leave_attendance_conflict:
		'Attendance already exists for this date and was not overwritten.',
	leave_attendance_legacy_conflict:
		'Attendance carries an earlier approved leave marker; reconcile it before overwriting.',
	leave_attendance_write_conflict:
		'Attendance changed while applying the leave; reload and retry.',
	leave_allocation_incomplete:
		'The leave allocation did not cover every planned date.',
	leave_attendance_reversal_missing:
		'An attendance row written by this approval is missing; reversal was refused.',
	leave_attendance_reversal_protected:
		'Attendance has been protected or edited since approval; reversal was refused.',
	leave_attendance_reversal_conflict:
		'Attendance ownership changed since approval; reversal was refused.',
	leave_legacy_audit_unsafe:
		'This older approval lacks the prior-field audit needed for a safe reversal.',
};

/**
 * Error contract for route handlers. `status` is the HTTP status, `code` a
 * stable machine-readable reason, and `data` optional conflict evidence.
 */
export class LeaveConflict extends Error {
	readonly status: number;
	readonly code: string;
	readonly data?: unknown;

	constructor(
		status: number,
		code: string,
		messageOrData?: unknown,
		data?: unknown
	) {
		const message =
			typeof messageOrData === 'string' || messageOrData === undefined
				? messageOrData
				: undefined;
		super(message ?? LEAVE_CONFLICT_MESSAGES[code] ?? code);
		this.name = 'LeaveConflict';
		this.status = status;
		this.code = code;
		this.data =
			typeof messageOrData === 'string' || messageOrData === undefined
				? data
				: messageOrData;
	}
}

/**
 * Active holidays in range — same rule as Capacity: active, non-optional
 * holiday_master dates only. A database failure propagates; it must never
 * masquerade as "no holidays".
 */
export async function getActiveHolidaysInRange(
	db: PoolConnection,
	startDate: string,
	endDate: string
): Promise<Set<string>> {
	const rows = await selectRows(
		db,
		sql`
			SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date
			FROM holiday_master
			WHERE is_active = 1
			  AND COALESCE(is_optional, 0) = 0
			  AND date BETWEEN ${startDate} AND ${endDate}
		`
	);
	const holidays = new Set<string>();
	for (const row of rows) {
		const date = parseDateInput(dateText(row.date));
		if (date) holidays.add(date);
	}
	return holidays;
}

/**
 * Take the shared per-Employee mutex. The canonical employees row is locked
 * by primary key; a missing/deleted Employee is a 409 rather than a silent
 * no-op. Call this before application, balance or attendance reads/writes.
 */
export async function lockLeaveEmployee(
	db: PoolConnection,
	employeeId: number
): Promise<void> {
	if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
		throw new LeaveConflict(409, 'leave_employee_missing', undefined, {
			employee_id: employeeId,
		});
	}
	const rows = await selectRows(
		db,
		sql`
			SELECT id
			FROM employees
			WHERE id = ${employeeId} AND isDelete = 0
			FOR UPDATE
		`
	);
	if (rows.length === 0) {
		throw new LeaveConflict(409, 'leave_employee_missing', undefined, {
			employee_id: employeeId,
		});
	}
}

interface LeaveApplicationEmployeeFields {
	employee_id?: number | string | null;
	user_id?: number | string | null;
}

async function resolveEmployeeId(
	db: PoolConnection,
	application: LeaveApplicationEmployeeFields
): Promise<number> {
	const direct = integerOrNull(application.employee_id);
	if (direct !== null && direct > 0) return direct;

	const userId = integerOrNull(application.user_id);
	if (userId !== null && userId > 0) {
		const rows = await selectRows(
			db,
			sql`
				SELECT e.id AS employee_id
				FROM users u
				JOIN employees e ON e.id = u.employee_id
				WHERE u.id = ${userId}
				  AND u.isDelete = 0
				  AND e.isDelete = 0
				LIMIT 1
			`
		);
		const resolved = integerOrNull(rows[0]?.employee_id);
		if (resolved !== null && resolved > 0) return resolved;
	}
	throw new LeaveConflict(409, 'leave_employee_missing', undefined, {
		application_employee_id: application.employee_id ?? null,
		application_user_id: application.user_id ?? null,
	});
}

/**
 * Explicit overlap rule: one Employee can never hold two intersecting
 * pending/approved applications. Locks the canonical Employee first, then
 * performs a current read of the other applications.
 */
export async function ensureNoLeaveOverlap(
	db: PoolConnection,
	employeeId: number,
	startDate: string,
	endDate: string,
	excludeId?: number
): Promise<void> {
	if (
		parseDateInput(startDate) === null ||
		parseDateInput(endDate) === null ||
		startDate > endDate
	) {
		throw new LeaveConflict(400, 'leave_invalid_range', undefined, {
			start_date: startDate,
			end_date: endDate,
		});
	}
	await lockLeaveEmployee(db, employeeId);
	const excludeSql =
		excludeId === undefined ? sql`` : sql` AND id <> ${excludeId}`;
	const rows = await selectRows(
		db,
		sql`
			SELECT id
			FROM leave_applications
			WHERE employee_id = ${employeeId}
			  AND isDelete = 0
			  AND status IN ('pending', 'approved')
			  AND start_date <= ${endDate}
			  AND end_date >= ${startDate}${excludeSql}
			ORDER BY id ASC
			FOR UPDATE
		`
	);
	if (rows.length > 0) {
		throw new LeaveConflict(409, 'leave_overlap', undefined, {
			employee_id: employeeId,
			start_date: startDate,
			end_date: endDate,
			application_ids: rows
				.map((row) => integerOrNull(row.id))
				.filter((id): id is number => id !== null),
		});
	}
}

export interface LeaveBalanceDeduction {
	leave_type_id: number;
	year: number;
	days: number;
}

export interface AllocatedLeaveDay {
	date: string;
	days: number;
	status: string;
	paid: boolean;
	balanceDays: number;
}

export interface LeaveAllocationResult {
	days: AllocatedLeaveDay[];
	balances: LeaveBalanceDeduction[];
}

export interface LeaveTypeAllocationInput {
	leave_type_id: number;
	code: string;
	is_paid: boolean | number | string | null;
	requires_balance: boolean | number | string | null;
	default_annual_quota: number | string | null;
}

export interface LeaveAllocationDateInput {
	date: string;
	days: number;
}

interface NormalizedLeaveType {
	leave_type_id: number;
	code: string;
	is_paid: boolean;
	requires_balance: boolean;
	default_annual_quota: number;
}

interface InternalLeaveAllocation extends LeaveAllocationResult {
	overflowLeaveTypeId: number | null;
	overflowCode: string | null;
}

function normalizeLeaveType(
	type: LeaveTypeAllocationInput
): NormalizedLeaveType {
	const leaveTypeId = integerOrNull(type.leave_type_id);
	if (leaveTypeId === null || leaveTypeId <= 0) {
		throw new LeaveConflict(409, 'leave_type_invalid', undefined, {
			leave_type_id: type.leave_type_id,
		});
	}
	const code = statusText(type.code);
	if (!code) {
		throw new LeaveConflict(409, 'leave_type_invalid', undefined, {
			leave_type_id: leaveTypeId,
		});
	}
	const quota = numeric(type.default_annual_quota);
	return {
		leave_type_id: leaveTypeId,
		code,
		is_paid: flag(type.is_paid),
		requires_balance: flag(type.requires_balance),
		default_annual_quota: quota === null ? 0 : quota,
	};
}

function normalizeAllocationDates(
	dates: readonly LeaveAllocationDateInput[]
): Array<{ date: string; days: number }> {
	const byDate = new Map<string, number>();
	for (const entry of dates) {
		const date = parseDateInput(entry?.date);
		if (!date) {
			throw new LeaveConflict(400, 'leave_invalid_date', undefined, {
				date: entry?.date,
			});
		}
		if (byDate.has(date)) {
			throw new LeaveConflict(400, 'leave_duplicate_date', undefined, {
				date,
			});
		}
		const days = numeric(entry.days);
		if (days === null || (days !== 1 && days !== HALF_DAY)) {
			throw new LeaveConflict(400, 'leave_invalid_days', undefined, {
				date,
				days: entry.days,
			});
		}
		byDate.set(date, days);
	}
	return [...byDate.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([date, days]) => ({ date, days }));
}

interface YearlyBalances {
	remaining: Map<number, number>;
	/** Allowance to record when the year has no ledger row yet. */
	totals: Map<number, number>;
}

/** Joining date used for the mid-year Paid Leave share. */
async function loadJoiningDate(
	db: PoolConnection,
	employeeId: number
): Promise<string | null> {
	const rows = await selectRows(
		db,
		sql`
			SELECT DATE_FORMAT(COALESCE(joining_date, hire_date), '%Y-%m-%d')
				AS joined_on
			FROM employees
			WHERE id = ${employeeId}
		`
	);
	return stringOrNull(rows[0]?.joined_on);
}

async function loadBalancesByYear(
	db: PoolConnection,
	employeeId: number,
	type: NormalizedLeaveType,
	years: readonly number[],
	lock: boolean
): Promise<YearlyBalances> {
	const remaining = new Map<number, number>();
	const totals = new Map<number, number>();
	if (years.length === 0) return { remaining, totals };
	const yearList = sql.join(
		years.map((year) => sql`${year}`),
		sql`, `
	);
	const rows = await selectRows(
		db,
		sql`
			SELECT year, total_leaves, used_leaves
			FROM employee_leaves
			WHERE employee_id = ${employeeId}
			  AND leave_type_id = ${type.leave_type_id}
			  AND year IN (${yearList})
			${lock ? sql`FOR UPDATE` : sql``}
		`
	);
	const byYear = new Map<number, SqlRow>();
	for (const row of rows) {
		const year = integerOrNull(row.year);
		if (year !== null) byYear.set(year, row);
	}
	const joiningDate =
		type.code === 'PL' && years.some((year) => !byYear.has(year))
			? await loadJoiningDate(db, employeeId)
			: null;
	for (const year of years) {
		const row = byYear.get(year);
		if (!row) {
			if (type.default_annual_quota < 0) {
				throw new LeaveConflict(409, 'leave_balance_inconsistent', undefined, {
					leave_type_id: type.leave_type_id,
					year,
					reason: 'negative_quota',
				});
			}
			const total = paidLeaveForYear(
				type.default_annual_quota,
				joiningDate,
				year
			);
			remaining.set(year, total);
			totals.set(year, total);
			continue;
		}
		const total = numeric(row.total_leaves);
		const used = numeric(row.used_leaves);
		if (
			total === null ||
			used === null ||
			total < 0 ||
			used < 0 ||
			used > total
		) {
			throw new LeaveConflict(409, 'leave_balance_inconsistent', undefined, {
				leave_type_id: type.leave_type_id,
				year,
				total_leaves: row.total_leaves,
				used_leaves: row.used_leaves,
			});
		}
		remaining.set(year, total - used);
		totals.set(year, total);
	}
	return { remaining, totals };
}

/**
 * Take one leave day from its Leave Year's balance. A day is all or nothing:
 * it is paid only when the balance covers it completely.
 */
function takeFromBalance(
	remaining: Map<number, number>,
	entry: { date: string; days: number }
): boolean {
	const year = leaveYearOf(entry.date);
	const available = remaining.get(year) ?? 0;
	if (available < entry.days) return false;
	remaining.set(year, roundHalf(available - entry.days));
	return true;
}

/**
 * How many days of a range, Sandwich days included, would be unpaid if it were
 * approved now. Read-only: it uses the same balances and day rule as approval,
 * takes no lock, and reserves nothing.
 */
export async function estimateUnpaidLeaveDays(
	db: PoolConnection,
	employeeId: number,
	typeInput: LeaveTypeAllocationInput,
	range: { startDate: string; endDate: string; halfDay: boolean },
	holidays: ReadonlySet<string>
): Promise<number> {
	const type = normalizeLeaveType(typeInput);
	const plan = buildLeaveDatePlan(
		range.startDate,
		range.endDate,
		range.halfDay,
		holidays
	);
	const entries = uniqueSorted([
		...plan.workingDates,
		...plan.sandwichDates,
	]).map((date) => ({ date, days: range.halfDay ? HALF_DAY : 1 }));
	if (type.is_paid && !type.requires_balance) return 0;
	const { remaining } = type.is_paid
		? await loadBalancesByYear(
				db,
				employeeId,
				type,
				[...new Set(entries.map((entry) => leaveYearOf(entry.date)))],
				false
			)
		: { remaining: new Map<number, number>() };
	let unpaid = 0;
	for (const entry of entries) {
		if (!takeFromBalance(remaining, entry)) unpaid += entry.days;
	}
	return unpaid;
}

async function findUnpaidOverflowType(
	db: PoolConnection
): Promise<{ id: number; code: string } | null> {
	const rows = await selectRows(
		db,
		sql`
			SELECT id, code
			FROM leave_types
			WHERE isDelete = 0
			  AND is_paid = 0
			  AND code IN ('UL', 'LWP')
			ORDER BY CASE WHEN code = 'UL' THEN 0 ELSE 1 END, id ASC
			LIMIT 1
		`
	);
	const row = rows[0];
	const id = integerOrNull(row?.id);
	const code = statusText(row?.code);
	if (id === null || !code) return null;
	return { id, code };
}

/**
 * Pure planning + ledger deduction for a batch of leave dates.
 *
 * - A paid full day consumes 1 from that year's remaining balance; when only
 *   0.5 remains the whole day overflows to unpaid and no quota is charged.
 * - A paid half day consumes 0.5; an unpaid half day stays `HD` with
 *   `leave_days = 0.5`.
 * - Overflow prefers `UL`, then `LWP`; if neither exists the allocation fails
 *   closed before writing anything.
 *
 * The caller holds the Employee mutex. This function writes only the
 * `employee_leaves` ledger; attendance rows remain the caller's write.
 */
async function allocateLeaveDays(
	db: PoolConnection,
	employeeId: number,
	typeInput: LeaveTypeAllocationInput,
	dates: readonly LeaveAllocationDateInput[]
): Promise<InternalLeaveAllocation> {
	if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
		throw new LeaveConflict(409, 'leave_employee_missing', undefined, {
			employee_id: employeeId,
		});
	}
	const type = normalizeLeaveType(typeInput);
	const entries = normalizeAllocationDates(dates);
	if (entries.length === 0) {
		return {
			days: [],
			balances: [],
			overflowLeaveTypeId: null,
			overflowCode: null,
		};
	}

	const drawsBalance = type.requires_balance && type.is_paid;
	const years = [...new Set(entries.map((entry) => leaveYearOf(entry.date)))];
	const balancesByYear: YearlyBalances = drawsBalance
		? await loadBalancesByYear(db, employeeId, type, years, true)
		: { remaining: new Map(), totals: new Map() };

	const planned: Array<{
		date: string;
		days: number;
		paid: boolean;
		balanceDays: number;
	}> = [];
	const deductions = new Map<string, LeaveBalanceDeduction>();
	let needsOverflowType = false;

	for (const entry of entries) {
		const year = leaveYearOf(entry.date);
		let paid: boolean;
		let balanceDays = 0;
		if (drawsBalance) {
			paid = takeFromBalance(balancesByYear.remaining, entry);
			if (paid) {
				balanceDays = entry.days;
				const key = `${type.leave_type_id}:${year}`;
				const current = deductions.get(key);
				if (current) {
					current.days = roundHalf(current.days + entry.days);
				} else {
					deductions.set(key, {
						leave_type_id: type.leave_type_id,
						year,
						days: entry.days,
					});
				}
			}
		} else {
			paid = type.is_paid;
		}
		if (!paid && entry.days === 1 && drawsBalance) needsOverflowType = true;
		planned.push({
			date: entry.date,
			days: entry.days,
			paid,
			balanceDays,
		});
	}

	const overflow = needsOverflowType ? await findUnpaidOverflowType(db) : null;
	if (needsOverflowType && overflow === null) {
		throw new LeaveConflict(409, 'leave_overflow_type_missing', undefined, {
			leave_type_id: type.leave_type_id,
		});
	}

	const days: AllocatedLeaveDay[] = planned.map((entry) => {
		let status: string;
		if (entry.paid) {
			status = type.code;
		} else if (entry.days === HALF_DAY) {
			status = 'HD';
		} else if (drawsBalance) {
			status = overflow?.code ?? '';
		} else {
			status = type.code;
		}
		if (!status) {
			throw new LeaveConflict(409, 'leave_overflow_type_missing', undefined, {
				date: entry.date,
			});
		}
		return {
			date: entry.date,
			days: entry.days,
			status,
			paid: entry.paid,
			balanceDays: entry.balanceDays,
		};
	});

	const balances = [...deductions.values()].sort((a, b) =>
		a.year === b.year ? a.leave_type_id - b.leave_type_id : a.year - b.year
	);
	for (const balance of balances) {
		await mutate(
			db,
			sql`
				INSERT INTO employee_leaves
					(employee_id, leave_type_id, year, total_leaves, used_leaves)
				VALUES
					(${employeeId}, ${balance.leave_type_id}, ${balance.year},
					 ${balancesByYear.totals.get(balance.year) ?? 0}, ${balance.days})
				ON DUPLICATE KEY UPDATE
					used_leaves = used_leaves + VALUES(used_leaves)
			`
		);
	}

	return {
		days,
		balances,
		overflowLeaveTypeId: overflow?.id ?? null,
		overflowCode: overflow?.code ?? null,
	};
}

/**
 * Shared allocation entry point for the attendance grid. Performs the
 * `employee_leaves` deductions and returns the exact per-date writes plus the
 * deduction audit. The caller holds the Employee mutex.
 */
export async function allocateLeaveDates(
	db: PoolConnection,
	employeeId: number,
	type: LeaveTypeAllocationInput,
	dates: readonly LeaveAllocationDateInput[]
): Promise<LeaveAllocationResult> {
	const allocation = await allocateLeaveDays(db, employeeId, type, dates);
	return { days: allocation.days, balances: allocation.balances };
}

/**
 * Reverse an exact allocation debit. Missing rows and underfilled balances
 * are refused (409) instead of clamping to zero, so accounting evidence is
 * never silently destroyed.
 */
export async function reverseLeaveBalances(
	db: PoolConnection,
	employeeId: number,
	balances: readonly LeaveBalanceDeduction[]
): Promise<void> {
	if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
		throw new LeaveConflict(409, 'leave_employee_missing', undefined, {
			employee_id: employeeId,
		});
	}
	const totals = new Map<
		string,
		{ leave_type_id: number; year: number; days: number }
	>();
	for (const balance of balances) {
		const leaveTypeId = integerOrNull(balance?.leave_type_id);
		const year = integerOrNull(balance?.year);
		const days = numeric(balance?.days);
		if (
			leaveTypeId === null ||
			leaveTypeId <= 0 ||
			year === null ||
			year <= 0 ||
			days === null ||
			days <= 0 ||
			Math.abs(roundHalf(days) - days) > 1e-9
		) {
			throw new LeaveConflict(409, 'leave_balance_inconsistent', undefined, {
				balance,
			});
		}
		const key = `${leaveTypeId}:${year}`;
		const current = totals.get(key);
		if (current) {
			current.days = roundHalf(current.days + days);
		} else {
			totals.set(key, { leave_type_id: leaveTypeId, year, days });
		}
	}
	const ordered = [...totals.values()].sort((a, b) =>
		a.year === b.year ? a.leave_type_id - b.leave_type_id : a.year - b.year
	);

	for (const balance of ordered) {
		const rows = await selectRows(
			db,
			sql`
				SELECT used_leaves
				FROM employee_leaves
				WHERE employee_id = ${employeeId}
				  AND leave_type_id = ${balance.leave_type_id}
				  AND year = ${balance.year}
				FOR UPDATE
			`
		);
		const used = numeric(rows[0]?.used_leaves);
		if (used === null) {
			throw new LeaveConflict(
				409,
				'leave_balance_reversal_missing',
				undefined,
				{
					leave_type_id: balance.leave_type_id,
					year: balance.year,
					days: balance.days,
				}
			);
		}
		if (used + 1e-9 < balance.days) {
			throw new LeaveConflict(
				409,
				'leave_balance_reversal_underfilled',
				undefined,
				{
					leave_type_id: balance.leave_type_id,
					year: balance.year,
					days: balance.days,
					used_leaves: used,
				}
			);
		}
	}
	for (const balance of ordered) {
		const result = await mutate(
			db,
			sql`
				UPDATE employee_leaves
				SET used_leaves = used_leaves - ${balance.days}
				WHERE employee_id = ${employeeId}
				  AND leave_type_id = ${balance.leave_type_id}
				  AND year = ${balance.year}
				  AND used_leaves >= ${balance.days}
			`
		);
		if (result.affectedRows !== 1) {
			throw new LeaveConflict(
				409,
				'leave_balance_reversal_underfilled',
				undefined,
				{
					leave_type_id: balance.leave_type_id,
					year: balance.year,
					days: balance.days,
				}
			);
		}
	}
}

interface AttendanceRecordRow {
	id: number;
	attendance_date: string;
	status: string | null;
	approved_by: number | null;
	approved_at: string | null;
	remarks: string | null;
	leave_application_id: number | null;
	leave_days: number | null;
	sandwich_original_status: string | null;
	sandwich_leave_type_id: number | null;
	sandwich_balance_days: number | null;
}

export interface AttendanceSnapshot {
	status: string | null;
	approved_by: number | null;
	approved_at: string | null;
	remarks: string | null;
	leave_application_id: number | null;
	leave_days: number | null;
	sandwich_original_status: string | null;
	sandwich_leave_type_id: number | null;
	sandwich_balance_days: number | null;
}

function attendanceRow(row: SqlRow): AttendanceRecordRow | null {
	const date = parseDateInput(dateText(row.attendance_date));
	if (!date) return null;
	return {
		id: Number(row.id),
		attendance_date: date,
		status: stringOrNull(row.status),
		approved_by: integerOrNull(row.approved_by),
		approved_at: datetimeOrNull(row.approved_at),
		remarks: stringOrNull(row.remarks),
		leave_application_id: integerOrNull(row.leave_application_id),
		leave_days: numeric(row.leave_days),
		sandwich_original_status: stringOrNull(row.sandwich_original_status),
		sandwich_leave_type_id: integerOrNull(row.sandwich_leave_type_id),
		sandwich_balance_days: numeric(row.sandwich_balance_days),
	};
}

function attendanceSnapshot(row: AttendanceRecordRow): AttendanceSnapshot {
	return {
		status: row.status,
		approved_by: row.approved_by,
		approved_at: row.approved_at,
		remarks: row.remarks,
		leave_application_id: row.leave_application_id,
		leave_days: row.leave_days,
		sandwich_original_status: row.sandwich_original_status,
		sandwich_leave_type_id: row.sandwich_leave_type_id,
		sandwich_balance_days: row.sandwich_balance_days,
	};
}

function snapshotFromAudit(value: unknown): AttendanceSnapshot | null {
	if (value === null) return null;
	if (!isRow(value)) {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	return {
		status: stringOrNull(value.status),
		approved_by: integerOrNull(value.approved_by),
		approved_at: datetimeOrNull(value.approved_at),
		remarks: stringOrNull(value.remarks),
		leave_application_id: integerOrNull(value.leave_application_id),
		leave_days: numeric(value.leave_days),
		sandwich_original_status: stringOrNull(value.sandwich_original_status),
		sandwich_leave_type_id: integerOrNull(value.sandwich_leave_type_id),
		sandwich_balance_days: numeric(value.sandwich_balance_days),
	};
}

async function loadAttendanceForDates(
	db: PoolConnection,
	employeeId: number,
	dates: readonly string[]
): Promise<Map<string, AttendanceRecordRow>> {
	const ordered = uniqueSorted(dates);
	if (ordered.length === 0) return new Map();
	const dateList = sql.join(
		ordered.map((date) => sql`${date}`),
		sql`, `
	);
	const rows = await selectRows(
		db,
		sql`
			SELECT id, attendance_date, status, approved_by, approved_at,
			       remarks, leave_application_id, leave_days,
			       sandwich_original_status, sandwich_leave_type_id,
			       sandwich_balance_days
			FROM employee_attendance
			WHERE employee_id = ${employeeId}
			  AND attendance_date IN (${dateList})
			ORDER BY attendance_date ASC, id ASC
			FOR UPDATE
		`
	);
	const byDate = new Map<string, AttendanceRecordRow>();
	for (const row of rows) {
		const record = attendanceRow(row);
		if (record) byDate.set(record.attendance_date, record);
	}
	return byDate;
}

const LEGACY_MARKER_RE = /^Leave #(\d+)$/;

function legacyMarker(remarks: string | null): number | null {
	if (!remarks) return null;
	const match = LEGACY_MARKER_RE.exec(remarks.trim());
	if (!match) return null;
	const id = Number(match[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function assertAttendanceWritable(
	db: PoolConnection,
	employeeId: number,
	applicationId: number,
	planDates: readonly string[],
	sandwichDates: ReadonlySet<string>,
	existing: Map<string, AttendanceRecordRow>
): Promise<void> {
	const markerDates = new Map<number, string[]>();
	for (const date of planDates) {
		const row = existing.get(date);
		if (!row) continue;
		const status = statusText(row.status);
		const owner = row.leave_application_id;
		if (owner !== null) {
			throw new LeaveConflict(
				409,
				owner === applicationId
					? 'leave_already_applied'
					: 'leave_attendance_owned',
				undefined,
				{ date, leave_application_id: owner }
			);
		}
		const marker = legacyMarker(row.remarks);
		if (marker !== null) {
			if (marker === applicationId) {
				throw new LeaveConflict(409, 'leave_already_applied', undefined, {
					date,
				});
			}
			const dates = markerDates.get(marker) ?? [];
			dates.push(date);
			markerDates.set(marker, dates);
		}
		if (sandwichDates.has(date)) {
			if (status !== 'WO' && status !== 'H') {
				throw new LeaveConflict(409, 'leave_attendance_conflict', undefined, {
					date,
					status: row.status,
					reason: 'sandwich_date_not_off',
				});
			}
			if (
				row.sandwich_original_status !== null ||
				row.sandwich_leave_type_id !== null ||
				row.sandwich_balance_days !== null
			) {
				throw new LeaveConflict(409, 'leave_attendance_conflict', undefined, {
					date,
					status: row.status,
					reason: 'manual_sandwich',
				});
			}
			// A pre-existing leave fraction on an off-day row cannot be
			// attributed safely; do not replace it with a full day.
			if (row.leave_days !== null) {
				throw new LeaveConflict(409, 'leave_attendance_conflict', undefined, {
					date,
					status: row.status,
					reason: 'protected_leave_days',
				});
			}
			continue;
		}
		throw new LeaveConflict(409, 'leave_attendance_conflict', undefined, {
			date,
			status: row.status,
			reason: 'protected_attendance',
		});
	}

	if (markerDates.size > 0) {
		const markerIds = [...markerDates.keys()].sort((a, b) => a - b);
		const idList = sql.join(
			markerIds.map((id) => sql`${id}`),
			sql`, `
		);
		const approvedRows = await selectRows(
			db,
			sql`
				SELECT id
				FROM leave_applications
				WHERE id IN (${idList})
				  AND status = 'approved'
				  AND isDelete = 0
			`
		);
		const approvedIds = new Set(
			approvedRows
				.map((row) => integerOrNull(row.id))
				.filter((id): id is number => id !== null)
		);
		// Only a marker that still names a live approved application is
		// protected accounting evidence. Markers left by rejected/deleted
		// applications are stale and may be replaced by the new approval.
		if (approvedIds.size > 0) {
			throw new LeaveConflict(
				409,
				'leave_attendance_legacy_conflict',
				undefined,
				{
					application_ids: markerIds,
					approved_application_ids: [...approvedIds].sort((a, b) => a - b),
					dates: [...markerDates.entries()]
						.filter(([id]) => approvedIds.has(id))
						.flatMap(([, dates]) => dates)
						.sort(),
					employee_id: employeeId,
				}
			);
		}
	}
}

export interface LeaveAttendanceAuditEntry {
	date: string;
	prev_status: string | null;
	previous: AttendanceSnapshot | null;
}

export interface LeaveWriteAudit {
	/** Version 4 keys `balances` by Leave Year; earlier audits by calendar year. */
	version: 4;
	attendance: LeaveAttendanceAuditEntry[];
	balances: LeaveBalanceDeduction[];
	sandwich: {
		dates: string[];
		overflowDates: string[];
		overflowLeaveTypeId: number | null;
		overflowCode: string | null;
	};
	applied_paid_days: number;
	applied_unpaid_days: number;
	/** Dates the caller must refresh in derived summaries. */
	affected_dates: string[];
}

export interface LeaveApplicationForApproval extends LeaveApplicationEmployeeFields {
	id: number;
	status?: string | null;
	leave_type_id: number;
	start_date: string | Date;
	end_date: string | Date;
	half_day: boolean | number | string | null;
	is_paid: boolean | number | string | null;
	code: string;
	requires_balance: boolean | number | string | null;
	default_annual_quota?: number | string | null;
	sandwich_acknowledged_dates?: unknown;
}

/**
 * Apply an approved leave. The caller holds the shared Employee mutex and has
 * already rejected overlapping pending/approved applications:
 *  - re-derives the working-day plan and exact Sandwich dates;
 *  - refuses protected attendance (real punches, other leave owners, manual
 *    Sandwich provenance, legacy markers that cannot be proved harmless);
 *  - charges only paid days actually written, overflowing to UL/LWP or
 *    failing closed;
 *  - writes durable `leave_application_id` ownership and a version-4 audit
 *    carrying the exact previous attendance fields.
 *
 * `holidays` lets the route pass the snapshot it already computed for the
 * review acknowledgement; omitting it performs the same active-holiday query.
 */
export async function applyApprovedLeave(
	db: PoolConnection,
	application: LeaveApplicationForApproval,
	reviewerId: number,
	holidays?: Set<string>
): Promise<LeaveWriteAudit> {
	const applicationId = integerOrNull(application.id);
	if (applicationId === null || applicationId <= 0) {
		throw new LeaveConflict(409, 'leave_application_invalid');
	}
	const employeeId = await resolveEmployeeId(db, application);

	const startDate = parseDateInput(dateText(application.start_date));
	const endDate = parseDateInput(dateText(application.end_date));
	if (!startDate || !endDate || startDate > endDate) {
		throw new LeaveConflict(400, 'leave_invalid_range', undefined, {
			start_date: application.start_date,
			end_date: application.end_date,
		});
	}
	const calendarDays =
		Math.round(
			(Date.parse(`${endDate}T00:00:00Z`) -
				Date.parse(`${startDate}T00:00:00Z`)) /
				DAY
		) + 1;
	if (calendarDays > MAX_LEAVE_RANGE_DAYS) {
		throw new LeaveConflict(400, 'leave_range_too_long', undefined, {
			calendar_days: calendarDays,
			max_days: MAX_LEAVE_RANGE_DAYS,
		});
	}
	const halfDay = flag(application.half_day);
	if (halfDay && startDate !== endDate) {
		throw new LeaveConflict(400, 'leave_half_day_range_invalid');
	}

	const activeHolidays =
		holidays ?? (await getActiveHolidaysInRange(db, startDate, endDate));
	const plan = buildLeaveDatePlan(startDate, endDate, halfDay, activeHolidays);
	if (plan.workingDates.length === 0) {
		throw new LeaveConflict(400, 'leave_no_billable_days');
	}
	if (application.sandwich_acknowledged_dates !== undefined) {
		const acknowledged = parseLeaveAcknowledgment({
			sandwich_acknowledged_dates: application.sandwich_acknowledged_dates,
		});
		const acknowledgedMatches =
			acknowledged !== null &&
			acknowledged.length === plan.sandwichDates.length &&
			acknowledged.every((date, index) => date === plan.sandwichDates[index]);
		if (!acknowledgedMatches) {
			throw new LeaveConflict(
				409,
				'leave_sandwich_acknowledgment_mismatch',
				undefined,
				{
					id: applicationId,
					status: application.status ?? null,
					employee_id: employeeId,
					duration_days: plan.durationDays,
					sandwich_dates: plan.sandwichDates,
					sandwich_days_count: plan.sandwichDates.length,
					acknowledged_dates: acknowledged,
					required_dates: plan.sandwichDates,
				}
			);
		}
	}

	const sandwichSet = new Set(plan.sandwichDates);
	const planDates = uniqueSorted([...plan.workingDates, ...plan.sandwichDates]);
	const existing = await loadAttendanceForDates(db, employeeId, planDates);
	await assertAttendanceWritable(
		db,
		employeeId,
		applicationId,
		planDates,
		sandwichSet,
		existing
	);

	const allocationInput = planDates.map((date) => ({
		date,
		days: halfDay ? HALF_DAY : 1,
	}));
	const allocation = await allocateLeaveDays(
		db,
		employeeId,
		{
			leave_type_id: application.leave_type_id,
			code: application.code,
			is_paid: application.is_paid,
			requires_balance: application.requires_balance,
			default_annual_quota: application.default_annual_quota ?? 0,
		},
		allocationInput
	);
	if (allocation.days.length !== planDates.length) {
		throw new LeaveConflict(409, 'leave_allocation_incomplete');
	}

	const marker = `Leave #${applicationId}`;
	const auditAttendance: LeaveAttendanceAuditEntry[] = [];

	for (const day of allocation.days) {
		const row = existing.get(day.date);
		const previous = row ? attendanceSnapshot(row) : null;
		// Sandwich provenance columns belong to the manual attendance
		// conversion. An application row is identified by its durable
		// leave_application_id; its exact Sandwich plan lives in the audit.
		const originalStatus = null;
		const sandwichTypeId = null;
		const sandwichBalanceDays = null;

		if (row) {
			const result = await mutate(
				db,
				sql`
					UPDATE employee_attendance
					SET status = ${day.status},
					    approved_by = COALESCE(approved_by, ${reviewerId}),
					    approved_at = COALESCE(approved_at, NOW()),
					    remarks = COALESCE(remarks, ${marker}),
					    leave_application_id = ${applicationId},
					    leave_days = ${day.days},
					    sandwich_original_status = ${originalStatus},
					    sandwich_leave_type_id = ${sandwichTypeId},
					    sandwich_balance_days = ${sandwichBalanceDays}
					WHERE id = ${row.id}
					  AND employee_id = ${employeeId}
					  AND leave_application_id IS NULL
					  AND status = ${row.status}
				`
			);
			if (result.affectedRows !== 1) {
				throw new LeaveConflict(
					409,
					'leave_attendance_write_conflict',
					undefined,
					{ date: day.date }
				);
			}
		} else {
			await mutate(
				db,
				sql`
					INSERT INTO employee_attendance
						(employee_id, attendance_date, status, approved_by,
						 approved_at, remarks, leave_application_id, leave_days,
						 sandwich_original_status, sandwich_leave_type_id,
						 sandwich_balance_days)
					VALUES
						(${employeeId}, ${day.date}, ${day.status}, ${reviewerId},
						 NOW(), ${marker}, ${applicationId}, ${day.days},
						 ${originalStatus}, ${sandwichTypeId},
						 ${sandwichBalanceDays})
				`
			);
		}
		auditAttendance.push({
			date: day.date,
			prev_status: previous?.status ?? null,
			previous,
		});
	}
	auditAttendance.sort((a, b) =>
		a.date < b.date ? -1 : a.date > b.date ? 1 : 0
	);

	const drawsBalance =
		flag(application.requires_balance) && flag(application.is_paid);
	let paidUnits = 0;
	let unpaidUnits = 0;
	for (const day of allocation.days) {
		const units = Math.round(day.days * 2);
		if (day.paid) paidUnits += units;
		else unpaidUnits += units;
	}

	return {
		version: 4,
		attendance: auditAttendance,
		balances: allocation.balances,
		sandwich: {
			dates: plan.sandwichDates,
			// Compatibility meaning: dates unpaid because the quota ran out,
			// not days from an inherently unpaid leave type.
			overflowDates: drawsBalance
				? allocation.days
						.filter((day) => !day.paid)
						.map((day) => day.date)
						.sort()
				: [],
			overflowLeaveTypeId: allocation.overflowLeaveTypeId,
			overflowCode: allocation.overflowCode,
		},
		applied_paid_days: paidUnits / 2,
		applied_unpaid_days: unpaidUnits / 2,
		affected_dates: planDates,
	};
}

interface ParsedLeaveAudit {
	version: number;
	attendance: LeaveAttendanceAuditEntry[];
	balances: LeaveBalanceDeduction[];
}

function parseAuditPayload(raw: string | null): ParsedLeaveAudit {
	if (!raw) {
		throw new LeaveConflict(409, 'leave_audit_missing');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	if (!isRow(parsed)) {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	const rawVersion = parsed.version;
	const version =
		rawVersion === undefined || rawVersion === null
			? 1
			: integerOrNull(rawVersion);
	if (version === null || version < 1) {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	if (version > 4) {
		throw new LeaveConflict(409, 'leave_audit_unsupported', undefined, {
			version,
		});
	}

	const attendanceRaw = parsed.attendance;
	if (!Array.isArray(attendanceRaw)) {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	const attendance: LeaveAttendanceAuditEntry[] = [];
	const seenDates = new Set<string>();
	for (const entry of attendanceRaw) {
		if (!isRow(entry)) throw new LeaveConflict(409, 'leave_audit_invalid');
		const date = parseDateInput(dateText(entry.date));
		if (!date || seenDates.has(date)) {
			throw new LeaveConflict(409, 'leave_audit_invalid');
		}
		seenDates.add(date);
		const prevStatus =
			entry.prev_status === null || entry.prev_status === undefined
				? null
				: String(entry.prev_status);
		let previous: AttendanceSnapshot | null = null;
		if (version >= 3) {
			if (!Object.prototype.hasOwnProperty.call(entry, 'previous')) {
				throw new LeaveConflict(409, 'leave_audit_invalid');
			}
			previous = snapshotFromAudit(entry.previous);
			if (prevStatus !== (previous?.status ?? null)) {
				throw new LeaveConflict(409, 'leave_audit_invalid');
			}
		}
		attendance.push({ date, prev_status: prevStatus, previous });
	}
	attendance.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

	const balancesRaw = parsed.balances;
	if (!Array.isArray(balancesRaw)) {
		throw new LeaveConflict(409, 'leave_audit_invalid');
	}
	const balances: LeaveBalanceDeduction[] = [];
	for (const entry of balancesRaw) {
		if (!isRow(entry)) throw new LeaveConflict(409, 'leave_audit_invalid');
		const leaveTypeId = integerOrNull(entry.leave_type_id);
		const year = integerOrNull(entry.year);
		const days = numeric(entry.days);
		if (
			leaveTypeId === null ||
			leaveTypeId <= 0 ||
			year === null ||
			year <= 0 ||
			days === null ||
			days <= 0 ||
			Math.abs(roundHalf(days) - days) > 1e-9
		) {
			throw new LeaveConflict(409, 'leave_audit_invalid');
		}
		balances.push({ leave_type_id: leaveTypeId, year, days });
	}

	return { version, attendance, balances };
}

/**
 * Audits before version 4 recorded balances by calendar year. The migration to
 * Leave Years moved the January–March days that it could date, so the reversal
 * must credit the same years: a row owned through `leave_application_id` moved,
 * an unclaimed legacy row did not.
 */
function auditBalancesByLeaveYear(
	audit: ParsedLeaveAudit,
	current: ReadonlyMap<string, AttendanceRecordRow>,
	applicationId: number
): LeaveBalanceDeduction[] {
	const unchanged =
		audit.version >= 4 ||
		audit.balances.length === 0 ||
		audit.attendance.every(
			({ date }) => leaveYearOf(date) === Number(date.slice(0, 4))
		);
	if (unchanged) return audit.balances;

	const leaveTypeId = audit.balances[0].leave_type_id;
	const perYear = new Map<number, number>();
	let charged = 0;
	for (const { date } of audit.attendance) {
		const row = current.get(date);
		const status = statusText(row?.status);
		if (!row || status === 'UL' || status === 'LWP') continue;
		const moved =
			row.leave_application_id === applicationId && row.leave_days !== null;
		const year = moved ? leaveYearOf(date) : Number(date.slice(0, 4));
		const days = row.leave_days ?? (status === 'HD' ? HALF_DAY : 1);
		perYear.set(year, (perYear.get(year) ?? 0) + days);
		charged += days;
	}
	const recorded = audit.balances.reduce((sum, { days }) => sum + days, 0);
	if (charged !== recorded) {
		throw new LeaveConflict(409, 'leave_balance_inconsistent', undefined, {
			leave_type_id: leaveTypeId,
			recorded_days: recorded,
			attendance_days: charged,
		});
	}
	return [...perYear].map(([year, days]) => ({
		leave_type_id: leaveTypeId,
		year,
		days,
	}));
}

export interface LeaveApplicationForReversal extends LeaveApplicationEmployeeFields {
	id: number;
	written_attendance: string | null;
}

/**
 * Reverse a previously applied approval using its versioned audit.
 *
 * The caller holds the shared Employee mutex. Version 3+ restores every field
 * it overwrote. Legacy v1/v2 audits can only safely delete rows they provably
 * created; overwritten rows are refused because their prior remarks/approval
 * metadata/leave days were never stored. A missing audit, an ownership
 * mismatch, or an underfilled balance ledger fails closed with 409. Returns
 * the touched dates for summary refresh.
 */
export async function revertApprovedLeave(
	db: PoolConnection,
	application: LeaveApplicationForReversal
): Promise<string[]> {
	const applicationId = integerOrNull(application.id);
	if (applicationId === null || applicationId <= 0) {
		throw new LeaveConflict(409, 'leave_application_invalid');
	}
	const employeeId = await resolveEmployeeId(db, application);
	const audit = parseAuditPayload(application.written_attendance);
	const legacy = audit.version < 3;
	const dates = audit.attendance.map((entry) => entry.date);
	const current = await loadAttendanceForDates(db, employeeId, dates);
	const marker = `Leave #${applicationId}`;

	if (legacy) {
		for (const entry of audit.attendance) {
			if (entry.prev_status !== null) {
				throw new LeaveConflict(409, 'leave_legacy_audit_unsafe', undefined, {
					date: entry.date,
				});
			}
		}
	}

	for (const entry of audit.attendance) {
		const row = current.get(entry.date);
		if (!row) {
			throw new LeaveConflict(
				409,
				'leave_attendance_reversal_missing',
				undefined,
				{ date: entry.date }
			);
		}
		const status = statusText(row.status);
		if (!status || REVERSAL_BLOCKED_STATUSES[status] === true) {
			throw new LeaveConflict(
				409,
				'leave_attendance_reversal_protected',
				undefined,
				{ date: entry.date, status: row.status }
			);
		}
		if (legacy) {
			const durableOwner = row.leave_application_id === applicationId;
			const markerProof =
				row.leave_application_id === null &&
				row.remarks !== null &&
				row.remarks.trim() === marker;
			if (!durableOwner && !markerProof) {
				throw new LeaveConflict(
					409,
					'leave_attendance_reversal_conflict',
					undefined,
					{ date: entry.date }
				);
			}
			if (APPLICATION_LEAVE_STATUSES[status] !== true) {
				throw new LeaveConflict(
					409,
					'leave_attendance_reversal_protected',
					undefined,
					{ date: entry.date, status: row.status }
				);
			}
			continue;
		}
		if (row.leave_application_id !== applicationId) {
			throw new LeaveConflict(
				409,
				'leave_attendance_reversal_conflict',
				undefined,
				{ date: entry.date }
			);
		}
		if (entry.previous !== null) {
			const previousStatus = statusText(entry.previous.status);
			const impossiblePrevious =
				(previousStatus !== 'WO' && previousStatus !== 'H') ||
				entry.previous.leave_application_id !== null ||
				entry.previous.sandwich_original_status !== null ||
				entry.previous.sandwich_leave_type_id !== null ||
				entry.previous.sandwich_balance_days !== null;
			if (impossiblePrevious) {
				throw new LeaveConflict(
					409,
					'leave_attendance_reversal_conflict',
					undefined,
					{ date: entry.date, reason: 'impossible_previous_row' }
				);
			}
		}
	}

	const balances = auditBalancesByLeaveYear(audit, current, applicationId);

	for (const entry of audit.attendance) {
		const row = current.get(entry.date);
		if (!row) continue;
		if (entry.previous === null) {
			const result = await mutate(
				db,
				sql`
					DELETE FROM employee_attendance
					WHERE id = ${row.id} AND employee_id = ${employeeId}
				`
			);
			if (result.affectedRows !== 1) {
				throw new LeaveConflict(
					409,
					'leave_attendance_reversal_conflict',
					undefined,
					{ date: entry.date }
				);
			}
			continue;
		}
		const previous = entry.previous;
		const result = await mutate(
			db,
			sql`
				UPDATE employee_attendance
				SET status = ${previous.status},
				    approved_by = ${previous.approved_by},
				    approved_at = ${previous.approved_at},
				    remarks = ${previous.remarks},
				    leave_application_id = ${previous.leave_application_id},
				    leave_days = ${previous.leave_days},
				    sandwich_original_status = ${previous.sandwich_original_status},
				    sandwich_leave_type_id = ${previous.sandwich_leave_type_id},
				    sandwich_balance_days = ${previous.sandwich_balance_days}
				WHERE id = ${row.id}
				  AND employee_id = ${employeeId}
				  AND leave_application_id = ${applicationId}
			`
		);
		if (result.affectedRows !== 1) {
			throw new LeaveConflict(
				409,
				'leave_attendance_reversal_conflict',
				undefined,
				{ date: entry.date }
			);
		}
	}

	await reverseLeaveBalances(db, employeeId, balances);
	return uniqueSorted(dates);
}
