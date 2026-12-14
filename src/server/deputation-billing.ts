/**
 * Deputation Billing (#521, ADR 0041): dated Client Billing Rates and the
 * independent project/work-month billing close.
 *
 * A client rate is stored per deployment from an effective month (the first
 * of a month) and applies until the next dated rate for that deployment. An
 * explicit rate of `0` is a recorded zero rate; a missing rate is the
 * absence of any applicable row and is returned as `null`, never zero.
 * Billing uses HR-confirmed Client Hours (`client_deployment_reports`) at
 * the applicable rate. Finance closes billing by project and work month
 * independently of payroll and without creating an invoice: the close
 * freezes one snapshot line per deployment with the hours, rate, amount and
 * report evidence (id, revision, fingerprint) it was priced from. Missing
 * hours, unconfirmed hours or a missing rate block the close by name.
 *
 * ## Privileged fields
 *
 * `wage_rate`, `employee_cost` and `margin` are returned only when the
 * caller passes `includePrivileged`, which routes set exclusively from a
 * server-side `payroll:read` check. When not privileged the keys are absent
 * from statement rows entirely — project staff see client rates but never
 * wages, employee cost or margin. The wage is the dated Salary Profile
 * hourly wage for the work month (the same batch resolution payroll uses,
 * via `loadSalaryProfileBatch`); it is never inferred from CTC or monthly
 * earnings, and a missing wage makes cost and margin `null`, not zero.
 * Close-time wage evidence is frozen into the snapshot lines server-side so
 * a later payroll:read reader sees the margin as closed; the closing actor
 * receives it only under the same check.
 *
 * ## Lock ordering (shared with #519/#520)
 *
 * Every writer here acquires locks in this order inside the caller's
 * transaction (READ COMMITTED, the salary-write isolation):
 *
 * 0. the month's `payroll_runs` row (locked when one exists, never refused:
 *    billing may close or price after payroll finalization);
 * 1. the `projects` row, via `lockDeputationBillingProjectRow`, whenever
 *    the operation closes a month or changes rates over a range — this
 *    serializes billing writes per project and is the row
 *    `client-deployments.ts` (#519 writers) and salary commands lock in the
 *    same position;
 * 2. the `employees` rows, ascending;
 * 3. the `client_deployments` rows, then the `client_deployment_reports`
 *    rows, in id order;
 * 4. the `client_billing_rates` / `client_billing_closes` rows.
 *
 * Because the project row is held before the close check, a plain re-read
 * of `client_billing_closes` under that lock is race-free: no close, rate
 * revision or hours write for the project can interleave. Rate revisions
 * into a closed period are refused (409 `billing_closed`) when any close
 * for the project exists at or after the rate's effective month, since a
 * dated rate applies forward until superseded.
 *
 * The first-close hours freeze itself is enforced by the #519/salary
 * writers reading `client_billing_closes` by `(project_id, work_year,
 * work_month)` under their own locks; this module owns the table and the
 * writes. This module never creates invoices or receipts (#522).
 */

import { eq } from 'drizzle-orm';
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
	varchar,
} from 'drizzle-orm/mysql-core';

import { add, moneyOrNull, mul, round2, sub } from '@/lib/money';
import {
	loadSalaryProfileBatch,
	type SalaryDirectoryDb,
	type SalaryPeriod,
} from '@/lib/salary-profile-directory';
import { salaryPeriodBounds } from '@/lib/salary-profile-timeline';
import {
	clientDeploymentFingerprint,
	parseClientDeploymentMonth,
	type ClientDeploymentExecutor,
	type ClientDeploymentReportState,
	type ParsedClientDeploymentMonth,
} from '@/server/client-deployments';

export type DeputationBillingExecutor = ClientDeploymentExecutor;

export class DeputationBillingError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'DeputationBillingError';
		this.status = status;
		this.code = code;
	}
}

type DbRow = Record<string, unknown>;

/**
 * Drizzle mappings for the three client-billing tables. Partial schema:
 * the tables are authored by the custom forward migration
 * (`drizzle/*_deputation_billing`), not generated from this file.
 */
export const clientBillingRates = mysqlTable(
	'client_billing_rates',
	{
		id: int('id').primaryKey().autoincrement(),
		deploymentId: int('deployment_id').notNull(),
		employeeId: int('employee_id').notNull(),
		/** Canonical numeric projects row key (see module header/migration). */
		projectId: int('project_id').notNull(),
		/** First month this rate applies, YYYY-MM-01. */
		effectiveMonth: date('effective_month', { mode: 'string' }).notNull(),
		/** Client hourly rate; an explicit 0 is a recorded zero rate. */
		rate: decimal('rate', { precision: 14, scale: 2 }).notNull(),
		enteredBy: int('entered_by').notNull(),
		enteredAt: timestamp('entered_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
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
		uniqueIndex('uk_client_billing_rate_deployment_month').on(
			table.deploymentId,
			table.effectiveMonth,
			table.isDelete
		),
		index('idx_client_billing_rates_project').on(
			table.projectId,
			table.effectiveMonth,
			table.isDelete
		),
		index('idx_client_billing_rates_employee').on(
			table.employeeId,
			table.effectiveMonth,
			table.isDelete
		),
	]
);

export const clientBillingCloses = mysqlTable(
	'client_billing_closes',
	{
		id: int('id').primaryKey().autoincrement(),
		/** Canonical numeric projects row key, as stored on deployments. */
		projectId: int('project_id').notNull(),
		workYear: int('work_year').notNull(),
		workMonth: int('work_month').notNull(),
		/** Work month, YYYY-MM-01 — the same month payroll_slips.month uses. */
		month: date('month', { mode: 'string' }).notNull(),
		closedBy: int('closed_by').notNull(),
		closedAt: timestamp('closed_at', { mode: 'string' }).notNull().defaultNow(),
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
		uniqueIndex('uk_client_billing_close_project_month').on(
			table.projectId,
			table.workYear,
			table.workMonth,
			table.isDelete
		),
		index('idx_client_billing_closes_project_month').on(
			table.projectId,
			table.month,
			table.isDelete
		),
	]
);

export const clientBillingCloseLines = mysqlTable(
	'client_billing_close_lines',
	{
		id: int('id').primaryKey().autoincrement(),
		closeId: int('close_id').notNull(),
		deploymentId: int('deployment_id').notNull(),
		employeeId: int('employee_id').notNull(),
		projectId: int('project_id').notNull(),
		reportId: int('report_id').notNull(),
		reportRevision: int('report_revision').notNull(),
		reportFingerprint: varchar('report_fingerprint', { length: 64 }).notNull(),
		/** Client-Confirmed Hours as closed. */
		hours: decimal('hours', { precision: 12, scale: 2 }).notNull(),
		/** Applicable client rate as closed; explicit 0 is valid. */
		clientRate: decimal('client_rate', { precision: 14, scale: 2 }).notNull(),
		/** hours * client_rate as closed. */
		clientAmount: decimal('client_amount', {
			precision: 16,
			scale: 2,
		}).notNull(),
		/** Effective month of the rate row applied; null only for legacy rows. */
		rateEffectiveMonth: date('rate_effective_month', { mode: 'string' }),
		/** Privileged: hourly wage evidence at close; null when unavailable. */
		wageRate: decimal('wage_rate', { precision: 14, scale: 2 }),
		/** Privileged: hours * wage_rate; null when the wage is unavailable. */
		employeeCost: decimal('employee_cost', { precision: 16, scale: 2 }),
		/** Privileged: client_amount - employee_cost; null when either side is missing. */
		margin: decimal('margin', { precision: 16, scale: 2 }),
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
		uniqueIndex('uk_client_billing_close_line_deployment').on(
			table.closeId,
			table.deploymentId,
			table.isDelete
		),
		index('idx_client_billing_close_lines_project').on(
			table.projectId,
			table.closeId,
			table.isDelete
		),
	]
);

export type DeputationBillingBlockerCode =
	| 'missing_hours'
	| 'unconfirmed_hours'
	| 'missing_client_rate';

export interface DeputationBillingBlocker {
	deployment_id: number;
	employee_id: number;
	code: DeputationBillingBlockerCode;
}

export interface DeputationBillingRow {
	deployment_id: number;
	employee_id: number;
	name: string | null;
	employee_code: string | null;
	/** Recorded hours: null only when missing; explicit zero stays 0. */
	hours: number | null;
	state: ClientDeploymentReportState;
	report_id: number | null;
	revision: number | null;
	fingerprint: string | null;
	/** Applicable dated rate: null when missing, explicit 0 is valid. */
	client_rate: number | null;
	/** hours * client_rate: null when either side is missing, never 0-for-missing. */
	client_amount: number | null;
	/** YYYY-MM of the dated rate row applied; null when client_rate is null. */
	rate_effective_month: string | null;
	/** Privileged (payroll:read only): keys absent unless requested. */
	wage_rate?: number | null;
	/** Privileged (payroll:read only): hours * wage_rate. */
	employee_cost?: number | null;
	/** Privileged (payroll:read only): client_amount - employee_cost. */
	margin?: number | null;
}

export interface DeputationBillingCloseSummary {
	closed: boolean;
	month: string;
	closed_by: number | null;
	closed_at: string | null;
	can_close: boolean;
	blockers: DeputationBillingBlocker[];
	total_hours: number;
	/** Null while any row amount is missing; a frozen sum once closed. */
	total_client_amount: number | null;
	row_count: number;
}

export interface DeputationBillingStatement {
	month: string;
	rows: DeputationBillingRow[];
	close: DeputationBillingCloseSummary;
}

export interface ClosedDeputationBillingLine {
	deployment_id: number;
	employee_id: number;
	project_id: number;
	report_id: number;
	report_revision: number;
	report_fingerprint: string;
	hours: number;
	client_rate: number;
	client_amount: number;
	rate_effective_month: string | null;
	/** Privileged evidence; null unless `includePrivileged` was requested. */
	wage_rate: number | null;
	employee_cost: number | null;
	margin: number | null;
}

export interface ClosedDeputationBilling {
	close_id: number;
	project_id: number;
	month: string;
	work_year: number;
	work_month: number;
	closed_by: number;
	closed_at: string | null;
	total_hours: number;
	total_client_amount: number;
	row_count: number;
	lines: ClosedDeputationBillingLine[];
}

const RATE_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/;
const MAX_RATE_INTEGER_DIGITS = 12;

/**
 * Normalize a client billing rate to a decimal string, or null when the
 * value is not an explicit, in-range rate. Empty, null and non-numeric
 * values are invalid (a missing rate is the absence of an applicable row,
 * never a silent zero); `0` and `'0.00'` are explicit zero rates.
 */
export function normalizeClientRate(input: unknown): string | null {
	let text: string;
	if (typeof input === 'number') {
		if (!Number.isFinite(input)) return null;
		text = String(input);
	} else if (typeof input === 'string') {
		text = input.trim();
	} else {
		return null;
	}
	const match = RATE_PATTERN.exec(text);
	if (!match) return null;
	const whole = match[1].replace(/^0+(?=\d)/, '');
	if (whole.length > MAX_RATE_INTEGER_DIGITS) return null;
	const fraction = (match[2] ?? '').padEnd(2, '0');
	return `${whole}.${fraction}`;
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
	executor: DeputationBillingExecutor,
	sqlText: string,
	params: unknown[]
): Promise<DbRow[]> {
	const run = executor.query ?? executor.execute;
	if (!run) {
		throw new DeputationBillingError(
			500,
			'executor_unavailable',
			'A database executor is required'
		);
	}
	const [rows] = await run.call(executor, sqlText, params);
	return Array.isArray(rows) ? (rows as DbRow[]) : [];
}

function drizzleDb(executor: DeputationBillingExecutor) {
	return drizzle({ client: executor as unknown as PoolConnection });
}

function requirePositiveId(value: number, field: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new DeputationBillingError(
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
		throw new DeputationBillingError(
			400,
			'invalid_month',
			'month must be a YYYY-MM month'
		);
	}
	return parsed;
}

function nowTimestamp(): string {
	return new Date().toISOString();
}

const DEPLOYMENT_COLUMNS = `id, employee_id, project_id,
       DATE_FORMAT(start_month, '%Y-%m-%d') AS start_month,
       DATE_FORMAT(end_month, '%Y-%m-%d') AS end_month,
       created_by`;

interface DeploymentRow {
	id: number;
	employeeId: number;
	projectId: number;
	startMonthDate: string;
	endMonthDate: string | null;
}

function deploymentFromRow(row: DbRow): DeploymentRow {
	return {
		id: rowNumber(row, 'id'),
		employeeId: rowNumber(row, 'employee_id'),
		projectId: rowNumber(row, 'project_id'),
		startMonthDate: rowText(row, 'start_month') ?? '',
		endMonthDate: rowText(row, 'end_month'),
	};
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

interface ReportView {
	report_id: number;
	deployment_id: number;
	employee_id: number;
	hours: number;
	revision: number;
	fingerprint: string;
	state: 'unconfirmed' | 'confirmed';
}

function reportViewFromRow(row: DbRow): ReportView {
	const year = rowNumber(row, 'work_year');
	const month = rowNumber(row, 'work_month');
	const monthKey = `${year}-${String(month).padStart(2, '0')}`;
	const hours = rowNumber(row, 'hours');
	const revision = rowNumber(row, 'revision');
	const confirmedBy =
		row['confirmed_by'] === null || row['confirmed_by'] === undefined
			? null
			: rowNumber(row, 'confirmed_by');
	const confirmedAt = rowTimestamp(row, 'confirmed_at');
	return {
		report_id: rowNumber(row, 'id'),
		deployment_id: rowNumber(row, 'deployment_id'),
		employee_id: rowNumber(row, 'employee_id'),
		hours,
		revision,
		fingerprint: clientDeploymentFingerprint({
			deployment_id: rowNumber(row, 'deployment_id'),
			employee_id: rowNumber(row, 'employee_id'),
			project_id: rowNumber(row, 'project_id'),
			month_key: monthKey,
			hours,
			revision,
			confirmed_by: confirmedBy,
			confirmed_at: confirmedAt,
			entered_by: rowNumber(row, 'entered_by'),
		}),
		state: confirmedAt ? 'confirmed' : 'unconfirmed',
	};
}

const REPORT_COLUMNS = `id, deployment_id, employee_id, project_id,
        work_year, work_month,
        DATE_FORMAT(month, '%Y-%m-%d') AS month,
        hours, revision, entered_by, entered_at,
        confirmed_by, confirmed_at, updated_at`;

/**
 * Lock step 1 for billing writes: the canonical `projects` row.
 *
 * The column is the route-resolved key column, exactly as the
 * client-deployments route resolves it (`id` when the access-resolved
 * project row carries it, else `project_id`); callers that resolved the
 * project through `requireProjectAccess` pass the same choice so every
 * writer locks the same physical row. Throws 404 `project_not_found` when
 * no live row matches. The caller owns the transaction and its release.
 */
export async function lockDeputationBillingProjectRow(
	executor: DeputationBillingExecutor,
	projectId: number,
	projectKeyColumn: 'id' | 'project_id' = 'id'
): Promise<{ project_id: number }> {
	const project = requirePositiveId(projectId, 'project_id');
	const column = projectKeyColumn === 'project_id' ? 'project_id' : 'id';
	const rows = await runRows(
		executor,
		`SELECT ${column} AS id FROM projects WHERE ${column} = ? AND isDelete = 0 FOR UPDATE`,
		[project]
	);
	if (rows.length === 0) {
		throw new DeputationBillingError(
			404,
			'project_not_found',
			'Project not found'
		);
	}
	return { project_id: project };
}

/** Lock step 0: the month's Payroll Run row, without refusing its status. */
async function lockPayrollRunForMonth(
	executor: DeputationBillingExecutor,
	parsed: ParsedClientDeploymentMonth
): Promise<void> {
	await runRows(
		executor,
		`SELECT id FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1 FOR UPDATE`,
		[parsed.month, parsed.year]
	);
}

/** Lock step 2: one employee row. Lock employees in ascending id order. */
async function lockEmployeeRow(
	executor: DeputationBillingExecutor,
	employeeId: number
): Promise<void> {
	const rows = await runRows(
		executor,
		`SELECT id FROM employees WHERE id = ? AND isDelete = 0 FOR UPDATE`,
		[employeeId]
	);
	if (rows.length === 0) {
		throw new DeputationBillingError(
			404,
			'employee_not_found',
			'Employee not found'
		);
	}
}

/** Plain discovery read: employees of deployments covering one project/month. */
async function coveringEmployeeIds(
	executor: DeputationBillingExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<number[]> {
	const rows = await runRows(
		executor,
		`SELECT DISTINCT employee_id FROM client_deployments
		 WHERE project_id = ? AND isDelete = 0
		   AND start_month <= ? AND (end_month IS NULL OR end_month >= ?)
		 ORDER BY employee_id ASC`,
		[projectId, parsed.date, parsed.date]
	);
	return rows
		.map((row) => rowNumber(row, 'employee_id'))
		.filter((id) => id > 0);
}

async function lockDeploymentsForProject(
	executor: DeputationBillingExecutor,
	projectId: number
): Promise<DeploymentRow[]> {
	const rows = await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE project_id = ? AND isDelete = 0
		 ORDER BY id FOR UPDATE`,
		[projectId]
	);
	return rows.map(deploymentFromRow);
}

async function lockReportsForProjectMonth(
	executor: DeputationBillingExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<ReportView[]> {
	const rows = await runRows(
		executor,
		`SELECT ${REPORT_COLUMNS}
		 FROM client_deployment_reports
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 ORDER BY id FOR UPDATE`,
		[projectId, parsed.year, parsed.month]
	);
	return rows.map(reportViewFromRow);
}

interface CloseRow {
	id: number;
	projectId: number;
	closedBy: number;
	closedAt: string | null;
}

async function readCloseRow(
	executor: DeputationBillingExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<CloseRow | null> {
	const rows = await runRows(
		executor,
		`SELECT id, project_id, closed_by, closed_at
		 FROM client_billing_closes
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 LIMIT 1`,
		[projectId, parsed.year, parsed.month]
	);
	if (!rows[0]) return null;
	return {
		id: rowNumber(rows[0], 'id'),
		projectId: rowNumber(rows[0], 'project_id'),
		closedBy: rowNumber(rows[0], 'closed_by'),
		closedAt: rowTimestamp(rows[0], 'closed_at'),
	};
}

/**
 * Whether billing is already closed for one project/work month. Plain
 * same-transaction read for the #519/salary first-close freeze and for
 * #522/#523 closed-period checks; writers that must serialize against a
 * concurrent close should hold the project-row lock first (see header).
 */
export async function isDeputationBillingClosed(
	executor: DeputationBillingExecutor,
	projectId: number,
	month: string
): Promise<boolean> {
	const project = requirePositiveId(projectId, 'project_id');
	const parsed = requireMonth(month);
	return (await readCloseRow(executor, project, parsed)) !== null;
}

interface ApplicableRate {
	rate: number | null;
	rateText: string | null;
	effectiveMonth: string | null;
}

async function readApplicableRate(
	executor: DeputationBillingExecutor,
	deploymentId: number,
	monthDate: string,
	forUpdate: boolean
): Promise<ApplicableRate> {
	const rows = await runRows(
		executor,
		`SELECT rate, DATE_FORMAT(effective_month, '%Y-%m-%d') AS effective_month
		 FROM client_billing_rates
		 WHERE deployment_id = ? AND effective_month <= ? AND isDelete = 0
		 ORDER BY effective_month DESC LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
		[deploymentId, monthDate]
	);
	if (!rows[0]) return { rate: null, rateText: null, effectiveMonth: null };
	const rateText = rowText(rows[0], 'rate');
	return {
		rate: moneyOrNull(rateText),
		rateText,
		effectiveMonth: rowText(rows[0], 'effective_month')?.slice(0, 7) ?? null,
	};
}

/**
 * The dated client rate applicable to one deployment in one work month, or
 * null when no rate row is effective yet. Seeding/review callers (#523) use
 * this to avoid duplicating a rate into an open period.
 */
export async function readClientBillingRateForMonth(
	executor: DeputationBillingExecutor,
	deploymentId: number,
	month: string
): Promise<{
	deployment_id: number;
	effective_month: string;
	rate: number;
} | null> {
	const deployment = requirePositiveId(deploymentId, 'deployment_id');
	const parsed = requireMonth(month);
	const applicable = await readApplicableRate(
		executor,
		deployment,
		parsed.date,
		false
	);
	if (applicable.rate === null || applicable.effectiveMonth === null) {
		return null;
	}
	return {
		deployment_id: deployment,
		effective_month: applicable.effectiveMonth,
		rate: applicable.rate,
	};
}

/**
 * Dated Salary Profile hourly wages for the work month, privileged evidence
 * only. Any loader failure degrades to "unavailable" (null wages) rather
 * than failing a billing read or close: missing evidence is never zero and
 * never inferred from CTC or monthly earnings.
 */
async function hourlyWagesForMonth(
	executor: DeputationBillingExecutor,
	employeeIds: number[],
	parsed: ParsedClientDeploymentMonth
): Promise<Map<number, number | null>> {
	const wages = new Map<number, number | null>();
	if (employeeIds.length === 0) return wages;
	try {
		const { start, end } = salaryPeriodBounds(parsed.key);
		const period: SalaryPeriod = {
			kind: 'month',
			date: null,
			month: parsed.key,
			start,
			end,
		};
		const result = await loadSalaryProfileBatch(
			executor as unknown as SalaryDirectoryDb,
			{ period, ids: employeeIds, full: false }
		);
		for (const employeeId of employeeIds) {
			const entry = result.data[String(employeeId)];
			wages.set(employeeId, entry?.pay_terms.hourly_wage ?? null);
		}
	} catch {
		// Unavailable wage evidence stays null for every employee.
	}
	return wages;
}

function privilegedFields(
	hours: number | null,
	clientAmount: number | null,
	wageRate: number | null | undefined
): {
	wage_rate: number | null;
	employee_cost: number | null;
	margin: number | null;
} {
	const wage = wageRate ?? null;
	const employeeCost =
		wage !== null && hours !== null ? round2(mul(wage, hours)) : null;
	const margin =
		clientAmount !== null && employeeCost !== null
			? round2(sub(clientAmount, employeeCost))
			: null;
	return { wage_rate: wage, employee_cost: employeeCost, margin };
}

function billingBlockers(
	rows: DeputationBillingRow[]
): DeputationBillingBlocker[] {
	const blockers: DeputationBillingBlocker[] = [];
	for (const row of rows) {
		if (row.state === 'missing') {
			blockers.push({
				deployment_id: row.deployment_id,
				employee_id: row.employee_id,
				code: 'missing_hours',
			});
		} else if (row.state === 'unconfirmed') {
			blockers.push({
				deployment_id: row.deployment_id,
				employee_id: row.employee_id,
				code: 'unconfirmed_hours',
			});
		}
		if (row.client_rate === null) {
			blockers.push({
				deployment_id: row.deployment_id,
				employee_id: row.employee_id,
				code: 'missing_client_rate',
			});
		}
	}
	return blockers;
}

function totalsOf(
	rows: Array<{ hours: number | null; client_amount: number | null }>
): {
	total_hours: number;
	total_client_amount: number | null;
} {
	const totalHours = round2(add(...rows.map((row) => row.hours ?? 0)));
	const totalAmount =
		rows.length === 0
			? 0
			: rows.every((row) => row.client_amount !== null)
				? round2(add(...rows.map((row) => row.client_amount ?? 0)))
				: null;
	return { total_hours: totalHours, total_client_amount: totalAmount };
}

interface SnapshotLineRow extends ClosedDeputationBillingLine {
	name: string | null;
	employee_code: string | null;
}

async function readSnapshotLines(
	executor: DeputationBillingExecutor,
	closeId: number,
	includePrivileged: boolean
): Promise<SnapshotLineRow[]> {
	const rows = await runRows(
		executor,
		`SELECT l.deployment_id, l.employee_id, l.project_id,
		        l.report_id, l.report_revision, l.report_fingerprint,
		        l.hours, l.client_rate, l.client_amount,
		        DATE_FORMAT(l.rate_effective_month, '%Y-%m-%d') AS rate_effective_month,
		        l.wage_rate, l.employee_cost, l.margin,
		        e.employee_id AS employee_code, e.first_name, e.last_name, e.email
		 FROM client_billing_close_lines l
		 LEFT JOIN employees e ON e.id = l.employee_id AND e.isDelete = 0
		 WHERE l.close_id = ? AND l.isDelete = 0
		 ORDER BY l.deployment_id ASC`,
		[closeId]
	);
	return rows.map((row) => {
		const first = rowText(row, 'first_name');
		const last = rowText(row, 'last_name');
		return {
			deployment_id: rowNumber(row, 'deployment_id'),
			employee_id: rowNumber(row, 'employee_id'),
			project_id: rowNumber(row, 'project_id'),
			name: [first, last].filter(Boolean).join(' ') || rowText(row, 'email'),
			employee_code: rowText(row, 'employee_code'),
			report_id: rowNumber(row, 'report_id'),
			report_revision: rowNumber(row, 'report_revision'),
			report_fingerprint: rowText(row, 'report_fingerprint') ?? '',
			hours: rowNumber(row, 'hours'),
			client_rate: rowNumber(row, 'client_rate'),
			client_amount: rowNumber(row, 'client_amount'),
			rate_effective_month:
				rowText(row, 'rate_effective_month')?.slice(0, 7) ?? null,
			wage_rate: includePrivileged ? moneyOrNull(row['wage_rate']) : null,
			employee_cost: includePrivileged
				? moneyOrNull(row['employee_cost'])
				: null,
			margin: includePrivileged ? moneyOrNull(row['margin']) : null,
		};
	});
}

async function closedStatement(
	executor: DeputationBillingExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth,
	close: CloseRow,
	includePrivileged: boolean
): Promise<DeputationBillingStatement> {
	const lines = await readSnapshotLines(executor, close.id, includePrivileged);
	const rows: DeputationBillingRow[] = lines.map((line) => {
		const row: DeputationBillingRow = {
			deployment_id: line.deployment_id,
			employee_id: line.employee_id,
			name: line.name,
			employee_code: line.employee_code,
			hours: line.hours,
			state: 'confirmed',
			report_id: line.report_id,
			revision: line.report_revision,
			fingerprint: line.report_fingerprint,
			client_rate: line.client_rate,
			client_amount: line.client_amount,
			rate_effective_month: line.rate_effective_month,
		};
		if (includePrivileged) {
			row.wage_rate = line.wage_rate;
			row.employee_cost = line.employee_cost;
			row.margin = line.margin;
		}
		return row;
	});
	const { total_hours, total_client_amount } = totalsOf(rows);
	return {
		month: parsed.key,
		rows,
		close: {
			closed: true,
			month: parsed.key,
			closed_by: close.closedBy,
			closed_at: close.closedAt,
			can_close: false,
			blockers: [],
			total_hours,
			total_client_amount,
			row_count: rows.length,
		},
	};
}

export interface ReadDeputationBillingInput {
	projectId: number;
	month: string;
	/**
	 * Privileged wage/cost/margin evidence. Routes set this only from a
	 * server-side payroll:read check; default false keeps the keys absent.
	 */
	includePrivileged?: boolean;
}

/**
 * The billing statement for one project and work month. When the month is
 * closed the rows are the frozen snapshot; otherwise rows are previewed
 * from live deployments, reports and dated rates with named blockers.
 * Plain read — callers that must freeze a preview (close) use
 * `closeDeputationBilling` inside their transaction instead.
 */
export async function readDeputationBilling(
	executor: DeputationBillingExecutor,
	input: ReadDeputationBillingInput
): Promise<DeputationBillingStatement> {
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const parsed = requireMonth(input.month);
	const includePrivileged = input.includePrivileged === true;

	const close = await readCloseRow(executor, projectId, parsed);
	if (close) {
		return closedStatement(
			executor,
			projectId,
			parsed,
			close,
			includePrivileged
		);
	}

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
		   AND d.start_month <= ? AND (d.end_month IS NULL OR d.end_month >= ?)
		 ORDER BY d.employee_id ASC, d.id ASC`,
		[projectId, parsed.date, parsed.date]
	);
	const deployments = deploymentRows.map(deploymentFromRow);

	const reportRows = await runRows(
		executor,
		`SELECT ${REPORT_COLUMNS}
		 FROM client_deployment_reports
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 ORDER BY id ASC`,
		[projectId, parsed.year, parsed.month]
	);
	const reportsByDeployment = new Map<number, ReportView>();
	for (const row of reportRows) {
		const report = reportViewFromRow(row);
		reportsByDeployment.set(report.deployment_id, report);
	}

	const wages = includePrivileged
		? await hourlyWagesForMonth(
				executor,
				[...new Set(deployments.map((d) => d.employeeId))],
				parsed
			)
		: null;

	const rows: DeputationBillingRow[] = [];
	for (let index = 0; index < deployments.length; index += 1) {
		const deployment = deployments[index];
		const sourceRow = deploymentRows[index];
		const report = reportsByDeployment.get(deployment.id) ?? null;
		const applicable = await readApplicableRate(
			executor,
			deployment.id,
			parsed.date,
			false
		);
		const hours = report ? report.hours : null;
		const clientAmount =
			hours !== null && applicable.rate !== null
				? round2(mul(applicable.rate, hours))
				: null;
		const first = rowText(sourceRow, 'first_name');
		const last = rowText(sourceRow, 'last_name');
		const row: DeputationBillingRow = {
			deployment_id: deployment.id,
			employee_id: deployment.employeeId,
			name:
				[first, last].filter(Boolean).join(' ') || rowText(sourceRow, 'email'),
			employee_code: rowText(sourceRow, 'employee_code'),
			hours,
			state: report ? report.state : 'missing',
			report_id: report ? report.report_id : null,
			revision: report ? report.revision : null,
			fingerprint: report ? report.fingerprint : null,
			client_rate: applicable.rate,
			client_amount: clientAmount,
			rate_effective_month: applicable.effectiveMonth,
		};
		if (includePrivileged) {
			Object.assign(
				row,
				privilegedFields(hours, clientAmount, wages?.get(deployment.employeeId))
			);
		}
		rows.push(row);
	}

	const blockers = billingBlockers(rows);
	const { total_hours, total_client_amount } = totalsOf(rows);
	return {
		month: parsed.key,
		rows,
		close: {
			closed: false,
			month: parsed.key,
			closed_by: null,
			closed_at: null,
			can_close: blockers.length === 0,
			blockers,
			total_hours,
			total_client_amount,
			row_count: rows.length,
		},
	};
}

export interface SetClientBillingRateInput {
	projectId: number;
	/** Route-resolved projects key column; see `lockDeputationBillingProjectRow`. */
	projectKeyColumn?: 'id' | 'project_id';
	deploymentId: number;
	/** YYYY-MM; the rate applies from this month until superseded. */
	effectiveMonth: string;
	/** Explicit rate, including 0; validated by `normalizeClientRate`. */
	rate: unknown;
	actorUserId: number;
}

/**
 * Set or revise the dated client rate for one deployment from an effective
 * month. A revision into a closed period is refused (409 `billing_closed`):
 * any project close at or after the effective month blocks the revision,
 * because the dated rate would reprice that closed month. The caller owns
 * the transaction and its authorization (project_manhours edit or Finance).
 * Locks run -> project -> employee -> deployment -> rate row.
 */
export async function setClientBillingRate(
	executor: DeputationBillingExecutor,
	input: SetClientBillingRateInput
): Promise<{
	deployment_id: number;
	effective_month: string;
	rate: number;
	entered_by: number;
	entered_at: string | null;
}> {
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const deploymentId = requirePositiveId(input.deploymentId, 'deployment_id');
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const parsed = requireMonth(input.effectiveMonth);
	const rateText = normalizeClientRate(input.rate);
	if (rateText === null) {
		throw new DeputationBillingError(
			400,
			'invalid_rate',
			'rate must be an explicit amount of 0 or more'
		);
	}

	// Discovery read only: locates the employee/project whose rows lock next.
	const discoveredRows = await runRows(
		executor,
		`SELECT employee_id, project_id FROM client_deployments
		 WHERE id = ? AND isDelete = 0 LIMIT 1`,
		[deploymentId]
	);
	if (!discoveredRows[0]) {
		throw new DeputationBillingError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}
	const discoveredEmployeeId = rowNumber(discoveredRows[0], 'employee_id');
	const discoveredProjectId = rowNumber(discoveredRows[0], 'project_id');
	if (discoveredProjectId !== projectId) {
		throw new DeputationBillingError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}

	await lockPayrollRunForMonth(executor, parsed);
	await lockDeputationBillingProjectRow(
		executor,
		projectId,
		input.projectKeyColumn
	);
	await lockEmployeeRow(executor, discoveredEmployeeId);
	const deploymentRows = await runRows(
		executor,
		`SELECT ${DEPLOYMENT_COLUMNS} FROM client_deployments
		 WHERE id = ? AND isDelete = 0 FOR UPDATE`,
		[deploymentId]
	);
	const deployment = deploymentRows[0]
		? deploymentFromRow(deploymentRows[0])
		: null;
	if (
		!deployment ||
		deployment.employeeId !== discoveredEmployeeId ||
		deployment.projectId !== projectId
	) {
		throw new DeputationBillingError(
			404,
			'deployment_not_found',
			'Client deployment not found'
		);
	}

	const closedRows = await runRows(
		executor,
		`SELECT id FROM client_billing_closes
		 WHERE project_id = ? AND month >= ? AND isDelete = 0 LIMIT 1`,
		[projectId, parsed.date]
	);
	if (closedRows.length > 0) {
		throw new DeputationBillingError(
			409,
			'billing_closed',
			`Billing is closed for a period from ${parsed.key} onward — client rate revisions into closed periods are not allowed`
		);
	}

	const existingRows = await runRows(
		executor,
		`SELECT id FROM client_billing_rates
		 WHERE deployment_id = ? AND effective_month = ? AND isDelete = 0
		 FOR UPDATE`,
		[deploymentId, parsed.date]
	);
	const db = drizzleDb(executor);
	if (existingRows[0]) {
		await db
			.update(clientBillingRates)
			.set({ rate: rateText, enteredBy: actorUserId })
			.where(eq(clientBillingRates.id, rowNumber(existingRows[0], 'id')));
	} else {
		await db.insert(clientBillingRates).values({
			deploymentId,
			employeeId: deployment.employeeId,
			projectId,
			effectiveMonth: parsed.date,
			rate: rateText,
			enteredBy: actorUserId,
		});
	}
	return {
		deployment_id: deploymentId,
		effective_month: parsed.key,
		rate: Number(rateText),
		entered_by: actorUserId,
		entered_at: nowTimestamp(),
	};
}

export interface CloseDeputationBillingInput {
	projectId: number;
	/** Route-resolved projects key column; see `lockDeputationBillingProjectRow`. */
	projectKeyColumn?: 'id' | 'project_id';
	month: string;
	actorUserId: number;
	/** Privileged evidence on the returned statement; see module header. */
	includePrivileged?: boolean;
}

/**
 * Close billing for one project and work month, freezing every covering
 * deployment's confirmed hours, applicable rate and amount into snapshot
 * lines. Missing or unconfirmed hours, or a missing client rate, block the
 * close (409 with the first blocker code; the statement names them all).
 * Closing after payroll finalization is allowed; the shared hours freeze
 * from the first close (either side) is enforced by the #519 writers under
 * the same locks. The caller owns the transaction and its Finance
 * authorization. Locks run -> project -> employees ascending ->
 * deployments -> reports -> rates/close.
 */
export async function closeDeputationBilling(
	executor: DeputationBillingExecutor,
	input: CloseDeputationBillingInput
): Promise<DeputationBillingStatement> {
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const parsed = requireMonth(input.month);

	const employeeIds = await coveringEmployeeIds(executor, projectId, parsed);
	await lockPayrollRunForMonth(executor, parsed);
	await lockDeputationBillingProjectRow(
		executor,
		projectId,
		input.projectKeyColumn
	);
	for (const employeeId of employeeIds) {
		await lockEmployeeRow(executor, employeeId);
	}
	const deployments = (
		await lockDeploymentsForProject(executor, projectId)
	).filter((deployment) => deploymentCoversMonth(deployment, parsed));
	const reports = await lockReportsForProjectMonth(executor, projectId, parsed);
	const reportsByDeployment = new Map<number, ReportView>();
	for (const report of reports) {
		reportsByDeployment.set(report.deployment_id, report);
	}

	const existingClose = await readCloseRow(executor, projectId, parsed);
	if (existingClose) {
		throw new DeputationBillingError(
			409,
			'billing_closed',
			`Billing for ${parsed.key} is already closed for this project`
		);
	}

	interface PendingLine {
		deployment: DeploymentRow;
		report: ReportView;
		rateText: string;
		rate: number;
		rateEffectiveMonth: string | null;
		amount: number;
	}
	const pending: PendingLine[] = [];
	const blockers: DeputationBillingBlocker[] = [];
	for (const deployment of deployments) {
		const report = reportsByDeployment.get(deployment.id) ?? null;
		const applicable = await readApplicableRate(
			executor,
			deployment.id,
			parsed.date,
			true
		);
		if (!report) {
			blockers.push({
				deployment_id: deployment.id,
				employee_id: deployment.employeeId,
				code: 'missing_hours',
			});
		} else if (report.state === 'unconfirmed') {
			blockers.push({
				deployment_id: deployment.id,
				employee_id: deployment.employeeId,
				code: 'unconfirmed_hours',
			});
		}
		if (applicable.rate === null || applicable.rateText === null) {
			blockers.push({
				deployment_id: deployment.id,
				employee_id: deployment.employeeId,
				code: 'missing_client_rate',
			});
		}
		if (report && applicable.rate !== null && applicable.rateText !== null) {
			pending.push({
				deployment,
				report,
				rateText: applicable.rateText,
				rate: applicable.rate,
				rateEffectiveMonth: applicable.effectiveMonth
					? `${applicable.effectiveMonth}-01`
					: null,
				amount: round2(mul(applicable.rate, report.hours)),
			});
		}
	}
	if (blockers.length > 0) {
		const first = blockers[0];
		throw new DeputationBillingError(
			409,
			first.code,
			`Billing for ${parsed.key} cannot close yet: ${blockers.length} blocker${blockers.length === 1 ? '' : 's'} (${[...new Set(blockers.map((b) => b.code))].join(', ')})`
		);
	}

	// Privileged snapshot evidence, frozen server-side at close time.
	const wages = await hourlyWagesForMonth(
		executor,
		[...new Set(deployments.map((d) => d.employeeId))],
		parsed
	);

	const db = drizzleDb(executor);
	const [closeResult] = await db.insert(clientBillingCloses).values({
		projectId,
		workYear: parsed.year,
		workMonth: parsed.month,
		month: parsed.date,
		closedBy: actorUserId,
	});
	const closeResultRow = closeResult as { insertId?: number };
	const closeId = closeResultRow.insertId ?? 0;
	if (!closeId) {
		throw new DeputationBillingError(
			500,
			'billing_close_failed',
			'Billing close could not be recorded'
		);
	}
	if (pending.length > 0) {
		await db.insert(clientBillingCloseLines).values(
			pending.map((line) => {
				const privileged = privilegedFields(
					line.report.hours,
					line.amount,
					wages.get(line.deployment.employeeId)
				);
				return {
					closeId,
					deploymentId: line.deployment.id,
					employeeId: line.deployment.employeeId,
					projectId,
					reportId: line.report.report_id,
					reportRevision: line.report.revision,
					reportFingerprint: line.report.fingerprint,
					hours: line.report.hours.toFixed(2),
					clientRate: line.rateText,
					clientAmount: line.amount.toFixed(2),
					rateEffectiveMonth: line.rateEffectiveMonth,
					wageRate:
						privileged.wage_rate !== null
							? privileged.wage_rate.toFixed(2)
							: null,
					employeeCost:
						privileged.employee_cost !== null
							? privileged.employee_cost.toFixed(2)
							: null,
					margin:
						privileged.margin !== null ? privileged.margin.toFixed(2) : null,
				};
			})
		);
	}

	const close = await readCloseRow(executor, projectId, parsed);
	if (!close) {
		throw new DeputationBillingError(
			500,
			'billing_close_failed',
			'Billing close could not be recorded'
		);
	}
	return closedStatement(
		executor,
		projectId,
		parsed,
		close,
		input.includePrivileged === true
	);
}

/**
 * The frozen close for one project/work month (#522 receipts, #523 closed-
 * period refusal), or null when billing is still open. Scoped closed-period
 * read: privileged wage/cost/margin evidence is nulled unless the caller
 * passes `includePrivileged` from its own server-side payroll:read check.
 */
export async function readClosedDeputationBilling(
	executor: DeputationBillingExecutor,
	projectId: number,
	month: string,
	options?: { includePrivileged?: boolean }
): Promise<ClosedDeputationBilling | null> {
	const project = requirePositiveId(projectId, 'project_id');
	const parsed = requireMonth(month);
	const close = await readCloseRow(executor, project, parsed);
	if (!close) return null;
	const includePrivileged = options?.includePrivileged === true;
	const lines = await readSnapshotLines(executor, close.id, includePrivileged);
	const { total_hours, total_client_amount } = totalsOf(lines);
	return {
		close_id: close.id,
		project_id: project,
		month: parsed.key,
		work_year: parsed.year,
		work_month: parsed.month,
		closed_by: close.closedBy,
		closed_at: close.closedAt,
		total_hours,
		total_client_amount: total_client_amount ?? 0,
		row_count: lines.length,
		lines: lines.map((line) => ({
			deployment_id: line.deployment_id,
			employee_id: line.employee_id,
			project_id: line.project_id,
			report_id: line.report_id,
			report_revision: line.report_revision,
			report_fingerprint: line.report_fingerprint,
			hours: line.hours,
			client_rate: line.client_rate,
			client_amount: line.client_amount,
			rate_effective_month: line.rate_effective_month,
			wage_rate: line.wage_rate,
			employee_cost: line.employee_cost,
			margin: line.margin,
		})),
	};
}
