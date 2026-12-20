/**
 * Later-month Frappe payroll corrections — caller-owned connections, ADR-0039/0040.
 *
 * A Payroll Correction never edits the paid slip it corrects. It records one
 * immutable signed earning/deduction line against an exact component of that
 * slip's `frappe_snapshot`, to be applied once as an Additional Salary line in
 * a later payroll month. The target month's slip is priced from the pending
 * lines (see {@link loadPendingFrappePayrollCorrections}); consumption happens
 * only when that slip is submitted (see
 * {@link consumeFrappePayrollCorrections}), so deleting a draft target slip
 * leaves the correction pending for a regenerated draft. Reopen/cancel of a
 * submitted target slip detaches its consumed corrections in the same
 * transaction (see {@link detachConsumedFrappePayrollCorrections}) because
 * `consumed_by_slip_id` is `ON DELETE RESTRICT`.
 *
 * Storage is the parent-owned `frappe_payroll_corrections` table (see the
 * migration handed to the integration owner). Amounts are signed target-slip
 * line amounts: a positive earning adds earnings, a negative earning recovers;
 * a positive deduction deducts more, a negative deduction refunds. Zero is
 * refused.
 *
 * Lock protocol (same order as payroll generation): the target month's
 * existing `payroll_runs` row first when one exists (never created here),
 * then the per-Employee mutex (`lockSalaryEmployees`), then the source slip
 * and correction rows `FOR UPDATE`. Writers run inside the caller's
 * transaction at READ COMMITTED (`SALARY_WRITE_ISOLATION`); the route owns
 * that transaction, as does the submission lifecycle for consumption.
 *
 * Former employees: when the employee's valid `exit_date` precedes the target
 * month, no later slip can carry the line (a Salary Slip requires an employee
 * on the target roster), so the correction is recorded as
 * `pending_former_employee` — explicitly awaiting an externally decided
 * finance settlement. It is never auto-consumed and no payment is attempted.
 * Reviewed canonical terms are still required for a consumable correction, for
 * the target month at the canonical anchor, because the target slip must be
 * able to price that employee.
 */

import { createHash } from 'node:crypto';

import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { R } from '@/lib/money';
import { isFrappeStatutoryComponentName } from './frappe-price';
import {
	lockSalaryEmployees,
	readSalaryAgreements,
	type SalaryStoreDb,
} from '@/lib/salary-profile-store';
import {
	normalizeSalaryMonth,
	resolveSalaryAgreementAt,
	salaryMonthAnchor,
	type SalaryProfileRow,
} from '@/lib/salary-profile-timeline';
import {
	FrappePayrollInputError,
	parseFrappePayTerms,
} from './frappe-input-store';
import { loadFrappeMonthWorkingDays } from './frappe-calendar';
import { deriveFrappeProfilePayroll } from './frappe-profile-terms';

/** Any caller-owned connection with the mysql2 `execute` surface. */
export type FrappePayrollCorrectionsDb = SalaryStoreDb;

/** Alias of {@link FrappePayrollCorrectionsDb}. */
export type FrappePayrollCorrectionDb = FrappePayrollCorrectionsDb;

export type FrappeCorrectionComponentType = 'earning' | 'deduction';

export type FrappeCorrectionStatus =
	| 'pending'
	| 'consumed'
	| 'pending_former_employee';

/** One immutable recorded correction, read back from `frappe_payroll_corrections`. */
export interface FrappePayrollCorrection {
	id: number;
	employee_id: number;
	source_slip_id: number;
	/** Source slip month as `YYYY-MM-01`. */
	source_month: string;
	component_name: string;
	component_abbreviation: string | null;
	component_type: FrappeCorrectionComponentType;
	component_taxable: boolean;
	/** Signed line amount to apply in the target slip (never zero). */
	amount: number;
	/** Target payroll month as `YYYY-MM-01`. */
	target_month: string;
	status: FrappeCorrectionStatus;
	idempotency_key: string;
	reason: string;
	recorded_by: number;
	recorded_at: string | null;
	consumed_by_slip_id: number | null;
	consumed_at: string | null;
}

/**
 * Pricing adapter input for one unconsumed correction. Generation turns an
 * `earning` line into an earnings row (and a `deduction` line into a
 * deductions row) with `amount`/`defaultAmount` both `amount`, the copied
 * abbreviation/taxable flag, and `additionalSalary: correction_id`.
 */
export interface FrappeCorrectionAdapterLine {
	correction_id: number;
	employee_id: number;
	source_slip_id: number;
	/** Source month as `YYYY-MM`. */
	source_month: string;
	/** Target month as `YYYY-MM`. */
	target_month: string;
	component_name: string;
	component_abbreviation: string | null;
	component_type: FrappeCorrectionComponentType;
	/** Signed line amount (never zero). */
	amount: number;
	taxable: boolean;
	/** Always true: the line is an Additional Salary line, never a wage head. */
	is_additional_salary: true;
}

export type FrappePayrollCorrectionErrorCode =
	| 'invalid_input'
	| 'employee_not_found'
	| 'slip_not_found'
	| 'slip_not_paid'
	| 'slip_not_frappe_priced'
	| 'employee_mismatch'
	| 'component_not_found'
	| 'component_mismatch'
	| 'component_not_correctable'
	| 'invalid_target_month'
	| 'idempotency_conflict'
	| 'month_locked'
	| 'slip_exists'
	| 'agreement_not_found'
	| 'agreement_not_covering'
	| 'agreement_ambiguous'
	| 'terms_unreviewed'
	| 'terms_stale'
	| 'terms_invalid'
	| 'correction_not_found'
	| 'correction_not_pending'
	| 'consumption_conflict';

/** Fail-closed correction blocker naming the Employee (or slip) that stopped it. */
export class FrappePayrollCorrectionError extends Error {
	readonly code: FrappePayrollCorrectionErrorCode;
	readonly status: number;
	readonly employeeId: number | null;
	readonly issues: string[];

	constructor(
		code: FrappePayrollCorrectionErrorCode,
		status: number,
		message: string,
		options: { employeeId?: number | null; issues?: string[] } = {}
	) {
		super(message);
		this.name = 'FrappePayrollCorrectionError';
		this.code = code;
		this.status = status;
		this.employeeId = options.employeeId ?? null;
		this.issues = options.issues ?? [];
	}
}

// --- Row decoding helpers (mysql2 result tuples, DATE_FORMAT strings) ---

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
	return Array.isArray(result)
		? (result.filter((row) => row !== null && typeof row === 'object') as Row[])
		: [];
}

function affectedRowsOf(header: unknown): number {
	if (header !== null && typeof header === 'object') {
		const value = (header as Row).affectedRows;
		if (typeof value === 'number' && Number.isFinite(value)) return value;
	}
	return 0;
}

function positiveInteger(value: unknown): number | null {
	if (typeof value === 'number' && Number.isInteger(value) && value > 0)
		return value;
	if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		const parsed = Number(value);
		return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

function text(value: unknown): string | null {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed === '' ? null : trimmed;
	}
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	return null;
}

function flagValue(value: unknown): boolean {
	return value === 1 || value === '1' || value === true;
}

function decimalNumber(value: unknown): number | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

/** A JSON column may arrive as a parsed value or as JSON text depending on the driver path. */
function jsonValue(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed === '' || trimmed === 'null') return null;
		try {
			return JSON.parse(trimmed) as unknown;
		} catch {
			return undefined;
		}
	}
	return value;
}

function validId(value: number, label: string): number {
	const id = positiveInteger(value);
	if (id === null) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			`${label} must be a positive integer`
		);
	}
	return id;
}

/** Normalize `YYYY-MM`/`YYYY-MM-01` to the month's first day; invalid input is a 400. */
function monthStart(month: string): string {
	try {
		return normalizeSalaryMonth(month);
	} catch {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'month must be YYYY-MM or YYYY-MM-01'
		);
	}
}

function trimmedText(value: unknown, label: string, maxLength: number): string {
	if (typeof value !== 'string') {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			`${label} must be a non-empty string`,
			{ issues: [`${label}: required`] }
		);
	}
	const trimmed = value.trim();
	if (trimmed === '') {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			`${label} must be a non-empty string`,
			{ issues: [`${label}: required`] }
		);
	}
	if (trimmed.length > maxLength) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			`${label} must be at most ${maxLength} characters`,
			{ issues: [`${label}: too long`] }
		);
	}
	return trimmed;
}

/**
 * Parse a signed correction amount to its canonical 2dp money string.
 * Accepts a finite number or a plain decimal string; booleans, blank text
 * and non-finite values are refused. Zero after rounding is refused: a
 * correction that moves no money is not a correction.
 */
function signedAmount(value: unknown): string {
	let decimal;
	try {
		if (
			typeof value !== 'number' &&
			!(typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()))
		) {
			throw new Error('not a decimal amount');
		}
		decimal = R(value as string | number);
	} catch {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'amount must be a finite signed amount',
			{ issues: ['amount: must be a finite signed amount'] }
		);
	}
	if (!decimal.isFinite() || decimal.abs().gt('999999999999.99')) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'amount must be a finite signed amount',
			{ issues: ['amount: out of range'] }
		);
	}
	const rounded = decimal.toDecimalPlaces(2);
	if (rounded.isZero()) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'amount must not be zero',
			{ issues: ['amount: must not be zero'] }
		);
	}
	return rounded.toFixed(2);
}

const CORRECTION_COLUMNS = `id, employee_id, source_slip_id,
  DATE_FORMAT(source_month, '%Y-%m-01') AS source_month,
  component_name, component_abbreviation, component_type, component_taxable,
  amount,
  DATE_FORMAT(target_month, '%Y-%m-01') AS target_month,
  status, idempotency_key, reason, recorded_by,
  DATE_FORMAT(recorded_at, '%Y-%m-%d %H:%i:%s') AS recorded_at,
  consumed_by_slip_id,
  DATE_FORMAT(consumed_at, '%Y-%m-%d %H:%i:%s') AS consumed_at`;

function isCorrectionStatus(value: unknown): value is FrappeCorrectionStatus {
	return (
		value === 'pending' ||
		value === 'consumed' ||
		value === 'pending_former_employee'
	);
}

function isComponentType(
	value: unknown
): value is FrappeCorrectionComponentType {
	return value === 'earning' || value === 'deduction';
}

/**
 * Decode one stored correction row. A malformed money row must fail closed —
 * silently dropping a correction line would underpay or over-recover — so
 * callers get a plain Error (route 500) rather than a partial read.
 */
function correctionOf(row: Row): FrappePayrollCorrection | null {
	const id = positiveInteger(row.id);
	const employeeId = positiveInteger(row.employee_id);
	const sourceSlipId = positiveInteger(row.source_slip_id);
	const sourceMonth = text(row.source_month)?.slice(0, 10);
	const targetMonth = text(row.target_month)?.slice(0, 10);
	const componentName = text(row.component_name);
	const amount = decimalNumber(row.amount);
	const recordedBy = positiveInteger(row.recorded_by);
	const idempotencyKey = text(row.idempotency_key);
	const reason = text(row.reason);
	if (
		id === null ||
		employeeId === null ||
		sourceSlipId === null ||
		sourceMonth == null ||
		targetMonth == null ||
		componentName === null ||
		amount === null ||
		recordedBy === null ||
		idempotencyKey === null ||
		reason === null ||
		!isComponentType(row.component_type) ||
		!isCorrectionStatus(row.status)
	) {
		return null;
	}
	return {
		id,
		employee_id: employeeId,
		source_slip_id: sourceSlipId,
		source_month: sourceMonth,
		component_name: componentName,
		component_abbreviation: text(row.component_abbreviation),
		component_type: row.component_type,
		component_taxable: !flagValue(row.component_taxable)
			? row.component_taxable === 0 ||
				row.component_taxable === '0' ||
				row.component_taxable === false
				? false
				: true
			: true,
		amount: amount === 0 ? 0 : amount,
		target_month: targetMonth,
		status: row.status,
		idempotency_key: idempotencyKey,
		reason,
		recorded_by: recordedBy,
		recorded_at: text(row.recorded_at),
		consumed_by_slip_id: positiveInteger(row.consumed_by_slip_id),
		consumed_at: text(row.consumed_at),
	};
}

function storedCorrectionOf(row: Row): FrappePayrollCorrection {
	const correction = correctionOf(row);
	if (correction === null) {
		throw new Error(
			`Stored payroll correction ${String(row.id ?? '(unknown)')} is malformed`
		);
	}
	return correction;
}

function adapterLineOf(
	correction: FrappePayrollCorrection
): FrappeCorrectionAdapterLine {
	return {
		correction_id: correction.id,
		employee_id: correction.employee_id,
		source_slip_id: correction.source_slip_id,
		source_month: correction.source_month.slice(0, 7),
		target_month: correction.target_month.slice(0, 7),
		component_name: correction.component_name,
		component_abbreviation: correction.component_abbreviation,
		component_type: correction.component_type,
		amount: correction.amount,
		taxable: correction.component_taxable,
		is_additional_salary: true,
	};
}

// --- Lock helpers ---

/** Lock the target month's run row when one exists; returns its status or null. */
async function lockExistingPayrollRun(
	db: FrappePayrollCorrectionsDb,
	start: string
): Promise<string | null> {
	const year = Number(start.slice(0, 4));
	const monthNumber = Number(start.slice(5, 7));
	const [result] = await db.execute(
		`SELECT status
       FROM payroll_runs
      WHERE month = ? AND year = ? AND run_number = 1
      LIMIT 1
      FOR UPDATE`,
		[monthNumber, year]
	);
	const row = rowsOf(result)[0];
	return row ? text(row.status) : null;
}

/**
 * The employee's valid exit day under the Employee lock, or null when none is
 * recorded. Only a valid day before the target month proves the employee
 * cannot appear on that month's roster; an absent/inactive-without-exit
 * employee is never given an invented end (mirrors the roster rules).
 */
async function employeeExitDate(
	db: FrappePayrollCorrectionsDb,
	employeeId: number
): Promise<string | null> {
	const [result] = await db.execute(
		`SELECT DATE_FORMAT(exit_date, '%Y-%m-%d') AS exit_date
       FROM employees
      WHERE id = ?
      LIMIT 1
      FOR UPDATE`,
		[employeeId]
	);
	const exitRaw = text(rowsOf(result)[0]?.exit_date);
	const exit = exitRaw === null ? null : exitRaw.slice(0, 10);
	return exit !== null && /^\d{4}-\d{2}-\d{2}$/.test(exit) ? exit : null;
}

// --- Source snapshot component resolution ---

interface SnapshotComponent {
	type: FrappeCorrectionComponentType;
	abbreviation: string | null;
	taxable: boolean;
	excludeFromTotal: boolean;
	additional: boolean;
}

function snapshotComponentRows(
	snapshot: Record<string, unknown>,
	key: string
): Row[] {
	const rows = snapshot[key];
	if (!Array.isArray(rows)) return [];
	return rows.filter((row) => row !== null && typeof row === 'object') as Row[];
}

function resolveSnapshotComponent(
	snapshot: Record<string, unknown>,
	componentName: string,
	employeeId: number
): SnapshotComponent {
	const matches: Array<{ type: FrappeCorrectionComponentType; row: Row }> = [];
	for (const [key, type] of [
		['earnings', 'earning'],
		['deductions', 'deduction'],
	] as const) {
		for (const row of snapshotComponentRows(snapshot, key)) {
			if (text(row.name) === componentName) matches.push({ type, row });
		}
	}
	if (matches.length === 0) {
		const employerMatch = snapshotComponentRows(
			snapshot,
			'employerContributions'
		).some((row) => text(row.name) === componentName);
		throw new FrappePayrollCorrectionError(
			'component_not_found',
			422,
			employerMatch
				? `Component "${componentName}" is an employer contribution on the source slip; only earnings and deductions can be corrected`
				: `Component "${componentName}" is not an earning or deduction on the source slip`,
			{ employeeId, issues: [`component_name: ${componentName} not found`] }
		);
	}
	if (matches.length > 1) {
		throw new FrappePayrollCorrectionError(
			'component_mismatch',
			409,
			`Component "${componentName}" appears ${matches.length} times on the source slip; the correction is ambiguous`,
			{ employeeId, issues: [`component_name: ${componentName} ambiguous`] }
		);
	}
	const { type, row } = matches[0] as {
		type: FrappeCorrectionComponentType;
		row: Row;
	};
	if (type === 'deduction' && isFrappeStatutoryComponentName(componentName)) {
		throw new FrappePayrollCorrectionError(
			'component_not_correctable',
			422,
			`Component "${componentName}" is calculated for a statutory period and cannot be adjusted as Additional Salary`,
			{ employeeId, issues: [`component_name: ${componentName} statutory`] }
		);
	}
	if (flagValue(row.excludeFromTotal) || row.excludeFromTotal === true) {
		throw new FrappePayrollCorrectionError(
			'component_not_correctable',
			422,
			`Component "${componentName}" is excluded from totals on the source slip and cannot be corrected as an Additional Salary line`,
			{ employeeId, issues: [`component_name: ${componentName} excluded`] }
		);
	}
	if (
		row.additionalSalary !== undefined &&
		row.additionalSalary !== null &&
		row.additionalSalary !== false &&
		row.additionalSalary !== ''
	) {
		throw new FrappePayrollCorrectionError(
			'component_not_correctable',
			422,
			`Component "${componentName}" is itself an Additional Salary line on the source slip; corrections apply to the original priced components`,
			{ employeeId, issues: [`component_name: ${componentName} additional`] }
		);
	}
	const abbreviation = text(row.abbreviation);
	if (
		componentName.length > 100 ||
		(abbreviation !== null && abbreviation.length > 50)
	) {
		throw new FrappePayrollCorrectionError(
			'component_not_correctable',
			422,
			`Component "${componentName}" metadata on the source slip exceeds the reviewed component limits`,
			{ employeeId, issues: [`component_name: ${componentName} metadata`] }
		);
	}
	return {
		type,
		abbreviation,
		// Sibling default: taxable unless explicitly recorded otherwise.
		taxable: row.taxable !== false && row.taxable !== 0 && row.taxable !== '0',
		excludeFromTotal: false,
		additional: false,
	};
}

// --- Reviewed target-month terms ---

/**
 * Require reviewed, fresh canonical terms covering the target month — the
 * same fail-closed rules the Frappe loader applies per employee
 * (`loadFrappePayrollInputs`), resolved at the canonical salary anchor for
 * the target month. The terms themselves are not read here beyond validity:
 * the correction line is priced from the source snapshot, but a target slip
 * can only be generated for an employee whose reviewed terms price it.
 */
async function assertReviewedTermsForTarget(
	db: FrappePayrollCorrectionsDb,
	input: {
		employeeId: number;
		targetStart: string;
		employmentStart: string | null;
	}
): Promise<void> {
	const { employeeId, targetStart } = input;
	const key = targetStart.slice(0, 7);
	const agreements = (await readSalaryAgreements(
		db,
		employeeId
	)) as SalaryProfileRow[];
	const anchor = salaryMonthAnchor(targetStart, input.employmentStart);
	const resolution = resolveSalaryAgreementAt(agreements, anchor, {
		employeeId,
	});
	if (resolution.state === 'ambiguous') {
		throw new FrappePayrollCorrectionError(
			'agreement_ambiguous',
			422,
			`Employee ${employeeId} has ambiguous covering agreements for ${key}`,
			{
				employeeId,
				issues: [`agreement: conflicts ${resolution.conflict_ids.join(', ')}`],
			}
		);
	}
	if (resolution.state !== 'selected' || resolution.agreement_id === null) {
		throw new FrappePayrollCorrectionError(
			'agreement_not_covering',
			422,
			`Employee ${employeeId} has no covering canonical agreement for ${key}`,
			{ employeeId }
		);
	}
	const profileId = resolution.agreement_id;

	const [canonicalResult] = await db.execute(
		`SELECT DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
       FROM employee_salary_profile
      WHERE id = ?
      LIMIT 1`,
		[profileId]
	);
	const canonicalRow = rowsOf(canonicalResult)[0];
	if (!canonicalRow) {
		throw new FrappePayrollCorrectionError(
			'agreement_not_found',
			404,
			`Canonical agreement ${profileId} for Employee ${employeeId} does not exist`,
			{ employeeId }
		);
	}
	const canonicalUpdatedAt = text(canonicalRow.updated_at);

	const [storedResult] = await db.execute(
		`SELECT terms,
          DATE_FORMAT(canonical_updated_at, '%Y-%m-%d %H:%i:%s') AS canonical_updated_at
       FROM frappe_salary_profiles
      WHERE profile_id = ?
      LIMIT 1
      FOR UPDATE`,
		[profileId]
	);
	const stored = rowsOf(storedResult)[0];
	const storedTerms = stored ? jsonValue(stored.terms) : null;
	const reviewedAt = stored ? text(stored.canonical_updated_at) : null;
	const freshReview =
		storedTerms !== null &&
		reviewedAt !== null &&
		reviewedAt === canonicalUpdatedAt;
	if (!freshReview) {
		try {
			const profile = (resolution.profile ?? {}) as Record<string, unknown>;
			const [employeeResult] = await db.execute(
				`SELECT state, gender,
              DATE_FORMAT(dob, '%Y-%m-%d') AS dob
         FROM employees
        WHERE id = ?
        LIMIT 1`,
				[employeeId]
			);
			const employeeRow = rowsOf(employeeResult)[0] ?? {};
			const workingDays =
				text(profile.salary_type)?.toLowerCase() === 'hourly'
					? await loadFrappeMonthWorkingDays(db, key)
					: undefined;
			deriveFrappeProfilePayroll(
				profile,
				{
					state: text(employeeRow.state),
					gender: text(employeeRow.gender),
					dob: text(employeeRow.dob),
				},
				{ workingDays }
			);
		} catch (error) {
			throw new FrappePayrollCorrectionError(
				'terms_invalid',
				422,
				error instanceof Error ? error.message : String(error),
				{ employeeId }
			);
		}
		return;
	}
	try {
		parseFrappePayTerms(storedTerms);
	} catch (error) {
		if (error instanceof FrappePayrollInputError) {
			throw new FrappePayrollCorrectionError(
				'terms_invalid',
				422,
				error.message,
				{
					employeeId,
					issues: error.issues,
				}
			);
		}
		throw error;
	}
}

function payloadHash(input: {
	employeeId: number;
	sourceSlipId: number;
	componentName: string;
	componentAbbreviation: string | null;
	componentType: FrappeCorrectionComponentType;
	amount: string;
	targetMonth: string;
	reason: string;
}): string {
	return createHash('sha256')
		.update(
			JSON.stringify({
				employeeId: input.employeeId,
				sourceSlipId: input.sourceSlipId,
				componentName: input.componentName,
				componentAbbreviation: input.componentAbbreviation,
				componentType: input.componentType,
				amount: input.amount,
				targetMonth: input.targetMonth,
				reason: input.reason,
			})
		)
		.digest('hex');
}

// --- Record command ---

export interface RecordFrappePayrollCorrectionInput {
	employeeId: number;
	sourceSlipId: number;
	componentName: string;
	/** Optional: when supplied it must match the snapshot section holding the component. */
	componentType?: FrappeCorrectionComponentType;
	/** Signed amount: number or decimal string; rounded to 2dp, never zero. */
	amount: number | string;
	targetMonth: string;
	reason: string;
	idempotencyKey: string;
}

export interface RecordFrappePayrollCorrectionResult {
	correction: FrappePayrollCorrection;
	replayed: boolean;
}

/**
 * Record one immutable later-month correction against a paid Frappe-priced
 * slip. Runs inside the caller's transaction holding the lock order above.
 *
 * Refusals, in order: invalid payload; employee/slip/component validation
 * against the locked source slip; idempotency (same key + same canonical
 * payload replays the stored row unchanged, same key + different payload is
 * a 409); a finalized/paid target run or an already-generated target slip
 * (the correction window closes once the target month prices); then, for a
 * consumable correction, reviewed canonical terms for the target month.
 * A former-for-target employee skips only the terms requirement and is
 * recorded `pending_former_employee`. The source slip is never written.
 */
export async function recordFrappePayrollCorrection(
	db: FrappePayrollCorrectionsDb,
	input: RecordFrappePayrollCorrectionInput,
	actorId: number
): Promise<RecordFrappePayrollCorrectionResult> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const sourceSlipId = validId(input.sourceSlipId, 'source_slip_id');
	const actor = validId(actorId, 'actor id');
	const componentName = trimmedText(input.componentName, 'component_name', 100);
	const reason = trimmedText(input.reason, 'reason', 500);
	const idempotencyKey = trimmedText(
		input.idempotencyKey,
		'idempotency_key',
		128
	);
	if (/\s/.test(idempotencyKey)) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'idempotency_key must not contain whitespace',
			{ employeeId, issues: ['idempotency_key: whitespace'] }
		);
	}
	if (
		input.componentType !== undefined &&
		!isComponentType(input.componentType)
	) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'component_type must be earning or deduction',
			{ employeeId, issues: ['component_type: invalid'] }
		);
	}
	const amount = signedAmount(input.amount);
	const targetStart = monthStart(input.targetMonth);
	const targetKey = targetStart.slice(0, 7);

	const runStatus = await lockExistingPayrollRun(db, targetStart);

	const locked = await lockSalaryEmployees(db, [employeeId]);
	const lock = locked.locks[0];
	if (!lock) {
		throw new FrappePayrollCorrectionError(
			'employee_not_found',
			404,
			`Employee ${employeeId} does not exist`,
			{ employeeId }
		);
	}
	const exitDate = await employeeExitDate(db, employeeId);
	const formerForTarget = exitDate !== null && exitDate < targetStart;

	const [slipResult] = await db.execute(
		`SELECT id, employee_id,
          DATE_FORMAT(month, '%Y-%m-01') AS month,
          payment_status, frappe_snapshot
       FROM payroll_slips
      WHERE id = ?
      LIMIT 1
      FOR UPDATE`,
		[sourceSlipId]
	);
	const slip = rowsOf(slipResult)[0];
	if (!slip) {
		throw new FrappePayrollCorrectionError(
			'slip_not_found',
			404,
			`Payroll Slip ${sourceSlipId} does not exist`,
			{ employeeId }
		);
	}
	const slipEmployeeId = positiveInteger(slip.employee_id);
	if (slipEmployeeId !== employeeId) {
		throw new FrappePayrollCorrectionError(
			'employee_mismatch',
			409,
			`Payroll Slip ${sourceSlipId} belongs to Employee ${slipEmployeeId ?? 'unknown'}, not ${employeeId}`,
			{ employeeId }
		);
	}
	const snapshot = jsonValue(slip.frappe_snapshot);
	if (
		snapshot === null ||
		snapshot === undefined ||
		typeof snapshot !== 'object' ||
		Array.isArray(snapshot)
	) {
		throw new FrappePayrollCorrectionError(
			'slip_not_frappe_priced',
			422,
			`Payroll Slip ${sourceSlipId} has no Frappe pricing snapshot; only Frappe-priced slips can be corrected`,
			{ employeeId }
		);
	}
	if (text(slip.payment_status) !== 'paid') {
		throw new FrappePayrollCorrectionError(
			'slip_not_paid',
			409,
			`Payroll Slip ${sourceSlipId} is not paid; corrections apply only after payment`,
			{ employeeId }
		);
	}
	const sourceMonthText = text(slip.month);
	const sourceMonthRaw =
		sourceMonthText === null ? null : sourceMonthText.slice(0, 10);
	if (sourceMonthRaw === null) {
		throw new Error(`Payroll Slip ${sourceSlipId} has no readable month`);
	}
	let sourceMonth: string;
	try {
		sourceMonth = normalizeSalaryMonth(sourceMonthRaw);
	} catch {
		throw new Error(`Payroll Slip ${sourceSlipId} has no readable month`);
	}
	if (targetStart <= sourceMonth) {
		throw new FrappePayrollCorrectionError(
			'invalid_target_month',
			422,
			`Target month ${targetKey} must be later than source month ${sourceMonth.slice(0, 7)}`,
			{ employeeId }
		);
	}
	const component = resolveSnapshotComponent(
		snapshot as Record<string, unknown>,
		componentName,
		employeeId
	);
	if (
		input.componentType !== undefined &&
		input.componentType !== component.type
	) {
		throw new FrappePayrollCorrectionError(
			'component_mismatch',
			409,
			`Component "${componentName}" is a ${component.type} on Payroll Slip ${sourceSlipId}, not a ${input.componentType}`,
			{ employeeId }
		);
	}

	const hash = payloadHash({
		employeeId,
		sourceSlipId,
		componentName,
		componentAbbreviation: component.abbreviation,
		componentType: component.type,
		amount,
		targetMonth: targetStart,
		reason,
	});

	const [existingResult] = await db.execute(
		`SELECT ${CORRECTION_COLUMNS}, payload_hash
       FROM frappe_payroll_corrections
      WHERE idempotency_key = ?
      LIMIT 1
      FOR UPDATE`,
		[idempotencyKey]
	);
	const existingRow = rowsOf(existingResult)[0];
	if (existingRow) {
		if (text(existingRow.payload_hash) !== hash) {
			throw new FrappePayrollCorrectionError(
				'idempotency_conflict',
				409,
				`Idempotency key "${idempotencyKey}" was already used for a different correction`,
				{ employeeId }
			);
		}
		return { correction: storedCorrectionOf(existingRow), replayed: true };
	}

	if (runStatus === 'finalized' || runStatus === 'paid') {
		throw new FrappePayrollCorrectionError(
			'month_locked',
			409,
			`The Payroll Run for ${targetKey} is ${runStatus}; corrections must be recorded before the target month is finalized`,
			{ employeeId }
		);
	}
	const [targetSlipResult] = await db.execute(
		`SELECT id FROM payroll_slips
      WHERE employee_id = ? AND month = ?
      LIMIT 1`,
		[employeeId, targetStart]
	);
	if (rowsOf(targetSlipResult).length > 0) {
		throw new FrappePayrollCorrectionError(
			'slip_exists',
			409,
			`A Payroll Slip already exists for Employee ${employeeId} in ${targetKey}; corrections must be recorded before the target slip is generated`,
			{ employeeId }
		);
	}

	if (!formerForTarget) {
		await assertReviewedTermsForTarget(db, {
			employeeId,
			targetStart,
			employmentStart: lock.joining_date ?? lock.hire_date,
		});
	}
	const status: FrappeCorrectionStatus = formerForTarget
		? 'pending_former_employee'
		: 'pending';

	const [insertResult] = await db.execute(
		`INSERT INTO frappe_payroll_corrections
        (employee_id, source_slip_id, source_month, component_name,
         component_abbreviation, component_type, component_taxable, amount,
         target_month, status, idempotency_key, payload_hash, reason, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			employeeId,
			sourceSlipId,
			sourceMonth,
			componentName,
			component.abbreviation,
			component.type,
			component.taxable ? 1 : 0,
			amount,
			targetStart,
			status,
			idempotencyKey,
			hash,
			reason,
			actor,
		]
	);
	const correctionId = positiveInteger(
		(insertResult as { insertId?: unknown } | null)?.insertId
	);
	if (correctionId === null) {
		throw new Error('Recorded payroll correction could not be read back');
	}

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
		entityId: sourceSlipId,
		action: PAYROLL_AUDIT_ACTION.CORRECT,
		employeeId,
		month: Number(sourceMonth.slice(5, 7)),
		year: Number(sourceMonth.slice(0, 4)),
		performedBy: actor,
		newValues: auditSnapshot({
			correction_id: correctionId,
			component_name: componentName,
			component_type: component.type,
			amount: Number(amount),
			target_month: targetKey,
			status,
			idempotency_key: idempotencyKey,
		}),
		required: true,
	});

	const [readResult] = await db.execute(
		`SELECT ${CORRECTION_COLUMNS}
       FROM frappe_payroll_corrections
      WHERE id = ?
      LIMIT 1`,
		[correctionId]
	);
	const readRow = rowsOf(readResult)[0];
	if (!readRow) {
		throw new Error('Recorded payroll correction could not be read back');
	}
	return { correction: storedCorrectionOf(readRow), replayed: false };
}

// --- Pending reads (generation pricing + route review) ---

/**
 * Load every unconsumed (`pending`) correction for a batch of employees and
 * one target month in a single query, grouped by employee for the pricing
 * adapter. `pending_former_employee` and `consumed` rows are never returned:
 * only a pending line can be priced into a target slip. Employees without
 * pending lines are absent from the map (callers default to no lines).
 */
export async function loadPendingFrappePayrollCorrections(
	db: FrappePayrollCorrectionsDb,
	month: string,
	employeeIds: readonly number[]
): Promise<Map<number, FrappeCorrectionAdapterLine[]>> {
	const targetStart = monthStart(month);
	const ids = [
		...new Set(employeeIds.map((id) => validId(id, 'employee_id'))),
	].sort((a, b) => a - b);
	const result = new Map<number, FrappeCorrectionAdapterLine[]>();
	if (ids.length === 0) return result;
	const placeholders = ids.map(() => '?').join(', ');
	const [queryResult] = await db.execute(
		`SELECT ${CORRECTION_COLUMNS}
       FROM frappe_payroll_corrections
      WHERE employee_id IN (${placeholders})
        AND target_month = ?
        AND status = 'pending'
      ORDER BY employee_id ASC, id ASC`,
		[...ids, targetStart]
	);
	for (const row of rowsOf(queryResult)) {
		const correction = storedCorrectionOf(row);
		const lines = result.get(correction.employee_id) ?? [];
		lines.push(adapterLineOf(correction));
		result.set(correction.employee_id, lines);
	}
	return result;
}

/** Pending adapter lines for one employee/target month (route review read). */
export async function listPendingFrappePayrollCorrections(
	db: FrappePayrollCorrectionsDb,
	input: { employeeId: number; targetMonth: string }
): Promise<FrappeCorrectionAdapterLine[]> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const byEmployee = await loadPendingFrappePayrollCorrections(
		db,
		input.targetMonth,
		[employeeId]
	);
	return byEmployee.get(employeeId) ?? [];
}

// --- Consumption at submission ---

/**
 * Slip ids that are the immutable source of a recorded correction, in any
 * status. `source_slip_id` is `ON DELETE RESTRICT`, so deletion must refuse
 * these slips with `409` instead of surfacing a foreign-key failure.
 */
export async function loadFrappePayrollCorrectionSourceSlipIds(
	db: FrappePayrollCorrectionsDb,
	slipIds: readonly number[]
): Promise<number[]> {
	const ids = [...new Set(slipIds.map((id) => validId(id, 'slip_id')))].sort(
		(a, b) => a - b
	);
	if (ids.length === 0) return [];
	const placeholders = ids.map(() => '?').join(', ');
	const [readResult] = await db.execute(
		`SELECT DISTINCT source_slip_id
       FROM frappe_payroll_corrections
      WHERE source_slip_id IN (${placeholders})
      ORDER BY source_slip_id ASC`,
		ids
	);
	return rowsOf(readResult).map((row) => {
		const id = positiveInteger(row.source_slip_id);
		if (id === null) {
			throw new Error(
				`Stored payroll correction source slip ${String(row.source_slip_id ?? '(unknown)')} is malformed`
			);
		}
		return id;
	});
}

export interface ConsumeFrappePayrollCorrectionsInput {
	employeeId: number;
	targetMonth: string;
	/** The target-month slip being submitted; must own the correction snapshot. */
	slipId: number;
	/** Exact correction ids embedded in the slip's snapshot at generation. */
	correctionIds: readonly number[];
}

export interface ConsumeFrappePayrollCorrectionsResult {
	consumed_ids: number[];
	replayed_ids: number[];
}

/**
 * Consume the exact corrections a target slip carries, inside the submission
 * transaction (after the slip's submitted mark, in the same savepoint).
 * An empty list is a no-op. Each id is locked and checked: already consumed
 * by this same slip replays as a no-op; consumed by another slip, belonging
 * to another employee/month, or `pending_former_employee` refuses 409; a
 * pending row transitions only through a guarded UPDATE whose
 * `affectedRows` must be exactly 1 — any failure throws and the caller rolls
 * the submission back (fail-closed, exactly-once consumption).
 */
export async function consumeFrappePayrollCorrections(
	db: FrappePayrollCorrectionsDb,
	input: ConsumeFrappePayrollCorrectionsInput
): Promise<ConsumeFrappePayrollCorrectionsResult> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const slipId = validId(input.slipId, 'slip_id');
	const targetStart = monthStart(input.targetMonth);
	if (!Array.isArray(input.correctionIds)) {
		throw new FrappePayrollCorrectionError(
			'invalid_input',
			400,
			'correctionIds must be an array of correction ids',
			{ employeeId }
		);
	}
	const ids = [
		...new Set(input.correctionIds.map((id) => validId(id, 'correction_id'))),
	];
	const consumedIds: number[] = [];
	const replayedIds: number[] = [];
	for (const correctionId of ids) {
		const [readResult] = await db.execute(
			`SELECT ${CORRECTION_COLUMNS}
           FROM frappe_payroll_corrections
          WHERE id = ?
          LIMIT 1
          FOR UPDATE`,
			[correctionId]
		);
		const row = rowsOf(readResult)[0];
		if (!row) {
			throw new FrappePayrollCorrectionError(
				'correction_not_found',
				404,
				`Payroll correction ${correctionId} does not exist`,
				{ employeeId }
			);
		}
		const correction = storedCorrectionOf(row);
		if (
			correction.employee_id !== employeeId ||
			correction.target_month !== targetStart
		) {
			throw new FrappePayrollCorrectionError(
				'correction_not_pending',
				409,
				`Payroll correction ${correctionId} does not belong to Employee ${employeeId} in ${targetStart.slice(0, 7)}`,
				{ employeeId }
			);
		}
		if (correction.status === 'consumed') {
			if (correction.consumed_by_slip_id === slipId) {
				replayedIds.push(correctionId);
				continue;
			}
			throw new FrappePayrollCorrectionError(
				'consumption_conflict',
				409,
				`Payroll correction ${correctionId} was already consumed by Payroll Slip ${correction.consumed_by_slip_id}`,
				{ employeeId }
			);
		}
		if (correction.status !== 'pending') {
			throw new FrappePayrollCorrectionError(
				'correction_not_pending',
				409,
				`Payroll correction ${correctionId} is ${correction.status} and cannot be consumed by a Payroll Slip`,
				{ employeeId }
			);
		}
		const [updateResult] = await db.execute(
			`UPDATE frappe_payroll_corrections
          SET status = 'consumed', consumed_by_slip_id = ?, consumed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
          AND employee_id = ? AND target_month = ?`,
			[slipId, correctionId, employeeId, targetStart]
		);
		if (affectedRowsOf(updateResult) !== 1) {
			throw new FrappePayrollCorrectionError(
				'consumption_conflict',
				409,
				`Payroll correction ${correctionId} could not be consumed exactly once`,
				{ employeeId }
			);
		}
		consumedIds.push(correctionId);
	}
	return { consumed_ids: consumedIds, replayed_ids: replayedIds };
}

/**
 * Detach every correction consumed by one slip, returning it to `pending`.
 * Reopen/cancel must call this inside its transaction BEFORE cancelling or
 * deleting the slip (`consumed_by_slip_id` is `ON DELETE RESTRICT`). The
 * guarded UPDATE must detach exactly the locked rows, else it throws
 * fail-closed and the caller rolls back. `pending_former_employee` rows are
 * never consumed, so they are never touched here.
 */
export async function detachConsumedFrappePayrollCorrections(
	db: FrappePayrollCorrectionsDb,
	input: { slipId: number }
): Promise<{ detached_ids: number[] }> {
	const slipId = validId(input.slipId, 'slip_id');
	const [readResult] = await db.execute(
		`SELECT id
       FROM frappe_payroll_corrections
      WHERE consumed_by_slip_id = ? AND status = 'consumed'
      ORDER BY id ASC
      FOR UPDATE`,
		[slipId]
	);
	const ids: number[] = [];
	for (const row of rowsOf(readResult)) {
		const id = positiveInteger(row.id);
		if (id === null) {
			throw new Error(
				`Stored payroll correction for Payroll Slip ${slipId} is malformed`
			);
		}
		ids.push(id);
	}
	if (ids.length === 0) return { detached_ids: [] };
	const [updateResult] = await db.execute(
		`UPDATE frappe_payroll_corrections
      SET status = 'pending', consumed_by_slip_id = NULL, consumed_at = NULL
    WHERE consumed_by_slip_id = ? AND status = 'consumed'`,
		[slipId]
	);
	if (affectedRowsOf(updateResult) !== ids.length) {
		throw new FrappePayrollCorrectionError(
			'consumption_conflict',
			409,
			`Payroll corrections for Payroll Slip ${slipId} could not be detached exactly once`
		);
	}
	return { detached_ids: ids };
}
