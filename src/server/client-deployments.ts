/**
 * Client Deployments and Client-Confirmed Hours (#519, ADR 0041).
 *
 * One employee can have one client project per work month, in either pay
 * stream. A deployment covers a start month through an optional end month;
 * every work month inside it expects one monthly report. A report row is the
 * recorded client hours for that month: no row is a missing report, a row
 * without confirmation evidence is unconfirmed, and a row with confirmation
 * evidence is confirmed — including an explicit zero, which is stored and
 * returned as `0`, never as missing.
 *
 * ## Contract for payroll (#520) and billing (#521)
 *
 * `readClientDeploymentForMonth(executor, employeeId, month)` is the read
 * seam. It returns `null` when no deployment covers the month, otherwise the
 * deployment identity plus the report state (`missing` | `unconfirmed` |
 * `confirmed`), normalized hours (`null` only when missing; an explicit zero
 * stays `0`), and revision evidence: `report_id`, `revision` (alias
 * `version`), and `fingerprint` — a SHA-256 over the durable report keys,
 * hours, revision, entry actor and confirmation state/actor. The
 * `confirmed_at` *value* never enters it: a write stamps that timestamp
 * from JS while a read returns MariaDB's formatted rendering, and only the
 * presence of confirmation (and who confirmed) is identity. `revision`
 * increments on every hours edit, and editing hours clears
 * `confirmed_by`/`confirmed_at`. A caller pricing or closing a month
 * should snapshot `report_id`, `revision`, `fingerprint` and
 * `confirmed_at`; any later edit changes that evidence, which is how
 * stale drafts are detected (#520).
 *
 * ## Lock ordering (shared by entry, confirmation, payroll and billing)
 *
 * Every writer that touches deployments or reports acquires locks in this
 * order, inside its transaction — the same order Generate and Finalize use
 * (`payroll_runs` row, then Employees ascending, then stale checks):
 *
 * 0. the month's `payroll_runs` row (`SELECT ... FOR UPDATE`, when one
 *    exists; deployment creation locks every existing run in its range in
 *    ascending month order). A `finalized`/`paid` run refuses the write
 *    with 409 `payroll_run_locked`;
 * 0b. the `projects` row for the deployment's canonical project key
 *    (`SELECT ... FOR UPDATE` on the route-resolved key column, `id` by
 *    default). Billing close (#521) takes this same project lock before
 *    it writes its `client_billing_closes` row, so holding it serializes
 *    a #519 write against a billing close for that project;
 * 1. the `employees` row for the employee (`SELECT ... FOR UPDATE`) — this
 *    serializes all overlapping deployment/report writes for one employee,
 *    including the first deployment when no deployment row exists yet;
 * 2. the `client_deployments` rows, ordered by `id`, `FOR UPDATE`;
 * 3. the `client_deployment_reports` rows, ordered by `id`, `FOR UPDATE`.
 *    No writer may take the project lock after the employee lock: that
 *    would invert billing close's run -> project -> employee order.
 *
 * The first close freezes the shared hours, whichever side closes first
 * (ADR 0041): a finalized/paid run refuses with `payroll_run_locked`, and
 * a `client_billing_closes` row for the project/month refuses with 409
 * `billing_closed`. The billing-close check is a plain read of that table
 * over this module's executor (same transaction), taken while holding the
 * project and employee locks: billing close cannot commit while a writer
 * holds the project lock, and a close committed before the locks were
 * taken is visible to the plain read. No import of the billing module is
 * needed, which also keeps the dependency one-way (billing imports the
 * report-locking seam from here, not the reverse).
 *
 * After the employee lock, writers re-read the run status with a plain
 * (current) read and refuse again if it locked in between: Generate cannot
 * create a run a month never had, and Finalize cannot commit while this
 * writer holds the employee lock, so the recheck closes the missing-run
 * race without creating anchor run rows and without taking locks out of
 * order. The caller's transaction must run at READ COMMITTED (the salary
 * write isolation Generate/Finalize use) so those reads are current reads.
 * The run helpers are re-implemented locally over the caller's executor
 * rather than imported from the payroll-run HTTP helper, whose dependency
 * chain (draft loader) would cycle with #520's use of this module.
 *
 * Entry, HR-confirmation and creation writes below follow this order.
 * `lockClientDeploymentForMonth` exports it for payroll finalization
 * (#520): calling it inside Finalize's transaction is re-entrant on the run
 * lock Finalize already holds, and it does not refuse a billing-closed
 * month — payroll may finalize after billing, pricing the frozen hours.
 * `lockClientDeploymentReportsForProjectMonth` takes the run lock first
 * (without refusing a finalized run — billing may close after payroll),
 * then the project lock, for billing close (#521). Because the locks are
 * taken before the checks, an hours edit cannot slip between a close
 * check and the close write.
 *
 * Deployment creation also refuses when any month it would cover already
 * has a finalized/paid run or a closed billing month, so creation cannot
 * retroactively change a closed month's pay arrangement or billing.
 *
 * This module never reads or returns pay data: no wages, employee cost,
 * client rates or margin exist here. Those stay with payroll (#520) and
 * billing (#521).
 */

import { createHash } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import {
	date,
	decimal,
	index,
	int,
	mysqlTable,
	timestamp,
	tinyint,
	uniqueIndex,
} from 'drizzle-orm/mysql-core';

export class ClientDeploymentError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'ClientDeploymentError';
		this.status = status;
		this.code = code;
	}
}

/** Minimal executor surface shared by the pool helper and a transaction. */
export interface ClientDeploymentExecutor {
	query(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
	execute?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
}

type DbRow = Record<string, unknown>;

/**
 * Drizzle mapping for the two client-deployment tables. This is a partial
 * schema: the database is authored by the custom forward migration
 * (`drizzle/*_client_deployments`), not generated from this file. The tables
 * are defined here, beside their only writer module, rather than in a
 * separate `db-schema.ts`, because this module is their sole owner.
 */
export const clientDeployments = mysqlTable(
	'client_deployments',
	{
		id: int('id').primaryKey().autoincrement(),
		employeeId: int('employee_id').notNull(),
		/** Canonical numeric projects row key (see module header/migration). */
		projectId: int('project_id').notNull(),
		/** First deployment month, YYYY-MM-01. */
		startMonth: date('start_month', { mode: 'string' }).notNull(),
		/** Last deployment month, YYYY-MM-01; null means open-ended. */
		endMonth: date('end_month', { mode: 'string' }),
		createdBy: int('created_by').notNull(),
		isDelete: tinyint('isDelete').notNull().default(0),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [
		index('idx_client_deployments_employee').on(
			table.employeeId,
			table.startMonth,
			table.endMonth,
			table.isDelete
		),
		index('idx_client_deployments_project').on(table.projectId, table.isDelete),
	]
);

export const clientDeploymentReports = mysqlTable(
	'client_deployment_reports',
	{
		id: int('id').primaryKey().autoincrement(),
		deploymentId: int('deployment_id').notNull(),
		employeeId: int('employee_id').notNull(),
		projectId: int('project_id').notNull(),
		workYear: int('work_year').notNull(),
		workMonth: int('work_month').notNull(),
		/** Work month, YYYY-MM-01 — the same month payroll_slips.month uses. */
		month: date('month', { mode: 'string' }).notNull(),
		/** Client hours; an explicit 0 is a recorded zero, never missing. */
		hours: decimal('hours', { precision: 12, scale: 2 }).notNull(),
		/** Increments on every hours edit; edits clear confirmation evidence. */
		revision: int('revision').notNull().default(1),
		enteredBy: int('entered_by').notNull(),
		enteredAt: timestamp('entered_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		confirmedBy: int('confirmed_by'),
		confirmedAt: timestamp('confirmed_at', { mode: 'string' }),
		isDelete: tinyint('isDelete').notNull().default(0),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [
		uniqueIndex('uk_client_report_deployment_month').on(
			table.deploymentId,
			table.workYear,
			table.workMonth,
			table.isDelete
		),
		uniqueIndex('uk_client_report_employee_month').on(
			table.employeeId,
			table.workYear,
			table.workMonth,
			table.isDelete
		),
		index('idx_client_reports_project_month').on(
			table.projectId,
			table.workYear,
			table.workMonth
		),
	]
);

export type ClientDeploymentReportState =
	| 'missing'
	| 'unconfirmed'
	| 'confirmed';

export interface ClientDeploymentMonth {
	employee_id: number;
	project_id: number;
	deployment_id: number;
	start_month: string;
	end_month: string | null;
	work_year: number;
	work_month: number;
	month_key: string;
	state: ClientDeploymentReportState;
	/** Normalized hours: null only when missing; explicit zero stays 0. */
	hours: number | null;
	explicit_zero: boolean;
	report_id: number | null;
	/** Revision evidence: increments on every hours edit. */
	revision: number | null;
	/** Alias of `revision`, kept for callers that snapshot a version. */
	version: number | null;
	/** SHA-256 evidence fingerprint of the report row; null when missing. */
	fingerprint: string | null;
	entered_by: number | null;
	entered_at: string | null;
	confirmed_by: number | null;
	confirmed_at: string | null;
	updated_at: string | null;
}

export interface ClientDeploymentReport {
	report_id: number;
	deployment_id: number;
	employee_id: number;
	project_id: number;
	work_year: number;
	work_month: number;
	month_key: string;
	month_date: string;
	hours: number;
	explicit_zero: boolean;
	state: Exclude<ClientDeploymentReportState, 'missing'>;
	revision: number;
	version: number;
	/**
	 * SHA-256 over the durable report keys, hours, revision, entry actor
	 * and confirmation state/actor (never the `confirmed_at` value).
	 */
	fingerprint: string;
	entered_by: number;
	entered_at: string | null;
	confirmed_by: number | null;
	confirmed_at: string | null;
	updated_at: string | null;
}

export interface ClientDeploymentSummary {
	deployment_id: number;
	employee_id: number;
	employee_code: string | null;
	employee_name: string | null;
	project_id: number;
	start_month: string;
	end_month: string | null;
	reports: ClientDeploymentReport[];
	expected_months: ClientDeploymentMonth[];
}

export interface ParsedClientDeploymentMonth {
	year: number;
	month: number;
	key: string;
	date: string;
}

const MONTH_PATTERN = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;
const HOURS_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/;
const MAX_MONTHS_PER_DEPLOYMENT = 600;
const MAX_HOURS_PER_MONTH = 744;
const OPEN_END_DATE = '9999-12-01';

export function parseClientDeploymentMonth(
	input: unknown
): ParsedClientDeploymentMonth | null {
	if (typeof input !== 'string') return null;
	const match = MONTH_PATTERN.exec(input.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = match[3];
	if (day !== undefined && day !== '01') return null;
	if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
	const key = `${year}-${String(month).padStart(2, '0')}`;
	return { year, month, key, date: `${key}-01` };
}

/**
 * Normalize client hours to a decimal string, or null when the value is not
 * an explicit, in-range hour count. Empty, null and non-numeric values are
 * invalid (missing is the absence of a report row, never a silent zero);
 * `0` and `'0.00'` are explicit zeros and normalize to `'0.00'`.
 */
export function normalizeClientHours(input: unknown): string | null {
	let text: string;
	if (typeof input === 'number') {
		if (!Number.isFinite(input)) return null;
		text = String(input);
	} else if (typeof input === 'string') {
		text = input.trim();
	} else {
		return null;
	}
	const match = HOURS_PATTERN.exec(text);
	if (!match) return null;
	const value = Number(text);
	if (!Number.isFinite(value) || value < 0 || value > MAX_HOURS_PER_MONTH) {
		return null;
	}
	const whole = match[1].replace(/^0+(?=\d)/, '');
	const fraction = (match[2] ?? '').padEnd(2, '0');
	return `${whole}.${fraction}`;
}

function monthKeyOf(dateText: string): string {
	return dateText.slice(0, 7);
}

function monthIndex(key: string): number {
	const [year, month] = key.split('-').map(Number);
	return year * 12 + (month - 1);
}

function monthKeyFromIndex(index: number): string {
	const year = Math.floor(index / 12);
	const month = (index % 12) + 1;
	return `${year}-${String(month).padStart(2, '0')}`;
}

function currentMonthKey(): string {
	const now = new Date();
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Inclusive YYYY-MM keys from start through end (bounded, defensive). */
export function clientMonthKeysBetween(
	startKey: string,
	endKey: string
): string[] {
	const start = monthIndex(startKey);
	const end = monthIndex(endKey);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
		return [];
	}
	const count = Math.min(end - start + 1, MAX_MONTHS_PER_DEPLOYMENT);
	return Array.from({ length: count }, (_, i) => monthKeyFromIndex(start + i));
}

function rowText(row: DbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value);
}

function rowTimestamp(row: DbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) return value.toISOString();
	return String(value);
}

function rowNumber(row: DbRow, key: string): number {
	const value = row[key];
	const num = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(num) ? num : 0;
}

async function runRows(
	executor: ClientDeploymentExecutor,
	sqlText: string,
	params: unknown[]
): Promise<DbRow[]> {
	const run = executor.query ?? executor.execute;
	if (!run)
		throw new ClientDeploymentError(
			500,
			'executor_unavailable',
			'A database executor is required'
		);
	const [rows] = await run.call(executor, sqlText, params);
	return Array.isArray(rows) ? (rows as DbRow[]) : [];
}

function drizzleDb(executor: ClientDeploymentExecutor) {
	return drizzle({ client: executor as unknown as PoolConnection });
}

function requirePositiveId(value: number, field: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new ClientDeploymentError(
			400,
			'invalid_input',
			`${field} must be a positive integer`
		);
	}
	return value;
}

function requireMonth(input: string): ParsedClientDeploymentMonth {
	const parsed = parseClientDeploymentMonth(input);
	if (!parsed) {
		throw new ClientDeploymentError(
			400,
			'invalid_month',
			'month must be a YYYY-MM month'
		);
	}
	return parsed;
}

interface DeploymentRow {
	id: number;
	employeeId: number;
	projectId: number;
	startMonthDate: string;
	endMonthDate: string | null;
	createdBy: number;
}

function deploymentFromRow(row: DbRow): DeploymentRow {
	return {
		id: rowNumber(row, 'id'),
		employeeId: rowNumber(row, 'employee_id'),
		projectId: rowNumber(row, 'project_id'),
		startMonthDate: rowText(row, 'start_month') ?? '',
		endMonthDate: rowText(row, 'end_month'),
		createdBy: rowNumber(row, 'created_by'),
	};
}

export interface ClientDeploymentFingerprintInput {
	deployment_id: number;
	employee_id: number;
	project_id: number;
	month_key: string;
	hours: number | string;
	revision: number;
	confirmed_by: number | null;
	/**
	 * Confirmation timestamp, if any. Only its presence enters the
	 * fingerprint (as confirmation state); the value never does — see
	 * `clientDeploymentFingerprint`. Optional so callers holding only the
	 * durable state/actor need not invent a timestamp rendering.
	 */
	confirmed_at?: string | null;
	entered_by: number;
}

/**
 * SHA-256 evidence fingerprint for #520 stale checks: durable report keys,
 * month, normalized hours, revision, entry actor and confirmation
 * state/actor. The `confirmed_at` value is deliberately excluded: writes
 * stamp it from JS (ISO-8601, millisecond precision) while reads return
 * MariaDB's formatted, precision-normalized rendering, so hashing either
 * string would fork the identity of the same persisted report between the
 * POST response and an immediate GET — and between a write response and
 * any snapshot (payroll's, billing's) derived from a read. Payroll
 * snapshots this (with report_id/revision/confirmed_at) on a draft; any
 * later hours edit changes it, and a confirmation (state or actor)
 * changes it too.
 */
export function clientDeploymentFingerprint(
	input: ClientDeploymentFingerprintInput
): string {
	const hoursValue = Number(input.hours);
	const hours = Number.isFinite(hoursValue)
		? hoursValue.toFixed(2)
		: String(input.hours);
	const confirmationState = input.confirmed_at ? 'confirmed' : 'unconfirmed';
	const canonical = [
		input.deployment_id,
		input.employee_id,
		input.project_id,
		input.month_key,
		hours,
		input.revision,
		input.confirmed_by ?? '',
		confirmationState,
		input.entered_by,
	].join('|');
	return createHash('sha256').update(canonical).digest('hex');
}

function reportFromRow(row: DbRow): ClientDeploymentReport {
	const year = rowNumber(row, 'work_year');
	const month = rowNumber(row, 'work_month');
	const hours = rowNumber(row, 'hours');
	const revision = rowNumber(row, 'revision');
	const confirmedAt = rowTimestamp(row, 'confirmed_at');
	const enteredBy = rowNumber(row, 'entered_by');
	const confirmedBy =
		row['confirmed_by'] === null || row['confirmed_by'] === undefined
			? null
			: rowNumber(row, 'confirmed_by');
	const monthKey = `${year}-${String(month).padStart(2, '0')}`;
	return {
		report_id: rowNumber(row, 'id'),
		deployment_id: rowNumber(row, 'deployment_id'),
		employee_id: rowNumber(row, 'employee_id'),
		project_id: rowNumber(row, 'project_id'),
		work_year: year,
		work_month: month,
		month_key: monthKey,
		month_date: rowText(row, 'month') ?? '',
		hours,
		explicit_zero: hours === 0,
		state: confirmedAt ? 'confirmed' : 'unconfirmed',
		revision,
		version: revision,
		fingerprint: clientDeploymentFingerprint({
			deployment_id: rowNumber(row, 'deployment_id'),
			employee_id: rowNumber(row, 'employee_id'),
			project_id: rowNumber(row, 'project_id'),
			month_key: monthKey,
			hours,
			revision,
			confirmed_by: confirmedBy,
			confirmed_at: confirmedAt,
			entered_by: enteredBy,
		}),
		entered_by: enteredBy,
		entered_at: rowTimestamp(row, 'entered_at'),
		confirmed_by: confirmedBy,
		confirmed_at: confirmedAt,
		updated_at: rowTimestamp(row, 'updated_at'),
	};
}

function monthView(
	deployment: DeploymentRow,
	parsed: ParsedClientDeploymentMonth,
	report: ClientDeploymentReport | null
): ClientDeploymentMonth {
	return {
		employee_id: deployment.employeeId,
		project_id: deployment.projectId,
		deployment_id: deployment.id,
		start_month: monthKeyOf(deployment.startMonthDate),
		end_month: deployment.endMonthDate
			? monthKeyOf(deployment.endMonthDate)
			: null,
		work_year: parsed.year,
		work_month: parsed.month,
		month_key: parsed.key,
		state: report ? report.state : 'missing',
		hours: report ? report.hours : null,
		explicit_zero: report ? report.explicit_zero : false,
		report_id: report ? report.report_id : null,
		revision: report ? report.revision : null,
		version: report ? report.revision : null,
		fingerprint: report ? report.fingerprint : null,
		entered_by: report ? report.entered_by : null,
		entered_at: report ? report.entered_at : null,
		confirmed_by: report ? report.confirmed_by : null,
		confirmed_at: report ? report.confirmed_at : null,
		updated_at: report ? report.updated_at : null,
	};
}

const DEPLOYMENT_COLUMNS = `id, employee_id, project_id,
       DATE_FORMAT(start_month, '%Y-%m-%d') AS start_month,
       DATE_FORMAT(end_month, '%Y-%m-%d') AS end_month,
       created_by`;

/** Lock step 1: the employee row. Serializes writes for one employee. */
async function lockEmployee(
	executor: ClientDeploymentExecutor,
	employeeId: number
): Promise<void> {
	const rows = await runRows(
		executor,
		`SELECT id FROM employees WHERE id = ? AND isDelete = 0 FOR UPDATE`,
		[employeeId]
	);
	if (rows.length === 0) {
		throw new ClientDeploymentError(
			404,
			'employee_not_found',
			'Employee not found'
		);
	}
}

/** Lock step 2: every deployment of the employee, in id order. */
async function lockDeploymentsForEmployee(
	executor: ClientDeploymentExecutor,
	employeeId: number
): Promise<DeploymentRow[]> {
	const rows = await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE employee_id = ? AND isDelete = 0
		 ORDER BY id FOR UPDATE`,
		[employeeId]
	);
	return rows.map(deploymentFromRow);
}

async function lockDeploymentById(
	executor: ClientDeploymentExecutor,
	deploymentId: number
): Promise<DeploymentRow | null> {
	const rows = await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE id = ? AND isDelete = 0 FOR UPDATE`,
		[deploymentId]
	);
	return rows[0] ? deploymentFromRow(rows[0]) : null;
}

/** Lock step 3: the deployment's report for one work month. */
async function lockReportForMonth(
	executor: ClientDeploymentExecutor,
	deploymentId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<ClientDeploymentReport | null> {
	const rows = await runRows(
		executor,
		`SELECT id, deployment_id, employee_id, project_id,
		        work_year, work_month,
		        DATE_FORMAT(month, '%Y-%m-%d') AS month,
		        hours, revision, entered_by, entered_at,
		        confirmed_by, confirmed_at, updated_at
		 FROM client_deployment_reports
		 WHERE deployment_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 FOR UPDATE`,
		[deploymentId, parsed.year, parsed.month]
	);
	return rows[0] ? reportFromRow(rows[0]) : null;
}

interface PayrollRunRow {
	id: number;
	month: number;
	year: number;
	status: string;
}

function payrollRunFromRow(row: DbRow): PayrollRunRow {
	return {
		id: rowNumber(row, 'id'),
		month: rowNumber(row, 'month'),
		year: rowNumber(row, 'year'),
		status: rowText(row, 'status') ?? '',
	};
}

function isLockedPayrollRunStatus(status: string): boolean {
	return status === 'finalized' || status === 'paid';
}

function payrollRunLockedError(monthKey: string): ClientDeploymentError {
	return new ClientDeploymentError(
		409,
		'payroll_run_locked',
		`The Payroll Run for ${monthKey} is locked — client hours for that month cannot be changed.`
	);
}

/**
 * The month's Payroll Run row, mirroring `findPayrollRun` in the payroll-run
 * HTTP helper (same columns/predicate, `run_number = 1`) but over this
 * module's executor so no import cycle forms with the draft loader.
 */
async function readPayrollRunForMonth(
	executor: ClientDeploymentExecutor,
	parsed: ParsedClientDeploymentMonth,
	forUpdate: boolean
): Promise<PayrollRunRow | null> {
	const rows = await runRows(
		executor,
		`SELECT id, month, year, run_number, status
		 FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
		[parsed.month, parsed.year]
	);
	return rows[0] ? payrollRunFromRow(rows[0]) : null;
}

/** Lock step 0 for one month; refuses a finalized/paid run. */
async function lockPayrollRunForMonth(
	executor: ClientDeploymentExecutor,
	parsed: ParsedClientDeploymentMonth
): Promise<void> {
	const run = await readPayrollRunForMonth(executor, parsed, true);
	if (run && isLockedPayrollRunStatus(run.status)) {
		throw payrollRunLockedError(parsed.key);
	}
}

/**
 * Plain re-read under the employee lock (see module header): refuses when
 * the month's run locked after the first lock attempt. No lock is taken
 * here, so writer order stays run -> employee -> deployments -> reports.
 */
async function assertPayrollRunStillOpen(
	executor: ClientDeploymentExecutor,
	parsed: ParsedClientDeploymentMonth
): Promise<void> {
	const run = await readPayrollRunForMonth(executor, parsed, false);
	if (run && isLockedPayrollRunStatus(run.status)) {
		throw payrollRunLockedError(parsed.key);
	}
}

function payrollRunRangeParams(
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null
): [number, number] {
	return [
		start.year * 100 + start.month,
		end ? end.year * 100 + end.month : 999912,
	];
}

async function readPayrollRunsInRange(
	executor: ClientDeploymentExecutor,
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null,
	forUpdate: boolean
): Promise<PayrollRunRow[]> {
	const rows = await runRows(
		executor,
		`SELECT id, month, year, run_number, status
		 FROM payroll_runs
		 WHERE ((year * 100) + month) BETWEEN ? AND ?
		 ORDER BY year ASC, month ASC${forUpdate ? ' FOR UPDATE' : ''}`,
		payrollRunRangeParams(start, end)
	);
	return rows.map(payrollRunFromRow);
}

function throwIfLockedRunInRange(runs: PayrollRunRow[]): void {
	const locked = runs.find((run) => isLockedPayrollRunStatus(run.status));
	if (locked) {
		throw payrollRunLockedError(
			`${locked.year}-${String(locked.month).padStart(2, '0')}`
		);
	}
}

/** Creation step 0: lock existing runs across the range, ascending. */
async function lockPayrollRunsInRange(
	executor: ClientDeploymentExecutor,
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null
): Promise<void> {
	throwIfLockedRunInRange(
		await readPayrollRunsInRange(executor, start, end, true)
	);
}

/** Creation recheck under the employee lock; see module header. */
async function assertNoLockedPayrollRunsInRange(
	executor: ClientDeploymentExecutor,
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null
): Promise<void> {
	throwIfLockedRunInRange(
		await readPayrollRunsInRange(executor, start, end, false)
	);
}

function billingClosedError(monthKey: string): ClientDeploymentError {
	return new ClientDeploymentError(
		409,
		'billing_closed',
		`Client billing for ${monthKey} is already closed — this change cannot affect that month.`
	);
}

/**
 * Lock step 0b: the `projects` row for the canonical project key, locked
 * `FOR UPDATE` on the route-resolved key column (`id` by default, matching
 * the deployments route's `projectKey()` preference and billing close's
 * project lock). Taken after the Payroll Run lock(s) and before the
 * employee lock. A missing or deleted row is a 404, the same refusal the
 * creation existence check made before this lock existed.
 *
 * The selected column is the schema-resolved key itself (`${column} AS
 * id`): the baseline projects layout has `project_id` and no `id` column,
 * so selecting `id` unconditionally would fail there even when the lock
 * key is `project_id`.
 */
async function lockProjectRow(
	executor: ClientDeploymentExecutor,
	projectId: number,
	keyColumn: 'id' | 'project_id' = 'id'
): Promise<void> {
	const column = keyColumn === 'project_id' ? 'project_id' : 'id';
	const rows = await runRows(
		executor,
		`SELECT ${column} AS id FROM projects WHERE ${column} = ? AND isDelete = 0 FOR UPDATE`,
		[projectId]
	);
	if (rows.length === 0) {
		throw new ClientDeploymentError(
			404,
			'project_not_found',
			'Project not found'
		);
	}
}

/**
 * Whether billing already closed this project/month (#521). Plain read over
 * the caller's executor — no import of the billing module, so no cycle:
 * billing close imports locking seams from here, this module reads its
 * close table directly. Callers hold the project lock (step 0b), under
 * which a concurrent close cannot commit, so a plain read is decisive.
 */
async function hasBillingClose(
	executor: ClientDeploymentExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<boolean> {
	const rows = await runRows(
		executor,
		`SELECT id FROM client_billing_closes
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 LIMIT 1`,
		[projectId, parsed.year, parsed.month]
	);
	return rows.length > 0;
}

/** Refuse a write into a billing-closed month; see module header. */
async function assertBillingOpen(
	executor: ClientDeploymentExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<void> {
	if (await hasBillingClose(executor, projectId, parsed)) {
		throw billingClosedError(parsed.key);
	}
}

/** First billing-closed month in a range, as a YYYY-MM key, or null. */
async function firstClosedBillingMonthInRange(
	executor: ClientDeploymentExecutor,
	projectId: number,
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null
): Promise<string | null> {
	const [startNum, endNum] = payrollRunRangeParams(start, end);
	const rows = await runRows(
		executor,
		`SELECT work_year, work_month FROM client_billing_closes
		 WHERE project_id = ? AND isDelete = 0
		   AND ((work_year * 100) + work_month) BETWEEN ? AND ?
		 ORDER BY work_year ASC, work_month ASC LIMIT 1`,
		[projectId, startNum, endNum]
	);
	if (!rows[0]) return null;
	const year = rowNumber(rows[0], 'work_year');
	const month = rowNumber(rows[0], 'work_month');
	return `${year}-${String(month).padStart(2, '0')}`;
}

/** Refuse creation spanning an already billing-closed month. */
async function assertNoClosedBillingInRange(
	executor: ClientDeploymentExecutor,
	projectId: number,
	start: ParsedClientDeploymentMonth,
	end: ParsedClientDeploymentMonth | null
): Promise<void> {
	const closedKey = await firstClosedBillingMonthInRange(
		executor,
		projectId,
		start,
		end
	);
	if (closedKey !== null) {
		throw billingClosedError(closedKey);
	}
}

function deploymentCoversMonth(
	deployment: DeploymentRow,
	parsed: ParsedClientDeploymentMonth
): boolean {
	return (
		deployment.startMonthDate <= parsed.date &&
		(deployment.endMonthDate === null || parsed.date <= deployment.endMonthDate)
	);
}

function rangesOverlap(
	aStart: string,
	aEnd: string | null,
	bStart: string,
	bEnd: string | null
): boolean {
	const aLast = aEnd ?? OPEN_END_DATE;
	const bLast = bEnd ?? OPEN_END_DATE;
	return aStart <= bLast && bStart <= aLast;
}

async function findDeploymentEmployeeId(
	executor: ClientDeploymentExecutor,
	deploymentId: number
): Promise<{ employeeId: number; projectId: number } | null> {
	// Discovery read only: locates the employee whose row is lock step 1.
	// The authoritative deployment read is the FOR UPDATE read after it.
	const rows = await runRows(
		executor,
		`SELECT employee_id, project_id FROM client_deployments
		 WHERE id = ? AND isDelete = 0 LIMIT 1`,
		[deploymentId]
	);
	if (!rows[0]) return null;
	return {
		employeeId: rowNumber(rows[0], 'employee_id'),
		projectId: rowNumber(rows[0], 'project_id'),
	};
}

async function lockDeploymentForWrite(
	executor: ClientDeploymentExecutor,
	input: {
		deploymentId: number;
		expectedProjectId?: number;
		/** Auth-resolved projects key column for the project lock. */
		projectKeyColumn?: 'id' | 'project_id';
	}
): Promise<DeploymentRow> {
	const deploymentId = requirePositiveId(input.deploymentId, 'deployment_id');
	const discovered = await findDeploymentEmployeeId(executor, deploymentId);
	if (!discovered) {
		throw new ClientDeploymentError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}
	if (
		input.expectedProjectId !== undefined &&
		discovered.projectId !== input.expectedProjectId
	) {
		throw new ClientDeploymentError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}
	// Lock step 0b: the project row, after the run lock the caller took and
	// before the employee lock (billing close order). The discovery read
	// above is lock-free; authoritative reads follow under the locks. The
	// key column is the auth-resolved identity the caller holds; default
	// `id` matches the route's preference when it does not pass one.
	await lockProjectRow(
		executor,
		discovered.projectId,
		input.projectKeyColumn ?? 'id'
	);
	await lockEmployee(executor, discovered.employeeId);
	const deployment = await lockDeploymentById(executor, deploymentId);
	if (!deployment || deployment.employeeId !== discovered.employeeId) {
		throw new ClientDeploymentError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}
	if (
		input.expectedProjectId !== undefined &&
		deployment.projectId !== input.expectedProjectId
	) {
		throw new ClientDeploymentError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}
	return deployment;
}

function nowTimestamp(): string {
	return new Date().toISOString();
}

/**
 * The contract read for payroll (#520) and billing (#521): the deployment
 * covering one employee/month, or null when none does. `month` accepts
 * `YYYY-MM` (the API/UI form) and `YYYY-MM-01` (the payroll-slip form).
 * This is a plain read; closing callers that must freeze the result should
 * use `lockClientDeploymentForMonth` inside their transaction instead.
 */
export async function readClientDeploymentForMonth(
	executor: ClientDeploymentExecutor,
	employeeId: number,
	month: string
): Promise<ClientDeploymentMonth | null> {
	const employee = requirePositiveId(employeeId, 'employee_id');
	const parsed = requireMonth(month);
	const rows = await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE employee_id = ? AND isDelete = 0
		   AND start_month <= ? AND (end_month IS NULL OR end_month >= ?)
		 ORDER BY id LIMIT 1`,
		[employee, parsed.date, parsed.date]
	);
	if (!rows[0]) return null;
	const deployment = deploymentFromRow(rows[0]);
	const reportRows = await runRows(
		executor,
		`SELECT id, deployment_id, employee_id, project_id,
		        work_year, work_month,
		        DATE_FORMAT(month, '%Y-%m-%d') AS month,
		        hours, revision, entered_by, entered_at,
		        confirmed_by, confirmed_at, updated_at
		 FROM client_deployment_reports
		 WHERE deployment_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 LIMIT 1`,
		[deployment.id, parsed.year, parsed.month]
	);
	return monthView(
		deployment,
		parsed,
		reportRows[0] ? reportFromRow(reportRows[0]) : null
	);
}

/**
 * Locking variant of the contract read, exported for payroll finalization
 * (#520). Takes lock steps 0–3 in order inside the caller's transaction
 * (step 0 is re-entrant when Finalize already holds the run lock), then
 * returns the same view as `readClientDeploymentForMonth` — or null when
 * no deployment covers the month; the employee lock is still held until
 * the caller ends its transaction, which keeps concurrent entry writes
 * for that employee out. Refuses a finalized/paid run with 409
 * `payroll_run_locked`.
 */
export async function lockClientDeploymentForMonth(
	executor: ClientDeploymentExecutor,
	employeeId: number,
	month: string
): Promise<ClientDeploymentMonth | null> {
	const employee = requirePositiveId(employeeId, 'employee_id');
	const parsed = requireMonth(month);
	await lockPayrollRunForMonth(executor, parsed);
	await lockEmployee(executor, employee);
	await assertPayrollRunStillOpen(executor, parsed);
	const deployments = await lockDeploymentsForEmployee(executor, employee);
	const deployment =
		deployments.find((candidate) => deploymentCoversMonth(candidate, parsed)) ??
		null;
	if (!deployment) return null;
	const report = await lockReportForMonth(executor, deployment.id, parsed);
	return monthView(deployment, parsed, report);
}

/**
 * Lock every report for one project/month, in the shared lock order, for
 * billing close (#521). The month's Payroll Run row is locked first (when
 * one exists, without refusing a finalized run — billing may close after
 * payroll finalization), then the project row (step 0b; re-entrant when
 * the caller already holds billing close's project lock), then employee
 * rows (in employee id order), then deployments (id order), then reports
 * (id order), so a billing close and a payroll finalization for the same
 * hours contend on the same first lock. Returns the locked report views
 * (possibly empty). Employee discovery here is report-based; billing
 * close additionally locks employees of covering deployments without a
 * report row in its own module.
 */
export async function lockClientDeploymentReportsForProjectMonth(
	executor: ClientDeploymentExecutor,
	projectId: number,
	year: number,
	monthNumber: number,
	options?: { projectKeyColumn?: 'id' | 'project_id' }
): Promise<ClientDeploymentReport[]> {
	const project = requirePositiveId(projectId, 'project_id');
	if (
		!Number.isInteger(year) ||
		year < 2000 ||
		year > 2100 ||
		!Number.isInteger(monthNumber) ||
		monthNumber < 1 ||
		monthNumber > 12
	) {
		throw new ClientDeploymentError(
			400,
			'invalid_month',
			'year/month must name a valid work month'
		);
	}
	const discovered = await runRows(
		executor,
		`SELECT DISTINCT employee_id FROM client_deployment_reports
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 ORDER BY employee_id`,
		[project, year, monthNumber]
	);
	const parsed = parseClientDeploymentMonth(
		`${year}-${String(monthNumber).padStart(2, '0')}`
	);
	if (parsed) {
		// Step 0 without the refusal: billing shares the run lock order but
		// may close after payroll has finalized.
		await readPayrollRunForMonth(executor, parsed, true);
	}
	// Step 0b: the project row, before any employee lock.
	await lockProjectRow(executor, project, options?.projectKeyColumn ?? 'id');
	for (const row of discovered) {
		await lockEmployee(executor, rowNumber(row, 'employee_id'));
	}
	await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE project_id = ? AND isDelete = 0
		 ORDER BY id FOR UPDATE`,
		[project]
	);
	const reportRows = await runRows(
		executor,
		`SELECT id, deployment_id, employee_id, project_id,
		        work_year, work_month,
		        DATE_FORMAT(month, '%Y-%m-%d') AS month,
		        hours, revision, entered_by, entered_at,
		        confirmed_by, confirmed_at, updated_at
		 FROM client_deployment_reports
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 ORDER BY id FOR UPDATE`,
		[project, year, monthNumber]
	);
	return reportRows.map(reportFromRow);
}

export interface CreateClientDeploymentInput {
	employeeId: number;
	/** Canonical numeric projects row key, as resolved by the route. */
	projectId: number;
	/** Projects key column for the existence check; allowlisted. */
	projectKeyColumn?: 'id' | 'project_id';
	startMonth: string;
	endMonth?: string | null;
	actorUserId: number;
}

/**
 * Create a deployment under the shared lock order. Existing Payroll Runs
 * in the covered range are locked first (ascending), then the project row,
 * and any finalized/paid month in the range refuses creation, so a new
 * deployment cannot retroactively change a finalized month's pay
 * arrangement; already finalized months must be handled outside this
 * flow. The same applies to billing: creation spanning a month whose
 * client billing already closed for this project refuses with 409
 * `billing_closed` naming the first closed month. Overlapping deployments
 * for the same employee are refused, so an employee has at most one
 * client project per work month in either pay stream, and a deployed
 * month can never also price as office work. The caller owns the
 * transaction.
 */
export async function createClientDeployment(
	executor: ClientDeploymentExecutor,
	input: CreateClientDeploymentInput
): Promise<{
	deployment_id: number;
	employee_id: number;
	project_id: number;
	start_month: string;
	end_month: string | null;
}> {
	const employeeId = requirePositiveId(input.employeeId, 'employee_id');
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const start = requireMonth(input.startMonth);
	const end =
		input.endMonth === undefined || input.endMonth === null
			? null
			: requireMonth(input.endMonth);
	if (end && end.date < start.date) {
		throw new ClientDeploymentError(
			400,
			'invalid_range',
			'end_month must not be before start_month'
		);
	}
	if (
		end &&
		monthIndex(end.key) - monthIndex(start.key) + 1 > MAX_MONTHS_PER_DEPLOYMENT
	) {
		throw new ClientDeploymentError(
			400,
			'invalid_range',
			'A deployment cannot span more than 600 months'
		);
	}
	const keyColumn = input.projectKeyColumn === 'id' ? 'id' : 'project_id';

	await lockPayrollRunsInRange(executor, start, end);
	// Step 0b: the project row (also the existence check, now locked), then
	// the employee lock. Both close rechecks run under those locks.
	await lockProjectRow(executor, projectId, keyColumn);
	await lockEmployee(executor, employeeId);
	await assertNoLockedPayrollRunsInRange(executor, start, end);
	await assertNoClosedBillingInRange(executor, projectId, start, end);
	const existing = await lockDeploymentsForEmployee(executor, employeeId);
	const overlapping = existing.find((candidate) =>
		rangesOverlap(
			start.date,
			end?.date ?? null,
			candidate.startMonthDate,
			candidate.endMonthDate
		)
	);
	if (overlapping) {
		throw new ClientDeploymentError(
			409,
			'deployment_overlap',
			`Employee already has a client deployment overlapping ${start.key}`
		);
	}

	const db = drizzleDb(executor);
	const [result] = await db.insert(clientDeployments).values({
		employeeId,
		projectId,
		startMonth: start.date,
		endMonth: end?.date ?? null,
		createdBy: actorUserId,
	});
	const deploymentId = (result as { insertId?: number })?.insertId ?? 0;
	if (!deploymentId) {
		throw new ClientDeploymentError(
			500,
			'deployment_create_failed',
			'Client deployment could not be created'
		);
	}
	return {
		deployment_id: deploymentId,
		employee_id: employeeId,
		project_id: projectId,
		start_month: start.key,
		end_month: end?.key ?? null,
	};
}

export interface RecordClientDeploymentHoursInput {
	deploymentId: number;
	/** When set, the deployment must belong to this project (route check). */
	expectedProjectId?: number;
	/** Auth-resolved projects key column for the project lock. */
	projectKeyColumn?: 'id' | 'project_id';
	month: string;
	/** Explicit hours, including 0; validated by `normalizeClientHours`. */
	hours: unknown;
	actorUserId: number;
}

/**
 * Record or edit the client hours for one deployment month (project entry).
 * A first record creates revision 1 unconfirmed; an edit increments the
 * revision and clears any HR confirmation, so open edits always need fresh
 * confirmation. The month's Payroll Run is locked first, then the project
 * row, and a finalized/paid run (409 `payroll_run_locked`) or an already
 * billing-closed project month (409 `billing_closed`) refuses the edit —
 * the first close freezes the shared hours. The caller owns the
 * transaction and its authorization.
 */
export async function recordClientDeploymentHours(
	executor: ClientDeploymentExecutor,
	input: RecordClientDeploymentHoursInput
): Promise<ClientDeploymentReport> {
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const parsed = requireMonth(input.month);
	const hours = normalizeClientHours(input.hours);
	if (hours === null) {
		throw new ClientDeploymentError(
			400,
			'invalid_hours',
			'hours must be an explicit number from 0 to 744'
		);
	}
	await lockPayrollRunForMonth(executor, parsed);
	const deployment = await lockDeploymentForWrite(executor, {
		deploymentId: input.deploymentId,
		expectedProjectId: input.expectedProjectId,
		projectKeyColumn: input.projectKeyColumn,
	});
	if (!deploymentCoversMonth(deployment, parsed)) {
		throw new ClientDeploymentError(
			422,
			'report_outside_deployment',
			`${parsed.key} is outside this deployment`
		);
	}
	await assertPayrollRunStillOpen(executor, parsed);
	// First close freezes the hours: a billing-closed month refuses here
	// exactly as a finalized/paid run did above, whichever closed first.
	await assertBillingOpen(executor, deployment.projectId, parsed);
	const existing = await lockReportForMonth(executor, deployment.id, parsed);
	const db = drizzleDb(executor);
	if (!existing) {
		const [result] = await db.insert(clientDeploymentReports).values({
			deploymentId: deployment.id,
			employeeId: deployment.employeeId,
			projectId: deployment.projectId,
			workYear: parsed.year,
			workMonth: parsed.month,
			month: parsed.date,
			hours,
			revision: 1,
			enteredBy: actorUserId,
		});
		const reportId = (result as { insertId?: number })?.insertId ?? 0;
		if (!reportId) {
			throw new ClientDeploymentError(
				500,
				'report_create_failed',
				'Client hours could not be recorded'
			);
		}
		return {
			report_id: reportId,
			deployment_id: deployment.id,
			employee_id: deployment.employeeId,
			project_id: deployment.projectId,
			work_year: parsed.year,
			work_month: parsed.month,
			month_key: parsed.key,
			month_date: parsed.date,
			hours: Number(hours),
			explicit_zero: Number(hours) === 0,
			state: 'unconfirmed',
			revision: 1,
			version: 1,
			fingerprint: clientDeploymentFingerprint({
				deployment_id: deployment.id,
				employee_id: deployment.employeeId,
				project_id: deployment.projectId,
				month_key: parsed.key,
				hours: Number(hours),
				revision: 1,
				confirmed_by: null,
				confirmed_at: null,
				entered_by: actorUserId,
			}),
			entered_by: actorUserId,
			entered_at: nowTimestamp(),
			confirmed_by: null,
			confirmed_at: null,
			updated_at: nowTimestamp(),
		};
	}

	const nextRevision = existing.revision + 1;
	await db
		.update(clientDeploymentReports)
		.set({
			hours,
			revision: nextRevision,
			enteredBy: actorUserId,
			enteredAt: sql`CURRENT_TIMESTAMP`,
			confirmedBy: null,
			confirmedAt: null,
		})
		.where(eq(clientDeploymentReports.id, existing.report_id));
	return {
		...existing,
		hours: Number(hours),
		explicit_zero: Number(hours) === 0,
		state: 'unconfirmed',
		revision: nextRevision,
		version: nextRevision,
		fingerprint: clientDeploymentFingerprint({
			deployment_id: existing.deployment_id,
			employee_id: existing.employee_id,
			project_id: existing.project_id,
			month_key: existing.month_key,
			hours: Number(hours),
			revision: nextRevision,
			confirmed_by: null,
			confirmed_at: null,
			entered_by: actorUserId,
		}),
		entered_by: actorUserId,
		entered_at: nowTimestamp(),
		confirmed_by: null,
		confirmed_at: null,
		updated_at: nowTimestamp(),
	};
}

export interface ConfirmClientDeploymentReportInput {
	deploymentId: number;
	expectedProjectId?: number;
	/** Auth-resolved projects key column for the project lock. */
	projectKeyColumn?: 'id' | 'project_id';
	month: string;
	actorUserId: number;
	/**
	 * The revision the confirmer saw. When set and no longer current, the
	 * confirmation is refused so HR never confirms an unseen edit.
	 */
	expectedRevision?: number;
}

/**
 * HR-confirm one recorded report, including an explicit zero. Confirmation
 * stamps the confirmer and time against the current revision; it does not
 * change hours or revision. A missing report cannot be confirmed — missing
 * stays missing until hours (including zero) are recorded. The month's
 * Payroll Run is locked first, then the project row, and a finalized/paid
 * run (409 `payroll_run_locked`) or an already billing-closed project
 * month (409 `billing_closed`) refuses the confirmation, which is part of
 * the frozen confirmation evidence a close snapshots. The caller owns the
 * transaction and the separate payroll-update authorization.
 */
export async function confirmClientDeploymentReport(
	executor: ClientDeploymentExecutor,
	input: ConfirmClientDeploymentReportInput
): Promise<ClientDeploymentReport> {
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const parsed = requireMonth(input.month);
	await lockPayrollRunForMonth(executor, parsed);
	const deployment = await lockDeploymentForWrite(executor, {
		deploymentId: input.deploymentId,
		expectedProjectId: input.expectedProjectId,
		projectKeyColumn: input.projectKeyColumn,
	});
	if (!deploymentCoversMonth(deployment, parsed)) {
		throw new ClientDeploymentError(
			422,
			'report_outside_deployment',
			`${parsed.key} is outside this deployment`
		);
	}
	await assertPayrollRunStillOpen(executor, parsed);
	// First close freezes the hours: a billing-closed month refuses here
	// exactly as a finalized/paid run did above, whichever closed first.
	await assertBillingOpen(executor, deployment.projectId, parsed);
	const existing = await lockReportForMonth(executor, deployment.id, parsed);
	if (!existing) {
		throw new ClientDeploymentError(
			422,
			'report_missing',
			`No ${parsed.key} report has been recorded yet`
		);
	}
	if (
		input.expectedRevision !== undefined &&
		input.expectedRevision !== existing.revision
	) {
		throw new ClientDeploymentError(
			409,
			'stale_revision',
			'The report changed since it was loaded; review it again before confirming'
		);
	}
	const db = drizzleDb(executor);
	await db
		.update(clientDeploymentReports)
		.set({
			confirmedBy: actorUserId,
			confirmedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(clientDeploymentReports.id, existing.report_id));
	const confirmedAt = nowTimestamp();
	return {
		...existing,
		state: 'confirmed',
		entered_by: existing.entered_by,
		confirmed_by: actorUserId,
		confirmed_at: confirmedAt,
		fingerprint: clientDeploymentFingerprint({
			deployment_id: existing.deployment_id,
			employee_id: existing.employee_id,
			project_id: existing.project_id,
			month_key: existing.month_key,
			hours: existing.hours,
			revision: existing.revision,
			confirmed_by: actorUserId,
			confirmed_at: confirmedAt,
			entered_by: existing.entered_by,
		}),
		updated_at: confirmedAt,
	};
}

/**
 * Every deployment of one project with its reports and its expected months.
 * Expected months run from the deployment start through its end month; for
 * an open-ended deployment they run through the later of the current month
 * and the latest recorded report, so missing reports stay visible without
 * inventing future expectations. Only employee identity (code/name/email)
 * is joined — never pay data.
 */
export async function listClientDeploymentsForProject(
	executor: ClientDeploymentExecutor,
	projectId: number,
	options?: { throughMonth?: string }
): Promise<{ deployments: ClientDeploymentSummary[] }> {
	const project = requirePositiveId(projectId, 'project_id');
	const through = options?.throughMonth
		? requireMonth(options.throughMonth).key
		: null;

	const deploymentRows = await runRows(
		executor,
		`SELECT d.id, d.employee_id, d.project_id,
		        DATE_FORMAT(d.start_month, '%Y-%m-%d') AS start_month,
		        DATE_FORMAT(d.end_month, '%Y-%m-%d') AS end_month,
		        d.created_by,
		        e.employee_id AS employee_code,
		        e.first_name, e.last_name, e.email
		 FROM client_deployments d
		 JOIN employees e ON e.id = d.employee_id AND e.isDelete = 0
		 WHERE d.project_id = ? AND d.isDelete = 0
		 ORDER BY d.start_month, d.id`,
		[project]
	);
	const reportRows = await runRows(
		executor,
		`SELECT id, deployment_id, employee_id, project_id,
		        work_year, work_month,
		        DATE_FORMAT(month, '%Y-%m-%d') AS month,
		        hours, revision, entered_by, entered_at,
		        confirmed_by, confirmed_at, updated_at
		 FROM client_deployment_reports
		 WHERE project_id = ? AND isDelete = 0
		 ORDER BY work_year, work_month, employee_id, id`,
		[project]
	);

	const reportsByDeployment = new Map<number, ClientDeploymentReport[]>();
	for (const row of reportRows) {
		const report = reportFromRow(row);
		const list = reportsByDeployment.get(report.deployment_id) ?? [];
		list.push(report);
		reportsByDeployment.set(report.deployment_id, list);
	}

	const summaries: ClientDeploymentSummary[] = deploymentRows.map((row) => {
		const deployment = deploymentFromRow(row);
		const reports = reportsByDeployment.get(deployment.id) ?? [];
		const startKey = monthKeyOf(deployment.startMonthDate);
		let endKey: string;
		if (deployment.endMonthDate) {
			endKey = monthKeyOf(deployment.endMonthDate);
		} else {
			// Open-ended: expect through the current month, but never hide a
			// month that already has a report, and honour an explicit
			// through-month when a caller asks for a longer window.
			let latest = startKey;
			for (const report of reports) {
				if (report.month_key > latest) latest = report.month_key;
			}
			const current = currentMonthKey();
			endKey = latest > current ? latest : current;
			if (through && through > endKey) endKey = through;
		}
		const reportByMonth = new Map(
			reports.map((report) => [report.month_key, report])
		);
		const expected_months = clientMonthKeysBetween(startKey, endKey).map(
			(key) => {
				const parsed = parseClientDeploymentMonth(
					key
				) as ParsedClientDeploymentMonth;
				return monthView(deployment, parsed, reportByMonth.get(key) ?? null);
			}
		);
		const first = rowText(row, 'first_name');
		const last = rowText(row, 'last_name');
		const name =
			[first, last].filter(Boolean).join(' ') || rowText(row, 'email');
		return {
			deployment_id: deployment.id,
			employee_id: deployment.employeeId,
			employee_code: rowText(row, 'employee_code'),
			employee_name: name,
			project_id: deployment.projectId,
			start_month: startKey,
			end_month: deployment.endMonthDate
				? monthKeyOf(deployment.endMonthDate)
				: null,
			reports,
			expected_months,
		};
	});

	return { deployments: summaries };
}
