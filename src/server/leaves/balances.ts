/**
 * Canonical Leave balance summary.
 *
 * The ledger (`employee_leaves`) is the recorded source. A linked, live
 * Employee sees every active Leave type: a type with a ledger row uses that
 * row; a quota-bearing type without one uses its configured annual quota, and
 * a non-quota type is an explicit zero. Balance is the sum of each type's
 * remaining days, so an overused type can never consume another type's
 * remaining allowance.
 *
 * An unlinked User has no Employee to read a ledger for. Nothing here
 * fabricates a quota for that case: callers get the typed
 * `employee_link_required` domain error instead.
 */
import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { istDate } from '@/lib/work-periods';

export type LeaveBalanceDb = Pool | PoolConnection;

type LeaveBalanceDrizzleDb = Pick<
	MySql2Database<Record<string, never>>,
	'execute'
>;

type Row = Record<string, unknown>;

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

/** The company (Asia/Kolkata) calendar year for an instant. */
export function currentLeaveBalanceYear(nowMs: number = Date.now()): number {
	const year = Number(istDate(nowMs).slice(0, 4));
	return Number.isInteger(year) ? year : new Date(nowMs).getUTCFullYear();
}

/**
 * Resolve the requested balance year, defaulting to the company IST year.
 * The accepted range stays the one the balances route always published.
 */
export function resolveLeaveBalanceYear(
	value: unknown,
	nowMs: number = Date.now()
): number {
	const year = Number(value);
	return Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR
		? year
		: currentLeaveBalanceYear(nowMs);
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

async function findLiveEmployeeId(
	db: LeaveBalanceDrizzleDb,
	userId: number
): Promise<number | null> {
	const rows = await execute(
		db,
		sql`
			SELECT e.id AS employee_id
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
	return Number.isSafeInteger(numericId) && numericId > 0 ? numericId : null;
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
 * Read one User's Leave balance summary for a year. The Employee link is
 * re-established from `users.employee_id` joined to a non-deleted Employee,
 * so a stale link is reported as missing rather than read.
 *
 * @throws {LeaveBalanceError} 409 `employee_link_required` when the User has
 *   no live Employee link.
 */
export async function getLeaveBalanceSummary(
	db: LeaveBalanceDb,
	userId: number,
	year: number = currentLeaveBalanceYear()
): Promise<LeaveBalanceSummary> {
	const ddb = drizzle({ client: db });
	const employeeId = await findLiveEmployeeId(ddb, userId);
	if (employeeId === null) {
		throw new LeaveBalanceError(
			409,
			'employee_link_required',
			'An active Employee link is required to view leave balances.'
		);
	}

	const resolvedYear = resolveLeaveBalanceYear(year);
	const types = await loadActiveLeaveTypes(ddb);
	const ledger = await loadLedger(ddb, employeeId, resolvedYear);

	const balances: LeaveTypeBalance[] = [];
	for (const type of types) {
		const typeId = Number(type.id);
		if (!Number.isSafeInteger(typeId) || typeId <= 0) continue;
		const requiresBalance = numberValue(type.requires_balance) === 1;
		const quota = round1(numberValue(type.quota));
		const row = ledger.get(typeId);
		const total = requiresBalance
			? round1(row ? numberValue(row.total_leaves) : quota)
			: 0;
		const used = requiresBalance
			? round1(row ? numberValue(row.used_leaves) : 0)
			: 0;
		balances.push({
			id: typeId,
			name: String(type.name ?? ''),
			code: String(type.code ?? ''),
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
