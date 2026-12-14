/**
 * Legacy Project Manhours review and adoption (#523, ADR 0041).
 *
 * Legacy manhours live only inside the `projects.project_manhours_list`
 * JSON column, in two shapes: annual rows (`monthly_hours` keyed by
 * year-less month abbreviations such as `apr`, with row-level rates) and
 * month-grouped rows (`month` plus `entries`, each entry carrying its own
 * hours and bare `rate` wage). This module reviews those stored rows and,
 * for one explicitly confirmed work month, records an immutable adoption
 * decision in `legacy_manhour_adoptions`. It never writes the legacy list:
 * the stored column (and every amount read from it) stays exactly as
 * historically saved, and all values are re-read server-side under lock —
 * nothing submitted by the client is priced.
 *
 * ## Dispositions
 *
 * - `open` seeds an open period from the reviewed values on the same
 *   connection/transaction: a Client Deployment for the confirmed month
 *   when none covers it (an existing covering deployment for this project
 *   is reused; one for another project refuses), the stored hours as a
 *   Client Deployment Report (an explicit zero included; an existing
 *   report with different hours refuses rather than being rewritten), and
 *   the stored client rate as a dated Client Billing Rate when one is
 *   present and none yet applies (a different applicable rate refuses).
 *   Seeding never confirms the report — normal HR confirmation (#519)
 *   still applies — and never creates a second deployment, report or rate
 *   for values already canonical.
 * - `reconciliation_only` records the review decision and the stored
 *   snapshot values without seeding anything. Already-paid or billed
 *   months are reconciliation-only by construction (below).
 *
 * ## Closed periods and year ambiguity
 *
 * Annual `monthly_hours` keys carry no year, so the reviewer confirms the
 * exact work month in every POST; the server looks hours up by that
 * month's abbreviation and refuses (409 `source_month_mismatch`) when a
 * dated legacy entry belongs to a different month. An `open` adoption is
 * refused when the month's Payroll Run is finalized/paid (409
 * `payroll_closed`) or billing already closed the project month (409
 * `billing_closed`) — the shared hours are frozen by whichever closed
 * first (#519/#521). Missing hours refuse `open` (400 `hours_missing`);
 * an explicit zero is recorded evidence and seeds normally. A missing
 * client rate seeds hours only; billing later blocks on the missing rate
 * as usual, and the absence is stored as `null`, never zero.
 *
 * ## Employee and project association
 *
 * The source row sits in this project's stored list, which fixes the
 * project association. The POST `employee_id` is the reviewer's canonical
 * confirmation: it must be a live Employee, and when the stored row's
 * employee code or name resolves uniquely (or to a candidate set), the
 * confirmed employee must agree — a stored identity that resolves
 * elsewhere refuses (409 `employee_mismatch`) instead of silently
 * reassigning historical hours.
 *
 * ## Wage evidence
 *
 * The legacy wage (`rate_employee`/`rate_company`, entry `rate`) is
 * review evidence only: the caller may include it (and the dated Salary
 * Profile hourly wage covering the month, via the same batch resolution
 * payroll uses) solely behind a server-side `payroll:read` check in the
 * route. It is snapshotted into the adoption ledger at decision time and
 * is never written into the project, a deployment, or a Salary Profile —
 * the Salary Profile keeps its own dated terms.
 *
 * ## Idempotency and locks
 *
 * One immutable ledger row per (project, source row, explicit work
 * month). Repeating the identical decision returns the original adoption
 * (`already_adopted: true`) with no writes — even after the period later
 * closes; the same source/month with a different employee, disposition,
 * evidence or stored source values refuses (409 `already_adopted` /
 * `source_changed`). Writers lock in the shared ADR 0041 order inside the
 * caller's transaction: the month's Payroll Run row, then the project row
 * (via `lockDeputationBillingProjectRow`), then the adoption ledger row,
 * then the employee row. Holding the project row serializes adoptions
 * for one project, and the ledger's unique key is the backstop, so
 * concurrent identical POSTs converge on one row. The existing #519/#521
 * commands re-take the same locks re-entrantly on this connection.
 */

import { createHash } from 'node:crypto';

import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import {
	date,
	decimal,
	int,
	mysqlTable,
	timestamp,
	tinyint,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

import {
	loadSalaryProfileBatch,
	type SalaryDirectoryDb,
	type SalaryPeriod,
} from '@/lib/salary-profile-directory';
import { salaryPeriodBounds } from '@/lib/salary-profile-timeline';
import { parseManhoursRows } from '@/lib/project-rights/writes';
import {
	createClientDeployment,
	normalizeClientHours,
	parseClientDeploymentMonth,
	readClientDeploymentForMonth,
	recordClientDeploymentHours,
	type ClientDeploymentExecutor,
	type ParsedClientDeploymentMonth,
} from '@/server/client-deployments';
import {
	isDeputationBillingClosed,
	lockDeputationBillingProjectRow,
	normalizeClientRate,
	readClientBillingRateForMonth,
	setClientBillingRate,
} from '@/server/deputation-billing';

export type LegacyManhourAdoptionExecutor = ClientDeploymentExecutor;

export class LegacyManhourAdoptionError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'LegacyManhourAdoptionError';
		this.status = status;
		this.code = code;
	}
}

type DbRow = Record<string, unknown>;

/**
 * Drizzle mapping for the adoption ledger. Partial schema: the table is
 * authored by the custom forward migration
 * (`drizzle/*_legacy_manhour_adoption`), not generated from this file.
 * `legacy_hours` / `legacy_client_rate` / `legacy_wage_rate` are the
 * stored snapshot at decision time: `null` means the legacy row carried
 * no value for the confirmed month, never an implicit zero.
 */
export const legacyManhourAdoptions = mysqlTable(
	'legacy_manhour_adoptions',
	{
		id: int('id').primaryKey().autoincrement(),
		/** Canonical numeric projects row key, as used by client deployments. */
		projectId: int('project_id').notNull(),
		/** Opaque stored-row token echoed from the review payload. */
		legacyRowId: varchar('legacy_row_id', { length: 191 }).notNull(),
		/** SHA-256 of the stored source row + confirmed month. */
		sourceFingerprint: varchar('source_fingerprint', { length: 64 }).notNull(),
		employeeId: int('employee_id').notNull(),
		workYear: int('work_year').notNull(),
		workMonth: int('work_month').notNull(),
		/** Confirmed work month (YYYY-MM-01). */
		month: date('month', { mode: 'string' }).notNull(),
		disposition: varchar('disposition', { length: 32 }).notNull(),
		evidenceReference: varchar('evidence_reference', { length: 512 }).notNull(),
		legacyHours: decimal('legacy_hours', {
			precision: 12,
			scale: 2,
			mode: 'string',
		}),
		legacyClientRate: decimal('legacy_client_rate', {
			precision: 14,
			scale: 2,
			mode: 'string',
		}),
		legacyWageRate: decimal('legacy_wage_rate', {
			precision: 14,
			scale: 2,
			mode: 'string',
		}),
		deploymentId: int('deployment_id'),
		reportId: int('report_id'),
		adoptedBy: int('adopted_by').notNull(),
		isDelete: tinyint('isDelete').notNull().default(0),
		adoptedAt: timestamp('adopted_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		uniqueIndex('uk_legacy_manhour_adoption_source_month').on(
			table.projectId,
			table.legacyRowId,
			table.workYear,
			table.workMonth,
			table.isDelete
		),
	]
);

export type LegacyManhourDisposition = 'open' | 'reconciliation_only';

export type LegacyEmployeeMatch = 'matched' | 'ambiguous' | 'unmatched';

export interface LegacyManhourAdoptionView {
	disposition: LegacyManhourDisposition;
	month: string;
	evidence_reference: string;
	adopted_by: number;
	adopted_at: string | null;
	deployment_id: number | null;
}

/**
 * One original stored row, projected for review. Wage keys
 * (`rate_employee`, `salary_profile_hourly_wage`, `salary_profile_id`)
 * exist only when the caller passed `includeWage` from a server-side
 * `payroll:read` check; otherwise they are absent keys, not nulls.
 */
export interface LegacyManhourReviewRow {
	legacy_row_id: string;
	employee_id: number | null;
	employee_code: string | null;
	employee_name: string | null;
	employee_match: LegacyEmployeeMatch;
	source_month_key: string | null;
	hours: number | null;
	rate_client: number | null;
	rate_employee?: number | null;
	salary_profile_hourly_wage?: number | null;
	salary_profile_id?: number | null;
	disposition_hint: LegacyManhourDisposition;
	adoption: LegacyManhourAdoptionView | null;
}

export interface AdoptLegacyManhourResult {
	adoption_id: number;
	legacy_row_id: string;
	employee_id: number;
	month: string;
	disposition: LegacyManhourDisposition;
	evidence_reference: string;
	already_adopted: boolean;
	deployment_id: number | null;
	report_id: number | null;
	seeded_hours: boolean;
	seeded_client_rate: boolean;
	adopted_by: number;
	adopted_at: string | null;
}

const MONTH_ABBREVIATIONS = [
	'jan',
	'feb',
	'mar',
	'apr',
	'may',
	'jun',
	'jul',
	'aug',
	'sep',
	'oct',
	'nov',
	'dec',
] as const;

const MONTH_LABELS: Record<string, number> = {
	january: 1,
	jan: 1,
	february: 2,
	feb: 2,
	march: 3,
	mar: 3,
	april: 4,
	apr: 4,
	may: 5,
	june: 6,
	jun: 6,
	july: 7,
	jul: 7,
	august: 8,
	aug: 8,
	september: 9,
	sept: 9,
	sep: 9,
	october: 10,
	oct: 10,
	november: 11,
	nov: 11,
	december: 12,
	dec: 12,
};

const MAX_EVIDENCE_LENGTH = 512;
const MAX_LEGACY_ROW_ID_LENGTH = 191;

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
	const value = Number(row[key] ?? 0);
	return Number.isFinite(value) ? value : 0;
}

async function runRows(
	executor: LegacyManhourAdoptionExecutor,
	sqlText: string,
	params: unknown[]
): Promise<DbRow[]> {
	const run = executor.query ?? executor.execute;
	if (!run) {
		throw new LegacyManhourAdoptionError(
			500,
			'executor_unavailable',
			'A database executor is required'
		);
	}
	const [rows] = await run.call(executor, sqlText, params);
	return Array.isArray(rows) ? (rows as DbRow[]) : [];
}

function drizzleDb(executor: LegacyManhourAdoptionExecutor) {
	return drizzle({ client: executor as unknown as PoolConnection });
}

function requirePositiveId(value: number, field: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new LegacyManhourAdoptionError(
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
		throw new LegacyManhourAdoptionError(
			400,
			'invalid_month',
			'month must be a YYYY-MM month'
		);
	}
	return parsed;
}

function presentText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	return text === '' ? null : text;
}

/** First present (including explicit zero) value among candidate keys. */
function firstPresent(
	row: Record<string, unknown>,
	keys: readonly string[]
): unknown {
	for (const key of keys) {
		if (!(key in row)) continue;
		const value = row[key];
		if (value === null || value === undefined) continue;
		if (typeof value === 'string' && value.trim() === '') continue;
		return value;
	}
	return undefined;
}

/** Normalize a stored rate-like value; present-but-invalid reads missing. */
function storedAmount(value: unknown): string | null {
	if (value === undefined) return null;
	return normalizeClientRate(value);
}

function hoursOrNull(value: unknown): number | null {
	if (value === undefined) return null;
	const text = normalizeClientHours(value);
	return text === null ? null : Number(text);
}

interface SourceMonthLabel {
	month: number;
	year: number | null;
}

function parseSourceMonthLabel(value: unknown): SourceMonthLabel | null {
	const text = presentText(value);
	if (!text) return null;
	const dated = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(text);
	if (dated) {
		const year = Number(dated[1]);
		const month = Number(dated[2]);
		if (month >= 1 && month <= 12) return { month, year };
		return null;
	}
	const named = MONTH_LABELS[text.toLowerCase()];
	return named ? { month: named, year: null } : null;
}

function monthAbbrevOf(parsed: ParsedClientDeploymentMonth): string {
	return MONTH_ABBREVIATIONS[parsed.month - 1];
}

interface SourceRow {
	legacyRowId: string;
	kind: 'annual' | 'entry';
	/** The annual row object, or the entry object for grouped rows. */
	row: Record<string, unknown>;
	/** Grouped parent `month` as stored; null for annual rows. */
	parentMonthLabel: string | null;
	storedEmployeeText: string | null;
	storedEmployeeName: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Flatten the stored list into addressable source rows. Tokens are stable
 * for an unchanged stored list: stored ids anchor a token when unique,
 * positions anchor the rest. The adoption fingerprint (not the token) is
 * what detects a changed stored row on replay.
 */
function flattenSourceRows(storedValue: unknown): SourceRow[] {
	const parsed = parseManhoursRows(storedValue);
	if (parsed === null) return [];

	const idCounts = new Map<string, number>();
	for (const row of parsed) {
		if (!isRecord(row)) continue;
		const idText = presentText(row.id);
		if (idText) idCounts.set(idText, (idCounts.get(idText) ?? 0) + 1);
	}

	const rows: SourceRow[] = [];
	parsed.forEach((row, index) => {
		if (!isRecord(row)) return;
		if (Array.isArray(row.entries)) {
			const parentMonthLabel = presentText(row.month);
			row.entries.forEach((entry, entryIndex) => {
				if (!isRecord(entry)) return;
				const entryId = presentText(entry.id);
				rows.push({
					legacyRowId: entryId
						? `eid:${index}:${entryId}`
						: `eidx:${index}:${entryIndex}`,
					kind: 'entry',
					row: entry,
					parentMonthLabel,
					storedEmployeeText:
						presentText(entry.employee_id) ??
						presentText(entry.source_employee_id),
					storedEmployeeName:
						presentText(entry.employee_name) ??
						presentText(entry.name) ??
						presentText(entry.name_of_engineer_designer),
				});
			});
			return;
		}
		const idText = presentText(row.id);
		rows.push({
			legacyRowId:
				idText && idCounts.get(idText) === 1 ? `id:${idText}` : `idx:${index}`,
			kind: 'annual',
			row,
			parentMonthLabel: null,
			storedEmployeeText:
				presentText(row.employee_id) ?? presentText(row.source_employee_id),
			storedEmployeeName:
				presentText(row.employee_name) ??
				presentText(row.name) ??
				presentText(row.name_of_engineer_designer),
		});
	});
	return rows;
}

/**
 * Whether a dated/grouped source row belongs to the confirmed month.
 * Dated parents must match year and month; undated parents (a stored
 * month name) match on month-of-year, leaving the year to confirmation.
 */
function sourceMonthError(
	source: SourceRow,
	parsed: ParsedClientDeploymentMonth
): boolean {
	if (source.kind === 'annual') return false;
	const label = parseSourceMonthLabel(source.parentMonthLabel);
	if (!label) return true;
	if (label.month !== parsed.month) return true;
	return label.year !== null && label.year !== parsed.year;
}

/** Raw stored hours value for the confirmed month, or undefined if absent. */
function storedHoursRaw(
	source: SourceRow,
	parsed: ParsedClientDeploymentMonth
): unknown {
	if (source.kind === 'entry') {
		return 'hours' in source.row ? source.row.hours : undefined;
	}
	const monthly = source.row.monthly_hours;
	if (!isRecord(monthly)) return undefined;
	for (const [key, value] of Object.entries(monthly)) {
		const label = parseSourceMonthLabel(key);
		if (!label || label.month !== parsed.month) continue;
		if (label.year !== null && label.year !== parsed.year) continue;
		return value;
	}
	return undefined;
}

/** The stored month key a row matched, for display (`"apr"`, `"2026-04"`). */
function sourceMonthKeyOf(
	source: SourceRow,
	parsed: ParsedClientDeploymentMonth
): string {
	if (source.kind === 'entry') {
		return source.parentMonthLabel ?? parsed.key;
	}
	const monthly = source.row.monthly_hours;
	if (isRecord(monthly)) {
		for (const key of Object.keys(monthly)) {
			const label = parseSourceMonthLabel(key);
			if (!label || label.month !== parsed.month) continue;
			if (label.year !== null && label.year !== parsed.year) continue;
			return key;
		}
	}
	return monthAbbrevOf(parsed);
}

function storedClientRateNorm(source: SourceRow): string | null {
	return storedAmount(firstPresent(source.row, ['rate_client', 'rate_accent']));
}

function storedWageNorm(source: SourceRow): string | null {
	return storedAmount(
		firstPresent(source.row, ['rate_employee', 'rate_company', 'rate'])
	);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value) ?? 'null';
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(',')}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries
		.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
		.join(',')}}`;
}

function sourceFingerprint(
	source: SourceRow,
	parsed: ParsedClientDeploymentMonth
): string {
	const payload = stableStringify({
		kind: source.kind,
		parent_month: source.parentMonthLabel,
		row: source.row,
		month: parsed.key,
	});
	return createHash('sha256').update(payload).digest('hex');
}

interface EmployeeCandidate {
	id: number;
	code: string | null;
	name: string | null;
}

interface EmployeeResolution {
	state: LegacyEmployeeMatch;
	employee_id: number | null;
	code: string | null;
	candidate_ids: number[];
}

const EMPLOYEE_RESOLUTION_COLUMNS = `id, employee_id AS employee_code,
	first_name, last_name`;

function employeeFromRow(row: DbRow): EmployeeCandidate | null {
	const id = rowNumber(row, 'id');
	if (!Number.isInteger(id) || id <= 0) return null;
	const first = presentText(row.first_name);
	const last = presentText(row.last_name);
	return {
		id,
		code: rowText(row, 'employee_code'),
		name: [first, last].filter(Boolean).join(' ') || null,
	};
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * Resolve each source row's stored employee identity against live
 * Employees: employee code or numeric id first, then full name. A unique
 * hit is `matched`, several hits `ambiguous`, none `unmatched`.
 */
async function resolveSourceEmployees(
	executor: LegacyManhourAdoptionExecutor,
	sources: SourceRow[]
): Promise<Map<string, EmployeeResolution>> {
	const codes = new Set<string>();
	const numericIds = new Set<number>();
	const names = new Set<string>();
	for (const source of sources) {
		if (source.storedEmployeeText) {
			codes.add(source.storedEmployeeText);
			if (/^\d+$/.test(source.storedEmployeeText)) {
				numericIds.add(Number(source.storedEmployeeText));
			}
		}
		if (source.storedEmployeeName) {
			names.add(source.storedEmployeeName.toLowerCase());
		}
	}

	const byCode = new Map<string, EmployeeCandidate[]>();
	const byId = new Map<number, EmployeeCandidate[]>();
	const byName = new Map<string, EmployeeCandidate[]>();
	const addCandidate = (
		map: Map<string, EmployeeCandidate[]>,
		key: string,
		candidate: EmployeeCandidate
	) => {
		const list = map.get(key) ?? [];
		if (!list.some((entry) => entry.id === candidate.id)) list.push(candidate);
		map.set(key, list);
	};

	if (codes.size > 0) {
		const codeList = [...codes];
		const rows = await runRows(
			executor,
			`SELECT ${EMPLOYEE_RESOLUTION_COLUMNS} FROM employees
			 WHERE isDelete = 0 AND employee_id IN (${placeholders(codeList.length)})`,
			codeList
		);
		for (const row of rows) {
			const candidate = employeeFromRow(row);
			const code = rowText(row, 'employee_code');
			if (candidate && code) addCandidate(byCode, code, candidate);
		}
	}
	if (numericIds.size > 0) {
		const idList = [...numericIds];
		const rows = await runRows(
			executor,
			`SELECT ${EMPLOYEE_RESOLUTION_COLUMNS} FROM employees
			 WHERE isDelete = 0 AND id IN (${placeholders(idList.length)})`,
			idList
		);
		for (const row of rows) {
			const candidate = employeeFromRow(row);
			if (candidate) byId.set(candidate.id, [candidate]);
		}
	}
	if (names.size > 0) {
		const nameList = [...names];
		const rows = await runRows(
			executor,
			`SELECT ${EMPLOYEE_RESOLUTION_COLUMNS} FROM employees
			 WHERE isDelete = 0
			   AND LOWER(CONCAT_WS(' ', first_name, last_name)) IN (${placeholders(nameList.length)})`,
			nameList
		);
		for (const row of rows) {
			const candidate = employeeFromRow(row);
			if (candidate?.name) {
				addCandidate(byName, candidate.name.toLowerCase(), candidate);
			}
		}
	}

	const resolutions = new Map<string, EmployeeResolution>();
	for (const source of sources) {
		let candidates: EmployeeCandidate[] = [];
		if (source.storedEmployeeText) {
			const codeHits = byCode.get(source.storedEmployeeText) ?? [];
			const idHits = /^\d+$/.test(source.storedEmployeeText)
				? (byId.get(Number(source.storedEmployeeText)) ?? [])
				: [];
			const merged = new Map<number, EmployeeCandidate>();
			for (const hit of [...codeHits, ...idHits]) merged.set(hit.id, hit);
			candidates = [...merged.values()];
		}
		if (candidates.length === 0 && source.storedEmployeeName) {
			candidates = byName.get(source.storedEmployeeName.toLowerCase()) ?? [];
		}
		const candidateIds = candidates.map((candidate) => candidate.id);
		resolutions.set(source.legacyRowId, {
			state:
				candidateIds.length === 1
					? 'matched'
					: candidateIds.length > 1
						? 'ambiguous'
						: 'unmatched',
			employee_id: candidateIds.length === 1 ? candidateIds[0] : null,
			code: candidates.length === 1 ? candidates[0].code : null,
			candidate_ids: candidateIds,
		});
	}
	return resolutions;
}

interface PayrollRunState {
	present: boolean;
	locked: boolean;
}

async function readPayrollRunState(
	executor: LegacyManhourAdoptionExecutor,
	parsed: ParsedClientDeploymentMonth,
	forUpdate: boolean
): Promise<PayrollRunState> {
	const rows = await runRows(
		executor,
		`SELECT id, month, year, run_number, status
		 FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
		[parsed.month, parsed.year]
	);
	if (!rows[0]) return { present: false, locked: false };
	const status = rowText(rows[0], 'status') ?? '';
	return { present: true, locked: status === 'finalized' || status === 'paid' };
}

/** Lock step 2: the canonical employee row. */
async function lockEmployeeRow(
	executor: LegacyManhourAdoptionExecutor,
	employeeId: number
): Promise<void> {
	const rows = await runRows(
		executor,
		`SELECT id FROM employees WHERE id = ? AND isDelete = 0 FOR UPDATE`,
		[employeeId]
	);
	if (rows.length === 0) {
		throw new LegacyManhourAdoptionError(
			404,
			'employee_not_found',
			'Employee not found'
		);
	}
}

interface LedgerRow {
	id: number;
	employeeId: number;
	disposition: LegacyManhourDisposition;
	evidenceReference: string;
	sourceFingerprint: string;
	deploymentId: number | null;
	reportId: number | null;
	adoptedBy: number;
	adoptedAt: string | null;
}

function ledgerFromRow(row: DbRow): LedgerRow {
	const deploymentId = rowNumber(row, 'deployment_id');
	const reportId = rowNumber(row, 'report_id');
	return {
		id: rowNumber(row, 'id'),
		employeeId: rowNumber(row, 'employee_id'),
		disposition:
			rowText(row, 'disposition') === 'reconciliation_only'
				? 'reconciliation_only'
				: 'open',
		evidenceReference: rowText(row, 'evidence_reference') ?? '',
		sourceFingerprint: rowText(row, 'source_fingerprint') ?? '',
		deploymentId: deploymentId > 0 ? deploymentId : null,
		reportId: reportId > 0 ? reportId : null,
		adoptedBy: rowNumber(row, 'adopted_by'),
		adoptedAt: rowTimestamp(row, 'adopted_at'),
	};
}

const LEDGER_COLUMNS = `id, project_id, legacy_row_id, source_fingerprint,
	employee_id, work_year, work_month, disposition, evidence_reference,
	legacy_hours, legacy_client_rate, legacy_wage_rate,
	deployment_id, report_id, adopted_by, adopted_at`;

async function readLedgerRow(
	executor: LegacyManhourAdoptionExecutor,
	projectId: number,
	legacyRowId: string,
	parsed: ParsedClientDeploymentMonth,
	forUpdate: boolean
): Promise<LedgerRow | null> {
	const rows = await runRows(
		executor,
		`SELECT ${LEDGER_COLUMNS} FROM legacy_manhour_adoptions
		 WHERE project_id = ? AND legacy_row_id = ?
		   AND work_year = ? AND work_month = ? AND isDelete = 0
		 LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
		[projectId, legacyRowId, parsed.year, parsed.month]
	);
	return rows[0] ? ledgerFromRow(rows[0]) : null;
}

function adoptionResultFromLedger(
	ledger: LedgerRow,
	input: {
		legacyRowId: string;
		month: string;
		alreadyAdopted: boolean;
		seededHours: boolean;
		seededClientRate: boolean;
	}
): AdoptLegacyManhourResult {
	return {
		adoption_id: ledger.id,
		legacy_row_id: input.legacyRowId,
		employee_id: ledger.employeeId,
		month: input.month,
		disposition: ledger.disposition,
		evidence_reference: ledger.evidenceReference,
		already_adopted: input.alreadyAdopted,
		deployment_id: ledger.deploymentId,
		report_id: ledger.reportId,
		seeded_hours: input.seededHours,
		seeded_client_rate: input.seededClientRate,
		adopted_by: ledger.adoptedBy,
		adopted_at: ledger.adoptedAt,
	};
}

export interface ListLegacyManhourReviewsInput {
	/** Canonical numeric projects row key. */
	projectId: number;
	projectKeyColumn?: 'id' | 'project_id';
	/** Candidate explicit work month, YYYY-MM. */
	month: string;
	/** Route sets this only from a server-side payroll:read check. */
	includeWage: boolean;
}

/**
 * The original stored rows for one candidate work month, projected for
 * review. Annual rows match by month-of-year (their keys carry no year —
 * the POST month confirms it); dated grouped entries match their exact
 * month. `disposition_hint` is `reconciliation_only` when the candidate
 * month's payroll already finalized/paid or billing already closed.
 */
export async function listLegacyManhourReviews(
	executor: LegacyManhourAdoptionExecutor,
	input: ListLegacyManhourReviewsInput
): Promise<{ month: string; rows: LegacyManhourReviewRow[] }> {
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const parsed = requireMonth(input.month);
	const keyColumn =
		input.projectKeyColumn === 'project_id' ? 'project_id' : 'id';

	const projectRows = await runRows(
		executor,
		`SELECT project_manhours_list FROM projects
		 WHERE ${keyColumn} = ? AND isDelete = 0 LIMIT 1`,
		[projectId]
	);
	if (!projectRows[0]) {
		throw new LegacyManhourAdoptionError(
			404,
			'project_not_found',
			'Project not found'
		);
	}

	const sources = flattenSourceRows(
		projectRows[0].project_manhours_list
	).filter((source) => !sourceMonthError(source, parsed));
	const resolutions = await resolveSourceEmployees(executor, sources);

	const payrollRun = await readPayrollRunState(executor, parsed, false);
	const billingClosed = await isDeputationBillingClosed(
		executor,
		projectId,
		parsed.key
	);
	const dispositionHint: LegacyManhourDisposition =
		payrollRun.locked || billingClosed ? 'reconciliation_only' : 'open';

	const ledgerRows = await runRows(
		executor,
		`SELECT ${LEDGER_COLUMNS} FROM legacy_manhour_adoptions
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0`,
		[projectId, parsed.year, parsed.month]
	);
	const adoptions = new Map<string, LedgerRow>();
	for (const row of ledgerRows) {
		const token = rowText(row, 'legacy_row_id');
		if (token) adoptions.set(token, ledgerFromRow(row));
	}

	const salaryWages = new Map<
		number,
		{ hourly_wage: number | null; salary_profile_id: number | null }
	>();
	if (input.includeWage) {
		const employeeIds = [
			...new Set(
				sources
					.map((source) => resolutions.get(source.legacyRowId)?.employee_id)
					.filter((id): id is number => id !== null && id !== undefined)
			),
		];
		if (employeeIds.length > 0) {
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
					salaryWages.set(employeeId, {
						hourly_wage: entry?.pay_terms.hourly_wage ?? null,
						salary_profile_id:
							entry?.source === 'employee_salary_profile'
								? (entry.agreement_id ?? null)
								: null,
					});
				}
			} catch {
				// Unavailable wage evidence stays null for every employee.
			}
		}
	}

	const rows: LegacyManhourReviewRow[] = sources.map((source) => {
		const resolution = resolutions.get(source.legacyRowId) ?? {
			state: 'unmatched' as const,
			employee_id: null,
			code: null,
			candidate_ids: [],
		};
		const ledger = adoptions.get(source.legacyRowId) ?? null;
		const wageNorm = storedWageNorm(source);
		const clientRateNorm = storedClientRateNorm(source);
		const salary =
			resolution.employee_id !== null
				? salaryWages.get(resolution.employee_id)
				: undefined;
		return {
			legacy_row_id: source.legacyRowId,
			employee_id: resolution.employee_id,
			employee_code: resolution.code ?? source.storedEmployeeText,
			employee_name: source.storedEmployeeName,
			employee_match: resolution.state,
			source_month_key: sourceMonthKeyOf(source, parsed),
			hours: hoursOrNull(storedHoursRaw(source, parsed)),
			rate_client: clientRateNorm === null ? null : Number(clientRateNorm),
			...(input.includeWage
				? {
						rate_employee: wageNorm === null ? null : Number(wageNorm),
						salary_profile_hourly_wage: salary?.hourly_wage ?? null,
						salary_profile_id: salary?.salary_profile_id ?? null,
					}
				: {}),
			disposition_hint: dispositionHint,
			adoption: ledger
				? {
						disposition: ledger.disposition,
						month: parsed.key,
						evidence_reference: ledger.evidenceReference,
						adopted_by: ledger.adoptedBy,
						adopted_at: ledger.adoptedAt,
						deployment_id: ledger.deploymentId,
					}
				: null,
		};
	});

	return { month: parsed.key, rows };
}

export interface AdoptLegacyManhourInput {
	/** Canonical numeric projects row key. */
	projectId: number;
	projectKeyColumn?: 'id' | 'project_id';
	legacyRowId: string;
	/** Canonical employees.id confirmed by the reviewer. */
	employeeId: number;
	/** Explicit confirmed work month, YYYY-MM. */
	month: string;
	disposition: LegacyManhourDisposition;
	evidenceReference: string;
	actorUserId: number;
}

/**
 * Record one immutable adoption decision for a stored legacy row, under
 * the shared lock order on the caller's transaction. See the module
 * header for disposition, closed-period, association and idempotency
 * rules. The caller owns authorization and the transaction.
 */
export async function adoptLegacyManhour(
	executor: LegacyManhourAdoptionExecutor,
	input: AdoptLegacyManhourInput
): Promise<AdoptLegacyManhourResult> {
	const projectId = requirePositiveId(input.projectId, 'project_id');
	const employeeId = requirePositiveId(input.employeeId, 'employee_id');
	const actorUserId = requirePositiveId(input.actorUserId, 'actor_user_id');
	const parsed = requireMonth(input.month);
	const legacyRowId = presentText(input.legacyRowId);
	if (!legacyRowId || legacyRowId.length > MAX_LEGACY_ROW_ID_LENGTH) {
		throw new LegacyManhourAdoptionError(
			400,
			'invalid_input',
			'legacy_row_id must be a non-empty identifier'
		);
	}
	if (
		input.disposition !== 'open' &&
		input.disposition !== 'reconciliation_only'
	) {
		throw new LegacyManhourAdoptionError(
			400,
			'invalid_input',
			'disposition must be open or reconciliation_only'
		);
	}
	const evidenceReference = presentText(input.evidenceReference);
	if (!evidenceReference || evidenceReference.length > MAX_EVIDENCE_LENGTH) {
		throw new LegacyManhourAdoptionError(
			400,
			'invalid_input',
			'evidence_reference must be a non-empty reference'
		);
	}
	const keyColumn =
		input.projectKeyColumn === 'project_id' ? 'project_id' : 'id';

	// Lock step 0: the month's Payroll Run row. Its status is judged below
	// (after the idempotency replay check, which must succeed even once
	// the period has since closed).
	const payrollRun = await readPayrollRunState(executor, parsed, true);
	// Lock step 1: the project row, which also serializes adoptions.
	await lockDeputationBillingProjectRow(executor, projectId, keyColumn);

	const projectRows = await runRows(
		executor,
		`SELECT project_manhours_list FROM projects
		 WHERE ${keyColumn} = ? AND isDelete = 0 FOR UPDATE`,
		[projectId]
	);
	if (!projectRows[0]) {
		throw new LegacyManhourAdoptionError(
			404,
			'project_not_found',
			'Project not found'
		);
	}
	const source = flattenSourceRows(projectRows[0].project_manhours_list).find(
		(candidate) => candidate.legacyRowId === legacyRowId
	);
	if (!source) {
		throw new LegacyManhourAdoptionError(
			404,
			'legacy_row_not_found',
			'Legacy manhour row not found for this project'
		);
	}
	if (sourceMonthError(source, parsed)) {
		throw new LegacyManhourAdoptionError(
			409,
			'source_month_mismatch',
			`The legacy row does not belong to ${parsed.key}; confirm the exact work month`
		);
	}
	const fingerprint = sourceFingerprint(source, parsed);

	// Immutable replay: an identical decision returns the original row
	// with no writes; any variation conflicts instead of overwriting.
	const existingLedger = await readLedgerRow(
		executor,
		projectId,
		legacyRowId,
		parsed,
		true
	);
	if (existingLedger) {
		if (
			existingLedger.employeeId === employeeId &&
			existingLedger.disposition === input.disposition &&
			existingLedger.evidenceReference === evidenceReference &&
			existingLedger.sourceFingerprint === fingerprint
		) {
			return adoptionResultFromLedger(existingLedger, {
				legacyRowId,
				month: parsed.key,
				alreadyAdopted: true,
				seededHours: false,
				seededClientRate: false,
			});
		}
		throw new LegacyManhourAdoptionError(
			409,
			'already_adopted',
			'This legacy row was already reviewed for this month with different terms'
		);
	}

	// Lock step 2: the confirmed employee, then the canonical association
	// check against the stored identity.
	await lockEmployeeRow(executor, employeeId);
	const resolutions = await resolveSourceEmployees(executor, [source]);
	const resolution = resolutions.get(source.legacyRowId);
	if (resolution && resolution.candidate_ids.length > 0) {
		if (!resolution.candidate_ids.includes(employeeId)) {
			throw new LegacyManhourAdoptionError(
				409,
				'employee_mismatch',
				'The confirmed employee does not match the employee stored on the legacy row'
			);
		}
	}

	const hoursNorm = storedAmountHours(source, parsed);
	const clientRateNorm = storedClientRateNorm(source);
	const wageNorm = storedWageNorm(source);

	let deploymentId: number | null = null;
	let reportId: number | null = null;
	let seededHours = false;
	let seededClientRate = false;

	if (input.disposition === 'open') {
		if (hoursNorm === null) {
			throw new LegacyManhourAdoptionError(
				400,
				'hours_missing',
				`The legacy row carries no hours for ${parsed.key}; record explicit hours before adopting as open`
			);
		}
		if (payrollRun.locked) {
			throw new LegacyManhourAdoptionError(
				409,
				'payroll_closed',
				`Payroll is already closed for ${parsed.key}; this row can only be recorded as reconciliation_only`
			);
		}
		const billingClosed = await isDeputationBillingClosed(
			executor,
			projectId,
			parsed.key
		);
		if (billingClosed) {
			throw new LegacyManhourAdoptionError(
				409,
				'billing_closed',
				`Billing is already closed for ${parsed.key}; this row can only be recorded as reconciliation_only`
			);
		}

		// Seed through the existing #519/#521 commands on this connection.
		const covering = await readClientDeploymentForMonth(
			executor,
			employeeId,
			parsed.key
		);
		if (covering && covering.project_id !== projectId) {
			throw new LegacyManhourAdoptionError(
				409,
				'deployment_overlap',
				`Employee already has a client deployment covering ${parsed.key} on another project`
			);
		}
		if (covering) {
			deploymentId = covering.deployment_id;
			if (covering.state !== 'missing') {
				if (covering.hours !== Number(hoursNorm)) {
					throw new LegacyManhourAdoptionError(
						409,
						'existing_report_differs',
						`A client report for ${parsed.key} already exists with different hours; reconcile instead of overwriting it`
					);
				}
				reportId = covering.report_id;
			}
		} else {
			const created = await createClientDeployment(executor, {
				employeeId,
				projectId,
				projectKeyColumn: keyColumn,
				startMonth: parsed.key,
				endMonth: parsed.key,
				actorUserId,
			});
			deploymentId = created.deployment_id;
		}

		if (reportId === null) {
			const report = await recordClientDeploymentHours(executor, {
				deploymentId,
				expectedProjectId: projectId,
				projectKeyColumn: keyColumn,
				month: parsed.key,
				hours: hoursNorm,
				actorUserId,
			});
			reportId = report.report_id;
			seededHours = true;
		}

		if (clientRateNorm !== null) {
			const applicable = await readClientBillingRateForMonth(
				executor,
				deploymentId,
				parsed.key
			);
			if (applicable && applicable.rate !== Number(clientRateNorm)) {
				throw new LegacyManhourAdoptionError(
					409,
					'client_rate_conflict',
					`A different client rate already applies for ${parsed.key}; reconcile instead of replacing it`
				);
			}
			if (!applicable) {
				await setClientBillingRate(executor, {
					projectId,
					projectKeyColumn: keyColumn,
					deploymentId,
					effectiveMonth: parsed.key,
					rate: clientRateNorm,
					actorUserId,
				});
				seededClientRate = true;
			}
		}
	}

	let adoptionId = 0;
	try {
		const db = drizzleDb(executor);
		const [result] = await db.insert(legacyManhourAdoptions).values({
			projectId,
			legacyRowId,
			sourceFingerprint: fingerprint,
			employeeId,
			workYear: parsed.year,
			workMonth: parsed.month,
			month: parsed.date,
			disposition: input.disposition,
			evidenceReference,
			legacyHours: hoursNorm,
			legacyClientRate: clientRateNorm,
			legacyWageRate: wageNorm,
			deploymentId,
			reportId,
			adoptedBy: actorUserId,
		});
		adoptionId = (result as { insertId?: number })?.insertId ?? 0;
	} catch (error) {
		const message =
			error instanceof Error
				? `${error.message} ${(error as { cause?: { message?: string } }).cause?.message ?? ''}`
				: '';
		if (/duplicate entry/i.test(message)) {
			throw new LegacyManhourAdoptionError(
				409,
				'already_adopted',
				'This legacy row was already reviewed for this month'
			);
		}
		throw error;
	}
	if (!adoptionId) {
		throw new LegacyManhourAdoptionError(
			500,
			'adoption_create_failed',
			'Legacy manhour adoption could not be recorded'
		);
	}

	return {
		adoption_id: adoptionId,
		legacy_row_id: legacyRowId,
		employee_id: employeeId,
		month: parsed.key,
		disposition: input.disposition,
		evidence_reference: evidenceReference,
		already_adopted: false,
		deployment_id: deploymentId,
		report_id: reportId,
		seeded_hours: seededHours,
		seeded_client_rate: seededClientRate,
		adopted_by: actorUserId,
		adopted_at: new Date().toISOString(),
	};
}

function storedAmountHours(
	source: SourceRow,
	parsed: ParsedClientDeploymentMonth
): string | null {
	const raw = storedHoursRaw(source, parsed);
	if (raw === undefined) return null;
	return normalizeClientHours(raw);
}
