/**
 * Reviewed Frappe payroll inputs — caller-owned connections, ADR-0040.
 *
 * The legacy `employee_salary_profile` table stays read-only. Reviewed
 * calculation terms live in the separate `frappe_salary_profiles` table, one
 * row keyed by the canonical agreement id; `terms IS NULL` means the copied
 * agreement is still unreviewed. `india` / `income_tax` SQL NULL inside a
 * reviewed row disables that configuration explicitly — a reviewed payload is
 * never inferred from legacy amounts or labels. Approved Payable Hours live
 * in `frappe_payroll_timesheet_approvals`, one row per Employee/month,
 * calculated on the server from canonical `logged_activity_assignments` time;
 * a request can never supply hours.
 *
 * Lock protocol (same as salary writes): the month's existing `payroll_runs`
 * row first when one exists, then the per-Employee mutex
 * (`lockSalaryEmployees`, `employees.id` ascending), then agreement/use rows.
 * Writers run inside the caller's transaction at READ COMMITTED
 * (`SALARY_WRITE_ISOLATION`). `loadFrappePayrollInputs` only reads: callers
 * invoke it inside the transaction that holds the run and Employee locks, so
 * it never locks (and never silently prices a member around a missing or
 * unreviewed agreement — the first blocker throws, naming the Employee).
 *
 * Protection: reviewed terms can be replaced only while the exact canonical
 * agreement has no durable payroll use and no ambiguous history. A timesheet
 * approval can be recalculated only before any Payroll Slip exists for that
 * Employee/month and while the month's run is not finalized/paid; the
 * recorded snapshot is then what the calculation reads, never live time.
 */

import { z } from 'zod';

import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { parseDailyEntries, sumLoggedHoursForMonth } from '@/lib/logged-hours';
import { resolveLoggedHoursAttribution } from '@/lib/logged-hours-source';
import type { FrappePayTerms } from '@/lib/payroll-frappe-components';
import type { FrappeIndiaConfig } from '@/lib/payroll-frappe-india';
import type {
	FrappeIncomeTaxSlabConfig,
	FrappeTaxMoneyInput,
	FrappeTaxSlabBand,
} from '@/lib/payroll-frappe-income-tax';
import {
	lockSalaryEmployees,
	readSalaryAgreements,
	readSalaryUseStatus,
	type SalaryStoreDb,
} from '@/lib/salary-profile-store';
import {
	normalizeSalaryDate,
	normalizeSalaryMonth,
	resolveSalaryAgreementAt,
	salaryMonthAnchor,
	type SalaryProfileRow,
} from '@/lib/salary-profile-timeline';
import { loadFrappeMonthWorkingDays } from './frappe-calendar';
import {
	deriveFrappeProfilePayroll,
	FrappeProfileTermsError,
} from './frappe-profile-terms';

/** Any caller-owned connection with the mysql2 `execute` surface. */
export type FrappePayrollInputsDb = SalaryStoreDb;

/** Alias of {@link FrappePayrollInputsDb}. */
export type FrappePayrollDb = FrappePayrollInputsDb;

/** Stored income-tax configuration: the slab definition minus band conditions (functions are never JSON), plus reviewed opening/supplemental figures. */
export interface FrappeStoredIncomeTaxConfig {
	slab: Omit<FrappeIncomeTaxSlabConfig, 'slabs'> & {
		slabs: Omit<FrappeTaxSlabBand, 'condition'>[];
	};
	opening?: {
		/** Last month (`YYYY-MM`) the opening figures run through. */
		throughMonth: string;
		taxableEarnings: number;
		taxDeducted: number;
	};
	otherIncomes?: number;
	declarationExemptionAmount?: number;
	proofExemptionAmount?: number;
}

/** Roster member identity as the roster resolves it; legacy sources never price new-mode slips. */
export interface FrappePayrollMemberInput {
	employee_id: number;
	profile_id: number | null;
	profile_source: string | null;
}

/** One Employee's reviewed inputs for the Frappe calculation. */
export interface FrappePayrollInputs {
	profileId: number;
	terms: FrappePayTerms;
	/** Reviewed India configuration, or null when explicitly disabled. */
	india: FrappeIndiaConfig | null;
	/** Reviewed stored income-tax configuration, or null when explicitly disabled. */
	incomeTax: FrappeStoredIncomeTaxConfig | null;
	/** Payable Hours for timesheet-basis members (approved snapshot or live Timesheet); null for monthly members. */
	timesheet: { id: number | null; hours: number } | null;
}

/** Alias of {@link FrappePayrollInputs}. */
export type FrappePayrollInput = FrappePayrollInputs;

/** The persisted timesheet approval row, read back after the write. */
export interface FrappeTimesheetApproval {
	id: number;
	employee_id: number;
	profile_id: number;
	/** Payroll month as `YYYY-MM-01`. */
	month: string;
	hours: number;
	approved_by: number;
	approved_at: string | null;
	source: FrappeTimesheetApprovalSource;
}

/** Server-calculated snapshot of the canonical rows behind an approval. */
export interface FrappeTimesheetApprovalSource {
	source: 'logged_activity_assignments';
	month: string;
	total_hours: number;
	assignments: Array<{
		assignment_id: string;
		hours: number;
		entries: Array<{ date: string; hours: number }>;
	}>;
}

/** Independent review read: stored agreement, stored approval, and live canonical hours for comparison. */
export interface FrappeInputReview {
	employee_id: number;
	month: string;
	agreement_state: 'selected' | 'unavailable' | 'ambiguous';
	profile_id: number | null;
	candidate_ids: number[];
	reviewed: {
		terms: FrappePayTerms;
		india: FrappeIndiaConfig | null;
		incomeTax: FrappeStoredIncomeTaxConfig | null;
		reviewed_by: number | null;
		reviewed_at: string | null;
	} | null;
	approval: FrappeTimesheetApproval | null;
	/** Live canonical Logged Hours for the month; the approval above is what pays. */
	live_hours: number;
}

export type FrappePayrollInputErrorCode =
	| 'invalid_input'
	| 'employee_not_found'
	| 'agreement_not_found'
	| 'agreement_mismatch'
	| 'agreement_not_active'
	| 'agreement_not_covering'
	| 'legacy_agreement'
	| 'terms_unreviewed'
	| 'terms_stale'
	| 'terms_invalid'
	| 'employee_state_missing'
	| 'india_invalid'
	| 'income_tax_invalid'
	| 'timesheet_not_approved'
	| 'invalid_basis'
	| 'agreement_used'
	| 'month_locked'
	| 'slip_exists';

/** Fail-closed input blocker naming the Employee (or agreement) that stopped pricing. */
export class FrappePayrollInputError extends Error {
	readonly code: FrappePayrollInputErrorCode;
	readonly status: number;
	readonly employeeId: number | null;
	readonly issues: string[];

	constructor(
		code: FrappePayrollInputErrorCode,
		status: number,
		message: string,
		options: { employeeId?: number | null; issues?: string[] } = {}
	) {
		super(message);
		this.name = 'FrappePayrollInputError';
		this.code = code;
		this.status = status;
		this.employeeId = options.employeeId ?? null;
		this.issues = options.issues ?? [];
	}
}

// --- Payload validation (exact keys; reviewed payloads are never inferred) ---

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Formula variables the calculator always sets itself; reviewed variables may not shadow them. */
const RESERVED_VARIABLES: Record<string, true> = {
	payment_days: true,
	total_working_days: true,
	gross_pay: true,
	leave_without_pay: true,
	total_working_hours: true,
	payable_hours: true,
	hour_rate: true,
};

const nonNegativeNumber = z
	.number()
	.finite('must be a finite number')
	.nonnegative('must not be negative');

const moneyInput = z.union([
	nonNegativeNumber,
	z
		.string()
		.regex(/^\d+(\.\d+)?$/, 'must be a non-negative amount')
		.max(32),
]);

const moneyOrNull = z.union([moneyInput, z.null()]);

const percent = nonNegativeNumber;

const slabBandSchema = z.strictObject({
	fromAmount: moneyInput,
	toAmount: moneyOrNull.optional(),
	percent,
});

const chargeBandSchema = z.strictObject({
	description: z.string().trim().min(1).max(200).optional(),
	percent,
	minTaxableIncome: moneyOrNull.optional(),
	maxTaxableIncome: moneyOrNull.optional(),
});

const storedSlabSchema = z.strictObject({
	slabs: z.array(slabBandSchema).min(1, 'at least one slab band is required'),
	surchargeSlabs: z.array(chargeBandSchema).optional(),
	otherTaxesAndCharges: z.array(chargeBandSchema).optional(),
	standardTaxExemptionAmount: moneyInput.optional(),
	allowTaxExemption: z.boolean().optional(),
	taxReliefLimit: moneyInput.optional(),
	marginalReliefLimit: moneyInput.optional(),
});

const throughMonth = z
	.string()
	.regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'throughMonth must be a YYYY-MM month');

/** The stored income-tax payload shape; `slab` is directly the calculator's slab config. */
export const frappeStoredIncomeTaxConfigSchema = z.strictObject({
	slab: storedSlabSchema,
	opening: z
		.strictObject({
			throughMonth,
			taxableEarnings: nonNegativeNumber,
			taxDeducted: nonNegativeNumber,
		})
		.optional(),
	otherIncomes: nonNegativeNumber.optional(),
	declarationExemptionAmount: nonNegativeNumber.optional(),
	proofExemptionAmount: nonNegativeNumber.optional(),
});

/**
 * Stored India configuration. `employerWageBasis` is evaluation context
 * supplied by the calculator at call time, so it is not persisted here.
 */
export const frappeIndiaConfigSchema = z.strictObject({
	enableEpf: z.boolean().optional(),
	enableEsic: z.boolean().optional(),
	enableProfessionalTax: z.boolean().optional(),
	enableLwf: z.boolean().optional(),
	epfApplicable: z.boolean().optional(),
	contributeOnActualPfWage: z.boolean().optional(),
	epsMember: z.boolean().optional(),
	vpfMode: z.enum(['Amount', 'Percentage']).optional(),
	vpfPercentage: nonNegativeNumber.optional(),
	vpfAmount: nonNegativeNumber.optional(),
	isPersonWithDisability: z.boolean().optional(),
	employmentState: z.string().trim().min(1).max(100).optional(),
	lwfExempted: z.boolean().optional(),
	gender: z.string().trim().min(1).max(50).optional(),
	dateOfBirth: z
		.string()
		.refine(
			(value) => normalizeSalaryDate(value) !== null,
			'dateOfBirth must be a YYYY-MM-DD date'
		)
		.optional(),
});

const componentSchema = z.strictObject({
	name: z.string().trim().min(1).max(100),
	abbreviation: z
		.string()
		.trim()
		.regex(IDENTIFIER, 'abbreviation must be a formula identifier')
		.max(50),
	type: z.enum(['earning', 'deduction', 'employer']),
	amount: nonNegativeNumber.optional(),
	formula: z.string().trim().min(1).max(1000).optional(),
	condition: z.string().trim().min(1).max(1000).optional(),
	dependsOnPaymentDays: z.boolean().optional(),
	roundToInteger: z.boolean().optional(),
	statistical: z.boolean().optional(),
	excludeFromTotal: z.boolean().optional(),
	taxable: z.boolean().optional(),
});

const formulaVariablesSchema = z.record(
	z.string().regex(IDENTIFIER, 'variable names must be formula identifiers'),
	z.union([z.string(), z.number().finite(), z.boolean()])
);

/** Exact reviewed pay-terms payload. Functions and Dates are never JSON, so they can never validate here. */
export const frappePayTermsSchema = z.discriminatedUnion('basis', [
	z.strictObject({
		basis: z.literal('monthly'),
		components: z.array(componentSchema).min(1),
		variables: formulaVariablesSchema.optional(),
	}),
	z.strictObject({
		basis: z.literal('timesheet'),
		hourlyRate: nonNegativeNumber,
		hourlyComponent: z.string().trim().min(1).max(100),
		hourlyDependsOnPaymentDays: z.boolean().optional(),
		components: z.array(componentSchema).min(1),
		variables: formulaVariablesSchema.optional(),
	}),
]);

function issueMessages(error: z.ZodError): string[] {
	return error.issues.map(
		(issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`
	);
}

/** Validate a reviewed pay-terms payload exactly, including cross-component rules. */
export function parseFrappePayTerms(value: unknown): FrappePayTerms {
	let terms: FrappePayTerms;
	try {
		terms = frappePayTermsSchema.parse(value);
	} catch (error) {
		if (error instanceof z.ZodError) {
			throw new FrappePayrollInputError(
				'terms_invalid',
				400,
				'Reviewed pay terms are invalid',
				{ issues: issueMessages(error) }
			);
		}
		throw error;
	}
	const names = new Set<string>();
	const abbreviations = new Set<string>();
	for (const component of terms.components) {
		if (names.has(component.name)) {
			throw new FrappePayrollInputError(
				'terms_invalid',
				400,
				`Duplicate salary component name "${component.name}"`,
				{ issues: [`components: duplicate name "${component.name}"`] }
			);
		}
		if (abbreviations.has(component.abbreviation)) {
			throw new FrappePayrollInputError(
				'terms_invalid',
				400,
				`Duplicate salary component abbreviation "${component.abbreviation}"`,
				{
					issues: [
						`components: duplicate abbreviation "${component.abbreviation}"`,
					],
				}
			);
		}
		names.add(component.name);
		abbreviations.add(component.abbreviation);
	}
	if (terms.variables) {
		for (const key of Object.keys(terms.variables)) {
			if (RESERVED_VARIABLES[key] === true) {
				throw new FrappePayrollInputError(
					'terms_invalid',
					400,
					`Formula variable "${key}" is reserved and set by the calculation`,
					{ issues: [`variables.${key}: reserved variable`] }
				);
			}
		}
	}
	if (terms.basis === 'timesheet') {
		const wageHead = terms.components.find(
			(component) =>
				component.name === terms.hourlyComponent && component.type === 'earning'
		);
		if (!wageHead) {
			throw new FrappePayrollInputError(
				'terms_invalid',
				400,
				`hourlyComponent "${terms.hourlyComponent}" must name an earning component`,
				{ issues: ['hourlyComponent: no earning component with that name'] }
			);
		}
	}
	return terms;
}

/** Validate a reviewed India configuration payload exactly. */
export function parseFrappeIndiaConfig(value: unknown): FrappeIndiaConfig {
	try {
		return frappeIndiaConfigSchema.parse(value);
	} catch (error) {
		if (error instanceof z.ZodError) {
			throw new FrappePayrollInputError(
				'india_invalid',
				400,
				'Reviewed India configuration is invalid',
				{ issues: issueMessages(error) }
			);
		}
		throw error;
	}
}

/** Validate a reviewed stored income-tax payload exactly. */
export function parseFrappeStoredIncomeTaxConfig(
	value: unknown
): FrappeStoredIncomeTaxConfig {
	try {
		return frappeStoredIncomeTaxConfigSchema.parse(value);
	} catch (error) {
		if (error instanceof z.ZodError) {
			throw new FrappePayrollInputError(
				'income_tax_invalid',
				400,
				'Reviewed income-tax configuration is invalid',
				{ issues: issueMessages(error) }
			);
		}
		throw error;
	}
}

// --- Row decoding helpers (mysql2 result tuples, DATE_FORMAT strings) ---

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
	return Array.isArray(result)
		? (result.filter((row) => row !== null && typeof row === 'object') as Row[])
		: [];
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

function nonNegativeInteger(value: unknown): number | null {
	if (typeof value === 'number' && Number.isInteger(value) && value >= 0)
		return value;
	if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		const parsed = Number(value);
		return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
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
		throw new FrappePayrollInputError(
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
		throw new FrappePayrollInputError(
			'invalid_input',
			400,
			'month must be YYYY-MM or YYYY-MM-01'
		);
	}
}

/** `YYYY-MM` key for the normalized month start. */
function monthKey(monthStartText: string): string {
	return monthStartText.slice(0, 7);
}

interface CanonicalProfileRow {
	id: number;
	employee_id: number;
	effective_from: string;
	effective_to: string | null;
	is_active: boolean;
	cancelled_at: string | null;
	updated_at: string | null;
}

const CANONICAL_PROFILE_COLUMNS = `id, employee_id,
  DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from,
  DATE_FORMAT(effective_to, '%Y-%m-%d') AS effective_to,
  is_active,
  DATE_FORMAT(cancelled_at, '%Y-%m-%d %H:%i:%s') AS cancelled_at,
  DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
  salary_type, employer_cost, gross_salary, gross,
  basic_plus_da, basic, da, hra, conveyance, call_allowance, other_allowances,
  is_manual_override, pf_applicable, esic_applicable, pt_applicable, mlwf_applicable,
  retention_applicable, bonus_applicable, monthly_bonus, incentive_applicable, insurance_applicable,
  bonus, incentive, retention, insurance, loan_active, loan_amount_per_month,
  advance_active, advance_amount, tds_percentage, std_hours_per_day, std_working_days,
  ot_multiplier`;

function canonicalProfileOf(row: Row): CanonicalProfileRow | null {
	const id = positiveInteger(row.id);
	const employeeId = positiveInteger(row.employee_id);
	const effectiveFrom = text(row.effective_from);
	if (id === null || employeeId === null || effectiveFrom === null) return null;
	return {
		id,
		employee_id: employeeId,
		effective_from: effectiveFrom.slice(0, 10),
		effective_to: text(row.effective_to)?.slice(0, 10) ?? null,
		is_active: flagValue(row.is_active),
		cancelled_at: text(row.cancelled_at),
		updated_at: text(row.updated_at),
	};
}

interface StoredFrappeProfile {
	terms: unknown;
	india: unknown;
	income_tax: unknown;
	reviewed_by: number | null;
	reviewed_at: string | null;
	canonical_updated_at: string | null;
	timeline_version: number | null;
}

async function readStoredProfile(
	db: FrappePayrollDb,
	profileId: number,
	options: { forUpdate?: boolean } = {}
): Promise<StoredFrappeProfile | null> {
	const [result] = await db.execute(
		`SELECT terms, india, income_tax, reviewed_by,
          DATE_FORMAT(reviewed_at, '%Y-%m-%d %H:%i:%s') AS reviewed_at,
          DATE_FORMAT(canonical_updated_at, '%Y-%m-%d %H:%i:%s') AS canonical_updated_at,
          timeline_version
       FROM frappe_salary_profiles
      WHERE profile_id = ?
      LIMIT 1${options.forUpdate ? ' FOR UPDATE' : ''}`,
		[profileId]
	);
	const row = rowsOf(result)[0];
	if (!row) return null;
	return {
		terms: jsonValue(row.terms),
		india: jsonValue(row.india),
		income_tax: jsonValue(row.income_tax),
		reviewed_by: positiveInteger(row.reviewed_by),
		reviewed_at: text(row.reviewed_at),
		canonical_updated_at: text(row.canonical_updated_at),
		timeline_version: nonNegativeInteger(row.timeline_version),
	};
}

/**
 * A review freezes this canonical agreement's `updated_at`. Payroll use also
 * advances the Employee's timeline version, so that version is audit evidence,
 * not a reason to invalidate unchanged pay terms in the following month.
 */
function assertReviewFresh(
	stored: StoredFrappeProfile | null,
	canonicalUpdatedAt: string | null,
	employeeId: number
): void {
	if (stored === null || stored.terms === null || stored.terms === undefined) {
		return;
	}
	if (
		stored.canonical_updated_at === null ||
		stored.canonical_updated_at !== canonicalUpdatedAt
	) {
		throw new FrappePayrollInputError(
			'terms_stale',
			409,
			`Reviewed terms for Employee ${employeeId} predate a later canonical agreement change; re-review is required`,
			{ employeeId }
		);
	}
}

function reviewedTermsOf(
	stored: StoredFrappeProfile | null,
	employeeId: number
): FrappePayTerms {
	if (stored === null || stored.terms === null) {
		throw new FrappePayrollInputError(
			'terms_unreviewed',
			422,
			`Employee ${employeeId} has no reviewed Frappe pay terms`,
			{ employeeId }
		);
	}
	try {
		return parseFrappePayTerms(stored.terms);
	} catch (error) {
		if (error instanceof FrappePayrollInputError) {
			throw new FrappePayrollInputError(error.code, 422, error.message, {
				employeeId,
				issues: error.issues,
			});
		}
		throw error;
	}
}

function storedConfig<T>(
	value: unknown,
	parse: (candidate: unknown) => T,
	code: FrappePayrollInputErrorCode,
	employeeId: number
): T | null {
	if (value === null) return null;
	if (value === undefined) {
		throw new FrappePayrollInputError(
			code,
			422,
			`Employee ${employeeId} has a stored configuration that is not valid JSON`,
			{ employeeId }
		);
	}
	try {
		return parse(value);
	} catch (error) {
		if (error instanceof FrappePayrollInputError) {
			throw new FrappePayrollInputError(error.code, 422, error.message, {
				employeeId,
				issues: error.issues,
			});
		}
		throw error;
	}
}

function approvalOf(row: Row): FrappeTimesheetApproval | null {
	const id = positiveInteger(row.id);
	const employeeId = positiveInteger(row.employee_id);
	const profileId = positiveInteger(row.profile_id);
	const approvedBy = positiveInteger(row.approved_by);
	const hours = decimalNumber(row.total_hours);
	const month = text(row.month)?.slice(0, 10);
	if (
		id === null ||
		employeeId === null ||
		profileId === null ||
		approvedBy === null ||
		hours === null ||
		month == null
	) {
		return null;
	}
	const source = jsonValue(row.source) as FrappeTimesheetApprovalSource | null;
	if (source === null || typeof source !== 'object') return null;
	return {
		id,
		employee_id: employeeId,
		profile_id: profileId,
		month,
		hours,
		approved_by: approvedBy,
		approved_at: text(row.approved_at),
		source,
	};
}

const APPROVAL_COLUMNS = `id, employee_id, profile_id,
  DATE_FORMAT(month, '%Y-%m-01') AS month,
  total_hours, source, approved_by,
  DATE_FORMAT(approved_at, '%Y-%m-%d %H:%i:%s') AS approved_at`;

/**
 * Live canonical Logged Hours for one Employee/month from the
 * `logged_activity_assignments` view (legacy entries plus the Work Period
 * projection, Cancelled assignments excluded), resolved per assignment.
 * Shared by approval calculation and the independent review read.
 */
async function canonicalLoggedHours(
	db: FrappePayrollDb,
	employeeId: number,
	key: string
): Promise<{
	total: number;
	assignments: FrappeTimesheetApprovalSource['assignments'];
}> {
	const [result] = await db.execute(
		`SELECT uaa.id AS assignment_id, uaa.employee_id, uaa.user_id,
          u.employee_id AS user_employee_id,
          u.vendor_id AS user_vendor_id, uaa.daily_entries
       FROM logged_activity_assignments uaa
       LEFT JOIN users u ON u.id = uaa.user_id AND u.isDelete = 0
      WHERE (uaa.employee_id = ? OR u.employee_id = ?)
        AND uaa.status <> 'Cancelled'
        AND uaa.daily_entries IS NOT NULL
        AND uaa.daily_entries NOT IN ('', '[]')`,
		[employeeId, employeeId]
	);
	const payloads: unknown[] = [];
	const assignments: FrappeTimesheetApprovalSource['assignments'] = [];
	for (const row of rowsOf(result)) {
		const attribution = resolveLoggedHoursAttribution({
			employee_id: (row.employee_id as number | string | null) ?? null,
			user_employee_id:
				(row.user_employee_id as number | string | null) ?? null,
			user_id: (row.user_id as number | string | null) ?? null,
			user_vendor_id: (row.user_vendor_id as number | string | null) ?? null,
		});
		if (
			attribution.kind !== 'employee' ||
			attribution.employeeId !== employeeId
		)
			continue;
		payloads.push(row.daily_entries);
		const entries = parseDailyEntries(row.daily_entries).filter((entry) =>
			entry.date.startsWith(key)
		);
		if (entries.length === 0) continue;
		const hours =
			Math.round(entries.reduce((sum, entry) => sum + entry.hours, 0) * 100) /
			100;
		assignments.push({
			assignment_id: String(row.assignment_id ?? ''),
			hours,
			entries,
		});
	}
	return { total: sumLoggedHoursForMonth(payloads, key), assignments };
}

// --- Loader ---

/**
 * Load Frappe inputs for a resolved roster, one entry per Employee.
 *
 * Only the canonical active agreement identity prices: a legacy
 * `salary_structures` source, a profile that does not belong to the Employee,
 * an inactive/cancelled agreement, or one not covering the month anchor
 * blocks with a named error.
 *
 * Pay terms and India configuration derive from the canonical Salary Profile
 * by default. A fresh reviewed `frappe_salary_profiles` row overrides those
 * derived terms; a stale review falls back to the canonical profile. For a
 * timesheet-basis member, an approved Payable Hours snapshot is used when
 * present; otherwise the month's live canonical Timesheet hours are used, so
 * no manual approval is required.
 *
 * Reads only — the caller holds the run/Employee locks in its transaction.
 */
export async function loadFrappePayrollInputs(
	db: FrappePayrollDb,
	month: string,
	members: readonly FrappePayrollMemberInput[],
	onEmployeeError?: (employeeId: number, error: FrappePayrollInputError) => void
): Promise<Map<number, FrappePayrollInput>> {
	const start = monthStart(month);
	const key = monthKey(start);

	const byEmployee = new Map<number, FrappePayrollMemberInput>();
	for (const member of members) {
		const employeeId = validId(member.employee_id, 'employee_id');
		const existing = byEmployee.get(employeeId);
		if (existing && existing.profile_id !== member.profile_id) {
			throw new FrappePayrollInputError(
				'agreement_mismatch',
				409,
				`Employee ${employeeId} appears twice with different agreements`,
				{ employeeId }
			);
		}
		byEmployee.set(employeeId, member);
	}
	const result = new Map<number, FrappePayrollInput>();
	if (byEmployee.size === 0) return result;

	const employeeIds = [...byEmployee.keys()].sort((a, b) => a - b);
	const placeholders = employeeIds.map(() => '?').join(', ');

	const [employeeResult] = await db.execute(
		`SELECT id,
          DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date,
          DATE_FORMAT(hire_date, '%Y-%m-%d') AS hire_date,
          DATE_FORMAT(dob, '%Y-%m-%d') AS dob, gender, state
       FROM employees
      WHERE id IN (${placeholders})`,
		employeeIds
	);
	const employeeById = new Map<
		number,
		{
			joining_date: string | null;
			hire_date: string | null;
			dob: string | null;
			gender: string | null;
			state: string | null;
		}
	>();
	for (const row of rowsOf(employeeResult)) {
		const id = positiveInteger(row.id);
		if (id !== null) {
			employeeById.set(id, {
				joining_date: text(row.joining_date),
				hire_date: text(row.hire_date),
				dob: text(row.dob),
				gender: text(row.gender),
				state: text(row.state),
			});
		}
	}

	const profileIds: number[] = [];
	for (const [employeeId, member] of byEmployee) {
		try {
			if (!employeeById.has(employeeId)) {
				throw new FrappePayrollInputError(
					'employee_not_found',
					404,
					`Employee ${employeeId} does not exist`,
					{ employeeId }
				);
			}
			if (member.profile_source === 'salary_structures') {
				throw new FrappePayrollInputError(
					'legacy_agreement',
					422,
					`Employee ${employeeId} resolves to a legacy salary structure, which never prices a new-mode slip`,
					{ employeeId }
				);
			}
			if (
				member.profile_source !== null &&
				member.profile_source !== 'employee_salary_profile'
			) {
				throw new FrappePayrollInputError(
					'invalid_input',
					400,
					`Employee ${employeeId} has an unknown agreement source "${member.profile_source}"`,
					{ employeeId }
				);
			}
			if (member.profile_id === null) {
				throw new FrappePayrollInputError(
					'agreement_not_found',
					422,
					`Employee ${employeeId} has no covering canonical agreement for ${key}`,
					{ employeeId }
				);
			}
			profileIds.push(validId(member.profile_id, 'profile_id'));
		} catch (error) {
			if (!onEmployeeError || !(error instanceof FrappePayrollInputError))
				throw error;
			onEmployeeError(employeeId, error);
			byEmployee.delete(employeeId);
		}
	}
	if (profileIds.length === 0) return result;

	const profilePlaceholders = profileIds.map(() => '?').join(', ');
	const [profileResult] = await db.execute(
		`SELECT ${CANONICAL_PROFILE_COLUMNS}
       FROM employee_salary_profile
      WHERE id IN (${profilePlaceholders})`,
		profileIds
	);
	const canonicalById = new Map<number, CanonicalProfileRow>();
	const canonicalRowById = new Map<number, Row>();
	for (const row of rowsOf(profileResult)) {
		const profile = canonicalProfileOf(row);
		if (profile !== null) {
			canonicalById.set(profile.id, profile);
			canonicalRowById.set(profile.id, row);
		}
	}

	const [storedResult] = await db.execute(
		`SELECT profile_id, terms, india, income_tax,
          DATE_FORMAT(canonical_updated_at, '%Y-%m-%d %H:%i:%s') AS canonical_updated_at,
          timeline_version
       FROM frappe_salary_profiles
      WHERE profile_id IN (${profilePlaceholders})`,
		profileIds
	);
	const storedById = new Map<number, StoredFrappeProfile>();
	for (const row of rowsOf(storedResult)) {
		const profileId = positiveInteger(row.profile_id);
		if (profileId !== null) {
			storedById.set(profileId, {
				terms: jsonValue(row.terms),
				india: jsonValue(row.india),
				income_tax: jsonValue(row.income_tax),
				reviewed_by: null,
				reviewed_at: null,
				canonical_updated_at: text(row.canonical_updated_at),
				timeline_version: nonNegativeInteger(row.timeline_version),
			});
		}
	}

	let monthWorkingDaysPromise: Promise<number> | null = null;
	const getMonthWorkingDays = () =>
		(monthWorkingDaysPromise ??= loadFrappeMonthWorkingDays(db, key));

	const inputs = new Map<number, FrappePayrollInput>();
	for (const [employeeId, member] of byEmployee) {
		try {
			const profileId = member.profile_id as number;
			const canonical = canonicalById.get(profileId);
			if (!canonical) {
				throw new FrappePayrollInputError(
					'agreement_not_found',
					422,
					`Canonical agreement ${profileId} for Employee ${employeeId} does not exist`,
					{ employeeId }
				);
			}
			if (canonical.employee_id !== employeeId) {
				throw new FrappePayrollInputError(
					'agreement_mismatch',
					409,
					`Agreement ${profileId} belongs to Employee ${canonical.employee_id}, not ${employeeId}`,
					{ employeeId }
				);
			}
			if (!canonical.is_active || canonical.cancelled_at !== null) {
				throw new FrappePayrollInputError(
					'agreement_not_active',
					409,
					`Agreement ${profileId} for Employee ${employeeId} is not an active canonical agreement`,
					{ employeeId }
				);
			}
			const employee = employeeById.get(employeeId)!;
			const anchor = salaryMonthAnchor(
				start,
				employee.joining_date ?? employee.hire_date
			);
			if (
				canonical.effective_from > anchor ||
				(canonical.effective_to !== null && canonical.effective_to < anchor)
			) {
				throw new FrappePayrollInputError(
					'agreement_not_covering',
					422,
					`Agreement ${profileId} for Employee ${employeeId} does not cover ${key}`,
					{ employeeId }
				);
			}
			const stored = storedById.get(profileId) ?? null;
			const freshReview =
				stored !== null &&
				stored.terms !== null &&
				stored.terms !== undefined &&
				stored.canonical_updated_at === canonical.updated_at;
			if (freshReview) {
				inputs.set(employeeId, {
					profileId,
					terms: reviewedTermsOf(stored, employeeId),
					india: storedConfig(
						stored.india,
						parseFrappeIndiaConfig,
						'india_invalid',
						employeeId
					),
					incomeTax: storedConfig(
						stored.income_tax,
						parseFrappeStoredIncomeTaxConfig,
						'income_tax_invalid',
						employeeId
					),
					timesheet: null,
				});
			} else {
				const profileRow = canonicalRowById.get(profileId);
				if (!profileRow) {
					throw new FrappePayrollInputError(
						'agreement_not_found',
						422,
						`Canonical agreement ${profileId} for Employee ${employeeId} could not be read`,
						{ employeeId }
					);
				}
				let derived;
				try {
					const workingDays =
						text(profileRow.salary_type)?.toLowerCase() === 'hourly'
							? await getMonthWorkingDays()
							: undefined;
					derived = deriveFrappeProfilePayroll(
						profileRow,
						{
							state: employee.state,
							gender: employee.gender,
							dob: employee.dob,
						},
						{ workingDays }
					);
				} catch (error) {
					throw new FrappePayrollInputError(
						error instanceof FrappeProfileTermsError
							? error.code
							: 'terms_invalid',
						422,
						`Employee ${employeeId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
						{ employeeId }
					);
				}
				inputs.set(employeeId, {
					profileId,
					terms: derived.terms,
					india: derived.india,
					incomeTax: null,
					timesheet: null,
				});
			}
		} catch (error) {
			if (!onEmployeeError || !(error instanceof FrappePayrollInputError))
				throw error;
			onEmployeeError(employeeId, error);
		}
	}

	const timesheetIds = employeeIds.filter(
		(employeeId) => inputs.get(employeeId)?.terms.basis === 'timesheet'
	);
	if (timesheetIds.length > 0) {
		const approvalPlaceholders = timesheetIds.map(() => '?').join(', ');
		const [approvalResult] = await db.execute(
			`SELECT ${APPROVAL_COLUMNS}
           FROM frappe_payroll_timesheet_approvals
          WHERE employee_id IN (${approvalPlaceholders})
            AND month = ?`,
			[...timesheetIds, start]
		);
		const approvalByEmployee = new Map<number, FrappeTimesheetApproval>();
		for (const row of rowsOf(approvalResult)) {
			const approval = approvalOf(row);
			if (approval !== null)
				approvalByEmployee.set(approval.employee_id, approval);
		}
		for (const employeeId of timesheetIds) {
			const input = inputs.get(employeeId) as FrappePayrollInput;
			const approval = approvalByEmployee.get(employeeId);
			if (approval && approval.profile_id === input.profileId) {
				input.timesheet = { id: approval.id, hours: approval.hours };
				continue;
			}
			const live = await canonicalLoggedHours(db, employeeId, key);
			input.timesheet = { id: null, hours: live.total };
		}
	}

	for (const [employeeId, input] of inputs) result.set(employeeId, input);
	return result;
}

// --- Reviewed terms command ---

export interface SaveReviewedTermsResult {
	profile_id: number;
	employee_id: number;
	basis: FrappePayTerms['basis'];
	india_set: boolean;
	income_tax_set: boolean;
	reviewed_by: number;
	reviewed_at: string | null;
}

/**
 * Save (or replace) the reviewed terms for one canonical agreement.
 *
 * Replacement is refused once the exact agreement has durable payroll use or
 * ambiguous history (`agreement_used`): payroll-use protection survives slip
 * deletion and run reopen, so a used agreement's terms are never rewritten.
 * `india`/`incomeTax` of `undefined` preserve the stored configuration;
 * explicit `null` disables it; an object is validated exactly and stored.
 * The audit entry records only state flags, never the payload itself.
 */
export async function saveReviewedFrappeTerms(
	db: FrappePayrollDb,
	input: {
		employeeId: number;
		profileId: number;
		terms: unknown;
		india?: unknown;
		incomeTax?: unknown;
	},
	actorId: number
): Promise<SaveReviewedTermsResult> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const profileId = validId(input.profileId, 'profile_id');
	const actor = validId(actorId, 'actor id');
	const terms = parseFrappePayTerms(input.terms);
	const indiaProvided = input.india !== undefined;
	const incomeTaxProvided = input.incomeTax !== undefined;
	const india =
		indiaProvided && input.india !== null
			? parseFrappeIndiaConfig(input.india)
			: null;
	const incomeTax =
		incomeTaxProvided && input.incomeTax !== null
			? parseFrappeStoredIncomeTaxConfig(input.incomeTax)
			: null;

	const locked = await lockSalaryEmployees(db, [employeeId]);
	const timelineVersion = locked.locks[0]?.timeline_version;
	if (locked.locks.length === 0) {
		throw new FrappePayrollInputError(
			'employee_not_found',
			404,
			`Employee ${employeeId} does not exist`,
			{ employeeId }
		);
	}

	const [profileResult] = await db.execute(
		`SELECT ${CANONICAL_PROFILE_COLUMNS}
       FROM employee_salary_profile
      WHERE id = ?
      LIMIT 1
      FOR UPDATE`,
		[profileId]
	);
	const canonical = canonicalProfileOf(rowsOf(profileResult)[0] ?? {});
	if (canonical === null) {
		throw new FrappePayrollInputError(
			'agreement_not_found',
			404,
			`Canonical agreement ${profileId} does not exist`,
			{ employeeId }
		);
	}
	if (canonical.employee_id !== employeeId) {
		throw new FrappePayrollInputError(
			'agreement_mismatch',
			409,
			`Agreement ${profileId} belongs to Employee ${canonical.employee_id}, not ${employeeId}`,
			{ employeeId }
		);
	}
	if (!canonical.is_active || canonical.cancelled_at !== null) {
		throw new FrappePayrollInputError(
			'agreement_not_active',
			409,
			`Agreement ${profileId} is not an active canonical agreement`,
			{ employeeId }
		);
	}

	const existing = await readStoredProfile(db, profileId, { forUpdate: true });
	const previouslyReviewed =
		existing !== null &&
		existing.terms !== null &&
		existing.terms !== undefined;
	if (previouslyReviewed) {
		const use = await readSalaryUseStatus(db, employeeId, {
			agreementId: profileId,
			agreementSource: 'employee_salary_profile',
		});
		if (use.used || use.ambiguous || use.unknown_history) {
			throw new FrappePayrollInputError(
				'agreement_used',
				409,
				`Agreement ${profileId} has already been used by payroll; its reviewed terms cannot be replaced`,
				{ employeeId }
			);
		}
	}

	const effectiveIndia = indiaProvided
		? india
		: existing !== null && existing.india !== undefined
			? existing.india
			: null;
	const effectiveIncomeTax = incomeTaxProvided
		? incomeTax
		: existing !== null && existing.income_tax !== undefined
			? existing.income_tax
			: null;

	await db.execute(
		`INSERT INTO frappe_salary_profiles
        (profile_id, employee_id, terms, india, income_tax, reviewed_by, reviewed_at,
         canonical_updated_at, timeline_version)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)
       ON DUPLICATE KEY UPDATE
         employee_id = VALUES(employee_id),
         terms = VALUES(terms),
         india = VALUES(india),
         income_tax = VALUES(income_tax),
         reviewed_by = VALUES(reviewed_by),
         reviewed_at = CURRENT_TIMESTAMP,
         canonical_updated_at = VALUES(canonical_updated_at),
         timeline_version = VALUES(timeline_version)`,
		[
			profileId,
			employeeId,
			JSON.stringify(terms),
			effectiveIndia === null ? null : JSON.stringify(effectiveIndia),
			effectiveIncomeTax === null ? null : JSON.stringify(effectiveIncomeTax),
			actor,
			canonical.updated_at,
			timelineVersion ?? 0,
		]
	);

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.SALARY_PROFILE,
		entityId: profileId,
		action: PAYROLL_AUDIT_ACTION.UPDATE,
		employeeId,
		performedBy: actor,
		oldValues: auditSnapshot({
			reviewed: previouslyReviewed,
		}),
		newValues: auditSnapshot({
			reviewed: true,
			basis: terms.basis,
			india: indiaProvided
				? india === null
					? 'disabled'
					: 'set'
				: 'unchanged',
			income_tax: incomeTaxProvided
				? incomeTax === null
					? 'disabled'
					: 'set'
				: 'unchanged',
		}),
		required: true,
	});

	const stored = await readStoredProfile(db, profileId);
	return {
		profile_id: profileId,
		employee_id: employeeId,
		basis: terms.basis,
		india_set: effectiveIndia !== null,
		income_tax_set: effectiveIncomeTax !== null,
		reviewed_by: stored?.reviewed_by ?? actor,
		reviewed_at: stored?.reviewed_at ?? null,
	};
}

// --- Timesheet approval command ---

/** Lock the month's run row when one exists; returns its status or null. */
async function lockExistingPayrollRun(
	db: FrappePayrollDb,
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
 * Approve one month's Payable Hours for a timesheet-basis agreement.
 *
 * Hours are calculated here from canonical `logged_activity_assignments`
 * time — the request carries only Employee and month. Re-approval replaces
 * the snapshot only while no Payroll Slip exists for the Employee/month and
 * the month's run is not finalized/paid, so a paid month can never be
 * re-approved accidentally and an existing slip's input never changes. The
 * returned approval is an independent read of the persisted row.
 */
export async function approveFrappeTimesheet(
	db: FrappePayrollDb,
	input: { employeeId: number; month: string },
	actorId: number
): Promise<FrappeTimesheetApproval> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const actor = validId(actorId, 'actor id');
	const start = monthStart(input.month);
	const key = monthKey(start);

	const runStatus = await lockExistingPayrollRun(db, start);
	if (runStatus === 'finalized' || runStatus === 'paid') {
		throw new FrappePayrollInputError(
			'month_locked',
			409,
			`The Payroll Run for ${key} is ${runStatus}; Payable Hours cannot be re-approved`,
			{ employeeId }
		);
	}

	const locked = await lockSalaryEmployees(db, [employeeId]);
	const lock = locked.locks[0];
	if (!lock) {
		throw new FrappePayrollInputError(
			'employee_not_found',
			404,
			`Employee ${employeeId} does not exist`,
			{ employeeId }
		);
	}

	const agreements = (await readSalaryAgreements(
		db,
		employeeId
	)) as SalaryProfileRow[];
	const anchor = salaryMonthAnchor(start, lock.joining_date ?? lock.hire_date);
	const resolution = resolveSalaryAgreementAt(agreements, anchor);
	if (resolution.state !== 'selected' || resolution.agreement_id === null) {
		throw new FrappePayrollInputError(
			'agreement_not_covering',
			422,
			resolution.state === 'ambiguous'
				? `Employee ${employeeId} has ambiguous covering agreements for ${key}`
				: `Employee ${employeeId} has no covering canonical agreement for ${key}`,
			{ employeeId }
		);
	}
	const profileId = resolution.agreement_id;

	const stored = await readStoredProfile(db, profileId, { forUpdate: true });
	const canonicalUpdatedAt = text(resolution.profile?.updated_at);
	const freshReview =
		stored !== null &&
		stored.terms !== null &&
		stored.terms !== undefined &&
		stored.canonical_updated_at === canonicalUpdatedAt;
	const basis: FrappePayTerms['basis'] = freshReview
		? reviewedTermsOf(stored, employeeId).basis
		: text(resolution.profile?.salary_type)?.toLowerCase() === 'hourly'
			? 'timesheet'
			: 'monthly';
	if (basis !== 'timesheet') {
		throw new FrappePayrollInputError(
			'invalid_basis',
			409,
			`Agreement ${profileId} is monthly-basis; Payable Hours approval applies only to timesheet-basis agreements`,
			{ employeeId }
		);
	}

	const [slipResult] = await db.execute(
		`SELECT id FROM payroll_slips
      WHERE employee_id = ? AND month = ?
      LIMIT 1`,
		[employeeId, start]
	);
	if (rowsOf(slipResult).length > 0) {
		throw new FrappePayrollInputError(
			'slip_exists',
			409,
			`A Payroll Slip already exists for Employee ${employeeId} in ${key}; its approved Payable Hours cannot change`,
			{ employeeId }
		);
	}

	const { total, assignments } = await canonicalLoggedHours(
		db,
		employeeId,
		key
	);
	const source: FrappeTimesheetApprovalSource = {
		source: 'logged_activity_assignments',
		month: key,
		total_hours: total,
		assignments,
	};

	await db.execute(
		`INSERT INTO frappe_payroll_timesheet_approvals
        (employee_id, profile_id, month, total_hours, source, approved_by, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE
         profile_id = VALUES(profile_id),
         total_hours = VALUES(total_hours),
         source = VALUES(source),
         approved_by = VALUES(approved_by),
         approved_at = CURRENT_TIMESTAMP`,
		[
			employeeId,
			profileId,
			start,
			total.toFixed(2),
			JSON.stringify(source),
			actor,
		]
	);

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.SALARY_PROFILE,
		entityId: profileId,
		action: PAYROLL_AUDIT_ACTION.UPDATE,
		employeeId,
		month: Number(start.slice(5, 7)),
		year: Number(start.slice(0, 4)),
		performedBy: actor,
		newValues: auditSnapshot({
			timesheet_approval: { month: key, hours: total, profile_id: profileId },
		}),
		required: true,
	});

	const [readResult] = await db.execute(
		`SELECT ${APPROVAL_COLUMNS}
       FROM frappe_payroll_timesheet_approvals
      WHERE employee_id = ? AND month = ?
      LIMIT 1`,
		[employeeId, start]
	);
	const approval = approvalOf(rowsOf(readResult)[0] ?? {});
	if (approval === null) {
		throw new Error(
			`Approved Payable Hours for Employee ${employeeId} in ${key} could not be read back`
		);
	}
	return approval;
}

// --- Independent review read ---

/**
 * Read the stored reviewed agreement, the stored approval, and live canonical
 * hours for comparison. The approval is the payable figure; live hours only
 * show what re-approval would capture. Reads only, no locks taken.
 */
export async function readFrappeInputReview(
	db: FrappePayrollDb,
	input: { employeeId: number; month: string }
): Promise<FrappeInputReview> {
	const employeeId = validId(input.employeeId, 'employee_id');
	const start = monthStart(input.month);
	const key = monthKey(start);

	const [employeeResult] = await db.execute(
		`SELECT id,
          DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date,
          DATE_FORMAT(hire_date, '%Y-%m-%d') AS hire_date
       FROM employees
      WHERE id = ?
      LIMIT 1`,
		[employeeId]
	);
	const employeeRow = rowsOf(employeeResult)[0];
	if (!employeeRow) {
		throw new FrappePayrollInputError(
			'employee_not_found',
			404,
			`Employee ${employeeId} does not exist`,
			{ employeeId }
		);
	}
	const employmentStart =
		text(employeeRow.joining_date) ?? text(employeeRow.hire_date);

	const agreements = (await readSalaryAgreements(
		db,
		employeeId
	)) as SalaryProfileRow[];
	const anchor = salaryMonthAnchor(start, employmentStart);
	const resolution = resolveSalaryAgreementAt(agreements, anchor);
	const profileId = resolution.agreement_id;

	let reviewed: FrappeInputReview['reviewed'] = null;
	if (profileId !== null) {
		const stored = await readStoredProfile(db, profileId);
		if (
			stored !== null &&
			stored.terms !== null &&
			stored.terms !== undefined
		) {
			reviewed = {
				terms: reviewedTermsOf(stored, employeeId),
				india: storedConfig(
					stored.india,
					parseFrappeIndiaConfig,
					'india_invalid',
					employeeId
				),
				incomeTax: storedConfig(
					stored.income_tax,
					parseFrappeStoredIncomeTaxConfig,
					'income_tax_invalid',
					employeeId
				),
				reviewed_by: stored.reviewed_by,
				reviewed_at: stored.reviewed_at,
			};
		}
	}

	const [approvalResult] = await db.execute(
		`SELECT ${APPROVAL_COLUMNS}
       FROM frappe_payroll_timesheet_approvals
      WHERE employee_id = ? AND month = ?
      LIMIT 1`,
		[employeeId, start]
	);
	const approval = approvalOf(rowsOf(approvalResult)[0] ?? {});

	const { total } = await canonicalLoggedHours(db, employeeId, key);

	return {
		employee_id: employeeId,
		month: key,
		agreement_state: resolution.state,
		profile_id: profileId,
		candidate_ids: resolution.conflict_ids,
		reviewed,
		approval,
		live_hours: total,
	};
}

export type { FrappeTaxMoneyInput };
