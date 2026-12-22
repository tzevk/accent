/**
 * Canonical Leave balance summary.
 *
 * The ledger (`employee_leaves`) is the recorded source, keyed by Leave Year
 * (April to March). A linked, live Employee sees Paid Leave and Earned Leave:
 * a type with a ledger row uses that row, and one without uses its configured
 * quota — 21 for Paid Leave, 0 for Earned Leave until an administrator adds
 * days. A mid-year joiner gets a share of the Paid Leave quota. Balance is the
 * sum of each type's remaining days, so an overused type can never consume
 * another type's remaining allowance.
 *
 * An unlinked User has no Employee to read a ledger for. Nothing here
 * fabricates a quota for that case: callers get the typed
 * `employee_link_required` domain error instead.
 */
import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { currentLeaveYear, paidLeaveForYear } from '@/lib/leave-year';

export type LeaveBalanceDb = Pool | PoolConnection;

type LeaveBalanceDrizzleDb = Pick<
	MySql2Database<Record<string, never>>,
	'execute'
>;

type Row = Record<string, unknown>;

/** Leave types an Employee can see and apply for: Paid and Earned Leave. */
export function isSelfServiceLeaveCode(code: unknown): boolean {
	return code === 'PL' || code === 'EL';
}

export type LeaveBalanceErrorCode = 'employee_link_required';

/** A domain failure the Leave balance routes map onto their HTTP status. */
export class LeaveBalanceError extends Error {
	readonly status: number;
	readonly code: LeaveBalanceErrorCode;

	constructor(status: number, code: LeaveBalanceErrorCode, message: string) {
		super(message);
		this.name = 'LeaveBalanceError';
		this.status = status;
		this.code = code;
	}
}

export interface LeaveTypeBalance {
	id: number;
	name: string;
	code: string;
	is_paid: boolean;
	requires_balance: boolean;
	quota: number;
	total: number;
	used: number;
	remaining: number;
}

export interface LeaveBalanceTotals {
	total: number;
	used: number;
	balance: number;
}

export interface LeaveBalanceSummary {
	year: number;
	types: LeaveTypeBalance[];
	totals: LeaveBalanceTotals;
}

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

/**
 * Resolve the requested Leave Year, defaulting to the current one.
 * The accepted range stays the one the balances route always published.
 */
export function resolveLeaveBalanceYear(
	value: unknown,
	nowMs: number = Date.now()
): number {
	const year = Number(value);
	return Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR
		? year
		: currentLeaveYear(nowMs);
}

function isRow(value: unknown): value is Row {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsOf(value: unknown): Row[] {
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

async function execute(db: LeaveBalanceDrizzleDb, query: SQL): Promise<Row[]> {
	const result = (await db.execute(query)) as unknown;
	return rowsOf(result);
}

function numberValue(value: unknown): number {
	if (value === null || value === undefined || value === '') return 0;
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : 0;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

async function findLiveEmployee(
	db: LeaveBalanceDrizzleDb,
	userId: number
): Promise<{ id: number; joiningDate: string | null } | null> {
	const rows = await execute(
		db,
		sql`
			SELECT e.id AS employee_id,
			       DATE_FORMAT(
			         COALESCE(e.joining_date, e.hire_date),
			         '%Y-%m-%d'
			       ) AS joining_date
			FROM users u
			INNER JOIN employees e
				ON e.id = u.employee_id
				AND e.isDelete = 0
			WHERE u.id = ${userId}
				AND u.isDelete = 0
			LIMIT 1
		`
	);
	const employeeId = rows[0]?.employee_id;
	if (employeeId === null || employeeId === undefined) return null;
	const numericId = Number(employeeId);
	if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;
	const joiningDate = rows[0]?.joining_date;
	return {
		id: numericId,
		joiningDate:
			joiningDate === null || joiningDate === undefined
				? null
				: String(joiningDate),
	};
}

async function loadActiveLeaveTypes(db: LeaveBalanceDrizzleDb): Promise<Row[]> {
	return execute(
		db,
		sql`
			SELECT id, name, code, is_paid,
			       default_annual_quota AS quota,
			       requires_balance
			FROM leave_types
			WHERE isDelete = 0
			ORDER BY id ASC
		`
	);
}

async function loadLedger(
	db: LeaveBalanceDrizzleDb,
	employeeId: number,
	year: number
): Promise<Map<number, Row>> {
	const rows = await execute(
		db,
		sql`
			SELECT leave_type_id, total_leaves, used_leaves
			FROM employee_leaves
			WHERE employee_id = ${employeeId}
				AND year = ${year}
		`
	);
	const byType = new Map<number, Row>();
	for (const row of rows) {
		const typeId = Number(row.leave_type_id);
		if (Number.isSafeInteger(typeId) && typeId > 0) byType.set(typeId, row);
	}
	return byType;
}

/**
 * Read one User's Leave balance summary for a Leave Year. The Employee link is
 * re-established from `users.employee_id` joined to a non-deleted Employee,
 * so a stale link is reported as missing rather than read.
 *
 * @throws {LeaveBalanceError} 409 `employee_link_required` when the User has
 *   no live Employee link.
 */
export async function getLeaveBalanceSummary(
	db: LeaveBalanceDb,
	userId: number,
	year: number = currentLeaveYear()
): Promise<LeaveBalanceSummary> {
	const ddb = drizzle({ client: db });
	const employee = await findLiveEmployee(ddb, userId);
	if (employee === null) {
		throw new LeaveBalanceError(
			409,
			'employee_link_required',
			'An active Employee link is required to view leave balances.'
		);
	}

	const resolvedYear = resolveLeaveBalanceYear(year);
	const types = await loadActiveLeaveTypes(ddb);
	const ledger = await loadLedger(ddb, employee.id, resolvedYear);

	const balances: LeaveTypeBalance[] = [];
	for (const type of types) {
		const typeId = Number(type.id);
		if (!Number.isSafeInteger(typeId) || typeId <= 0) continue;
		if (!isSelfServiceLeaveCode(type.code)) continue;
		const requiresBalance = numberValue(type.requires_balance) === 1;
		const code = String(type.code ?? '');
		const quota = round1(numberValue(type.quota));
		const row = ledger.get(typeId);
		const automaticTotal =
			code === 'PL'
				? round1(paidLeaveForYear(quota, employee.joiningDate, resolvedYear))
				: quota;
		const total = requiresBalance
			? round1(row ? numberValue(row.total_leaves) : automaticTotal)
			: 0;
		const used = requiresBalance
			? round1(row ? numberValue(row.used_leaves) : 0)
			: 0;
		balances.push({
			id: typeId,
			name: String(type.name ?? ''),
			code,
			is_paid: numberValue(type.is_paid) === 1,
			requires_balance: requiresBalance,
			quota,
			total,
			used,
			remaining: Math.max(0, round1(total - used)),
		});
	}

	const totals = balances.reduce<LeaveBalanceTotals>(
		(sum, balance) => ({
			total: round1(sum.total + balance.total),
			used: round1(sum.used + balance.used),
			balance: round1(sum.balance + balance.remaining),
		}),
		{ total: 0, used: 0, balance: 0 }
	);

	return { year: resolvedYear, types: balances, totals };
}
