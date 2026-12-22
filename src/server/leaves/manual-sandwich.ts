/**
 * Manual attendance Sandwich reconciliation.
 *
 * The attendance grid saves explicit Attendance Records. Bracketed Weekly Off
 * / Holiday rows become leave (`getSandwichConversions` is the only engine),
 * and the manual conversion is charged through the shared leave allocation
 * ledger. Unlike an approved application, the grid owns only the conversion:
 * the original off-day status and the exact debit are kept on the attendance
 * row so an edited bracket can reverse that specific charge without guessing.
 *
 * Caller contract: the caller holds the shared Employee mutex
 * (`lockLeaveEmployee`) in the current transaction, so these reads and writes
 * never run nested transactions.
 *
 * Reconcile reads neighbouring persisted dates (bounded to ±365 days around
 * the posted dates) but only evaluates leave/off runs touching the posted
 * dates or their immediate neighbours. Unrelated runs stay untouched.
 */
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { leaveYearOf } from '@/lib/leave-year';
import {
	getSandwichConversions,
	isSandwichLeaveStatus,
	isSandwichOffStatus,
} from '@/utils/sandwich';
import {
	allocateLeaveDates,
	reverseLeaveBalances,
	type LeaveBalanceDeduction,
} from '@/utils/leave-helpers';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LEGACY_MARKER_PATTERN = /^Leave\s+#(\d+)$/;
const NEIGHBOUR_DAYS = 365;

export interface SandwichChange {
	employee_id: number;
	attendance_date: string;
	from: string;
	to: string;
}

export interface ReconcileAttendanceSandwichOptions {
	/**
	 * Settle existing manual conversions only. Leave reversal uses this so a
	 * cancelled application cannot start a new cross-application charge before
	 * an attendance save decides the new brackets.
	 */
	existingOnly?: boolean;
}

export interface ReconcileAttendanceSandwichResult {
	converted: SandwichChange[];
	reversed: SandwichChange[];
	/** Dates whose stored status changed, for summary refresh. */
	touchedDates: string[];
}

type Row = Record<string, unknown>;

interface AttendanceRow extends Row {
	id: number;
	attendance_date: string;
	status: string | null;
	is_weekly_off: number | null;
	is_holiday: number | null;
	leave_application_id: number | null;
	leave_days: string | number | null;
	sandwich_original_status: string | null;
	sandwich_leave_type_id: number | null;
	sandwich_balance_days: string | number | null;
	remarks: string | null;
}

interface LeaveTypeRow {
	id: number;
	code: string;
	is_paid: boolean;
	requires_balance: boolean;
	default_annual_quota: number;
}

export class ManualSandwichError extends Error {
	readonly status = 409;

	constructor(message: string) {
		super(message);
		this.name = 'ManualSandwichError';
	}
}

function isRow(value: unknown): value is Row {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsOf(value: unknown): Row[] {
	if (Array.isArray(value)) {
		if (Array.isArray(value[0])) return value[0].filter(isRow);
		return value.filter(isRow);
	}
	if (value && typeof value === 'object' && 'rows' in value) {
		const rows = value.rows;
		return Array.isArray(rows) ? rows.filter(isRow) : [];
	}
	return [];
}

function legacyApplicationId(value: unknown): number | null {
	const match = LEGACY_MARKER_PATTERN.exec(String(value ?? '').trim());
	if (!match) return null;
	const id = Number(match[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isDateKey(value: string): boolean {
	if (!DATE_RE.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	return (
		!Number.isNaN(parsed.getTime()) &&
		parsed.toISOString().slice(0, 10) === value
	);
}

function addDays(date: string, days: number): string {
	const value = new Date(`${date}T00:00:00Z`);
	value.setUTCDate(value.getUTCDate() + days);
	return value.toISOString().slice(0, 10);
}

function dateOf(value: unknown): string {
	return String(value ?? '').slice(0, 10);
}

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function numeric(value: unknown): number {
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) ? n : 0;
}

function uniqueSortedDates(dates: readonly string[]): string[] {
	const set = new Set<string>();
	for (const raw of dates) {
		const date = String(raw ?? '').slice(0, 10);
		if (isDateKey(date)) set.add(date);
	}
	return [...set].sort();
}

function originalOffStatus(row: AttendanceRow): string {
	const stored = text(row.sandwich_original_status);
	return stored === 'WO' || stored === 'H' ? stored : '';
}

/**
 * Status used for bracket detection. A persisted manual conversion is
 * rebound to its original off-day status; a half-day leave becomes HD (a
 * non-bracketing break) even though its effective payroll status stays leave.
 */
function bracketStatus(row: AttendanceRow, strict = false): string {
	// A half-day leave (leave_days = 0.5) never brackets a Sandwich.
	if (numeric(row.leave_days) === 0.5) return 'HD';
	if (row.sandwich_leave_type_id != null) {
		const original = originalOffStatus(row);
		if (!original) {
			if (strict) {
				throw new ManualSandwichError(
					'Manual Sandwich provenance is incomplete; the attendance row cannot be reconciled safely.'
				);
			}
			// Grouping only: keep the effective status so an unrelated run is
			// not dragged into this save. An affected run fails closed below.
			return text(row.status);
		}
		return original;
	}
	return text(row.status);
}

async function execute(db: PoolConnection, query: SQL): Promise<Row[]> {
	const ddb = drizzle({ client: db });
	const result = (await ddb.execute(query)) as unknown;
	return rowsOf(result);
}

async function mutate(db: PoolConnection, query: SQL): Promise<number> {
	const ddb = drizzle({ client: db });
	const result = (await ddb.execute(query)) as unknown;
	if (Array.isArray(result) && result[0] && typeof result[0] === 'object') {
		const header = result[0];
		if ('affectedRows' in header) return Number(header.affectedRows) || 0;
	}
	return 0;
}

async function loadRange(
	db: PoolConnection,
	employeeId: number,
	from: string,
	to: string
): Promise<AttendanceRow[]> {
	const rows = await execute(
		db,
		sql`
			SELECT id, attendance_date, status, is_weekly_off, is_holiday,
			       leave_application_id, leave_days, sandwich_original_status,
			       sandwich_leave_type_id, sandwich_balance_days, remarks
			  FROM employee_attendance
			 WHERE employee_id = ${employeeId}
			   AND attendance_date BETWEEN ${from} AND ${to}
			 ORDER BY attendance_date ASC, id ASC
		`
	);
	return rows.map(
		(row) =>
			({
				...row,
				attendance_date: dateOf(row.attendance_date),
			}) as AttendanceRow
	);
}

/**
 * Dates carrying a legacy `Leave #N` marker whose application is still
 * approved for this Employee and covers the date. These rows are never
 * rewritten: the marker is the operator's clue for a failed legacy reversal.
 */
export async function approvedLegacyAttendanceDates(
	db: PoolConnection,
	employeeId: number,
	rows: readonly { attendance_date: unknown; remarks: unknown }[]
): Promise<Set<string>> {
	const protectedDates = new Set<string>();
	const markers: Array<{ applicationId: number; date: string }> = [];
	for (const row of rows) {
		const applicationId = legacyApplicationId(row.remarks);
		const date = dateOf(row.attendance_date);
		if (applicationId !== null && isDateKey(date)) {
			markers.push({ applicationId, date });
		}
	}
	if (markers.length === 0) return protectedDates;
	const idList = sql.join(
		[...new Set(markers.map((marker) => marker.applicationId))].map(
			(id) => sql`${id}`
		),
		sql`, `
	);
	const applications = await execute(
		db,
		sql`
			SELECT la.id, la.employee_id, la.start_date, la.end_date, la.status,
			       la.isDelete, u.employee_id AS linked_employee_id
			  FROM leave_applications la
			  LEFT JOIN users u ON u.id = la.user_id
			 WHERE la.id IN (${idList})
		`
	);
	const byId = new Map<number, Row>();
	for (const application of applications) {
		byId.set(Number(application.id), application);
	}
	for (const marker of markers) {
		const application = byId.get(marker.applicationId);
		if (!application) continue;
		if (
			String(application.status ?? '')
				.trim()
				.toLowerCase() !== 'approved'
		) {
			continue;
		}
		if (Number(application.isDelete) !== 0) continue;
		const start = dateOf(application.start_date);
		const end = dateOf(application.end_date);
		if (!start || !end || marker.date < start || marker.date > end) continue;
		const applicationEmployee =
			application.employee_id === null || application.employee_id === undefined
				? Number(application.linked_employee_id)
				: Number(application.employee_id);
		// A known employee must match. When the historical link is missing,
		// the marker still points at this approved application for this date,
		// so keep the clue rather than risk destroying it.
		const employeeKnown =
			application.employee_id !== null ||
			application.linked_employee_id !== null;
		if (employeeKnown && applicationEmployee !== employeeId) continue;
		protectedDates.add(marker.date);
	}
	return protectedDates;
}

/** Active leave types by code. The attendance grid charges through these too. */
export async function loadLeaveTypes(
	db: PoolConnection
): Promise<Map<string, LeaveTypeRow>> {
	const rows = await execute(
		db,
		sql`
			SELECT id, code, is_paid, requires_balance, default_annual_quota
			  FROM leave_types
			 WHERE isDelete = 0
		`
	);
	const byCode = new Map<string, LeaveTypeRow>();
	for (const row of rows) {
		const code = text(row.code);
		if (!code) continue;
		byCode.set(code, {
			id: Number(row.id),
			code,
			is_paid: Boolean(Number(row.is_paid)),
			requires_balance: Boolean(Number(row.requires_balance)),
			default_annual_quota: numeric(row.default_annual_quota),
		});
	}
	return byCode;
}

async function updateAttendanceStatus(
	db: PoolConnection,
	employeeId: number,
	date: string,
	status: string,
	provenance: {
		original: string;
		leaveTypeId: number;
		balanceDays: number;
	} | null
): Promise<boolean> {
	if (provenance) {
		const affected = await mutate(
			db,
			sql`
				UPDATE employee_attendance
				   SET status = ${status},
				       leave_days = 1,
				       sandwich_original_status = ${provenance.original},
				       sandwich_leave_type_id = ${provenance.leaveTypeId},
				       sandwich_balance_days = ${provenance.balanceDays}
				 WHERE employee_id = ${employeeId}
				   AND attendance_date = ${date}
				   AND leave_application_id IS NULL
				   AND sandwich_leave_type_id IS NULL
				   AND sandwich_original_status IS NULL
				   AND sandwich_balance_days IS NULL
			`
		);
		return affected === 1;
	}

	const affected = await mutate(
		db,
		sql`
			UPDATE employee_attendance
			   SET status = ${status},
			       leave_days = NULL,
			       sandwich_original_status = NULL,
			       sandwich_leave_type_id = NULL,
			       sandwich_balance_days = NULL
			 WHERE employee_id = ${employeeId}
			   AND attendance_date = ${date}
			   AND leave_application_id IS NULL
			   AND sandwich_leave_type_id IS NOT NULL
		`
	);
	return affected === 1;
}

async function reverseConversion(
	db: PoolConnection,
	employeeId: number,
	row: AttendanceRow
): Promise<SandwichChange | null> {
	const original = originalOffStatus(row);
	if (!original) {
		throw new ManualSandwichError(
			'Manual Sandwich provenance is incomplete; the attendance row cannot be reversed safely.'
		);
	}
	const leaveTypeId = Number(row.sandwich_leave_type_id);
	const year = leaveYearOf(row.attendance_date);
	const balanceDays = numeric(row.sandwich_balance_days);
	if (
		balanceDays > 0 &&
		(!Number.isSafeInteger(leaveTypeId) || leaveTypeId <= 0)
	) {
		throw new ManualSandwichError(
			'Manual Sandwich provenance has no valid leave type to reverse.'
		);
	}
	if (balanceDays > 0) {
		// The exact day count recorded when this conversion was created. The
		// shared ledger helper refuses to guess if the row is missing/underfilled.
		await reverseLeaveBalances(db, employeeId, [
			{
				leave_type_id: leaveTypeId,
				year,
				days: balanceDays,
			} satisfies LeaveBalanceDeduction,
		]);
	}
	const from = text(row.status);
	const updated = await updateAttendanceStatus(
		db,
		employeeId,
		row.attendance_date,
		original,
		null
	);
	if (!updated) {
		throw new ManualSandwichError(
			'The manual Sandwich conversion changed before it could be reversed.'
		);
	}
	return {
		employee_id: employeeId,
		attendance_date: row.attendance_date,
		from: from || original,
		to: original,
	};
}

async function applyConversion(
	db: PoolConnection,
	employeeId: number,
	row: AttendanceRow,
	type: LeaveTypeRow
): Promise<SandwichChange> {
	const original = text(row.status);
	if (original !== 'WO' && original !== 'H') {
		throw new ManualSandwichError(
			'Only a persisted Weekly Off or Holiday day can become a manual Sandwich.'
		);
	}
	const allocation = await allocateLeaveDates(
		db,
		employeeId,
		{
			leave_type_id: type.id,
			code: type.code,
			is_paid: type.is_paid,
			requires_balance: type.requires_balance,
			default_annual_quota: type.default_annual_quota,
		},
		[{ date: row.attendance_date, days: 1 }]
	);
	const day = allocation.days.find(
		(entry) => dateOf(entry.date) === row.attendance_date
	);
	if (!day) {
		throw new ManualSandwichError(
			'The leave allocation did not return the Sandwich date.'
		);
	}
	const balanceDays = Math.round(numeric(day.balanceDays) * 2) / 2;
	const status = text(day.status);
	if (!status || !isSandwichLeaveStatus(status)) {
		throw new ManualSandwichError(
			'The leave allocation returned an invalid Sandwich status.'
		);
	}
	const updated = await updateAttendanceStatus(
		db,
		employeeId,
		row.attendance_date,
		status,
		{
			original,
			leaveTypeId: type.id,
			balanceDays,
		}
	);
	if (!updated) {
		throw new ManualSandwichError(
			'The manual Sandwich conversion changed before it could be written.'
		);
	}
	return {
		employee_id: employeeId,
		attendance_date: row.attendance_date,
		from: original,
		to: status,
	};
}

/**
 * Reconcile the manual Sandwich conversions for one Employee over the given
 * posted dates.
 *
 * - Existing conversions whose bracket/type still matches are left untouched
 *   (their specific ledger debit is never charged twice).
 * - An edited bracket removes the stale conversion, reverses its exact debit,
 *   and restores the original WO/H status.
 * - A still-bracketed off-day gets one manual conversion charged through the
 *   shared allocation ledger. `existingOnly` suppresses this creation.
 */
export async function reconcileAttendanceSandwich(
	db: PoolConnection,
	employeeId: number,
	dates: readonly string[],
	options: ReconcileAttendanceSandwichOptions = {}
): Promise<ReconcileAttendanceSandwichResult> {
	const postedDates = uniqueSortedDates(dates);
	if (postedDates.length === 0) {
		return { converted: [], reversed: [], touchedDates: [] };
	}

	const rangeStart = addDays(postedDates[0], -NEIGHBOUR_DAYS);
	const rangeEnd = addDays(postedDates[postedDates.length - 1], NEIGHBOUR_DAYS);
	const rows = await loadRange(db, employeeId, rangeStart, rangeEnd);
	const rowByDate = new Map<string, AttendanceRow>();
	for (const row of rows) {
		if (!isDateKey(row.attendance_date)) continue;
		rowByDate.set(row.attendance_date, row);
	}
	const legacyProtected = await approvedLegacyAttendanceDates(
		db,
		employeeId,
		rows
	);

	// Consecutive leave/off runs touching a posted date or its immediate
	// neighbour are the only runs a save can affect.
	const nearPosted = new Set<string>();
	for (const date of postedDates) {
		nearPosted.add(addDays(date, -1));
		nearPosted.add(date);
		nearPosted.add(addDays(date, 1));
	}

	const sortedRows = [...rowByDate.values()].sort((a, b) =>
		a.attendance_date < b.attendance_date
			? -1
			: a.attendance_date > b.attendance_date
				? 1
				: 0
	);
	const affected = new Set<string>();
	let run: AttendanceRow[] = [];
	const flushRun = () => {
		if (run.length === 0) return;
		const touched = run.some((row) => nearPosted.has(row.attendance_date));
		if (touched) {
			for (const row of run) affected.add(row.attendance_date);
		}
		run = [];
	};
	let previousDate: string | null = null;
	for (const row of sortedRows) {
		const status = bracketStatus(row);
		const leaveOrOff =
			isSandwichLeaveStatus(status) || isSandwichOffStatus(status);
		const contiguous =
			previousDate !== null && addDays(previousDate, 1) === row.attendance_date;
		if (!leaveOrOff || !contiguous) flushRun();
		if (leaveOrOff) run.push(row);
		previousDate = row.attendance_date;
	}
	flushRun();

	// Only affected dates participate in bracket detection; the array keeps
	// calendar gaps so getSandwichConversions cannot join distant off runs.
	const statusByDate: Record<string, string> = {};
	for (const date of [...affected].sort()) {
		const row = rowByDate.get(date);
		if (row) statusByDate[date] = bracketStatus(row, true);
	}
	const expectedByDate = getSandwichConversions(statusByDate);
	const leaveTypes = await loadLeaveTypes(db);

	const result: ReconcileAttendanceSandwichResult = {
		converted: [],
		reversed: [],
		touchedDates: [],
	};
	const touched = new Set<string>();

	for (const date of [...affected].sort()) {
		const row = rowByDate.get(date);
		if (!row) continue;
		// Legacy marker rows stay readable even when they still look like a
		// plain WO/H day; converting them would destroy the ownership clue.
		if (legacyProtected.has(date)) continue;
		// A durable application id always wins, even if stray conversion
		// provenance is present: never move a balance or rewrite its row.
		if (row.leave_application_id != null) continue;
		const isDerived = row.sandwich_leave_type_id != null;
		const expectedCode = text(expectedByDate[date]);
		const expectedType = expectedCode
			? (leaveTypes.get(expectedCode) ?? null)
			: null;

		if (!isDerived) {
			if (options.existingOnly) continue;
			if (!expectedType) continue;
			const original = text(row.status);
			if (original !== 'WO' && original !== 'H') continue;
			const conversion = await applyConversion(
				db,
				employeeId,
				row,
				expectedType
			);
			result.converted.push(conversion);
			touched.add(date);
			continue;
		}

		// Persisted manual conversion: keep only the same converted leave type.
		if (
			expectedType &&
			Number(row.sandwich_leave_type_id) === expectedType.id
		) {
			continue;
		}
		const reversal = await reverseConversion(db, employeeId, row);
		if (reversal) {
			result.reversed.push(reversal);
			touched.add(date);
		}
		if (!expectedType || options.existingOnly) continue;

		// Row was restored above; re-read the original off status from the
		// provenance value we just wrote.
		const restored: AttendanceRow = {
			...row,
			status: reversal?.to ?? originalOffStatus(row),
			leave_days: null,
			sandwich_original_status: null,
			sandwich_leave_type_id: null,
			sandwich_balance_days: null,
		};
		const conversion = await applyConversion(
			db,
			employeeId,
			restored,
			expectedType
		);
		result.converted.push(conversion);
	}

	result.touchedDates = [...touched].sort();
	return result;
}
