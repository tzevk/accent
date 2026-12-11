import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { add, R } from '@/lib/money';
import {
	selectStatutoryCompanySettings,
	selectStatutoryEmployeeEligibility,
	statutoryCompanySettingsSchema,
	statutoryEmployeeEligibilitySchema,
	statutoryOpeningsSchema,
	type StatutoryCompanySettingsResolution,
	type StatutoryEmployeeEligibilityResolution,
	type StatutoryOpeningRecord,
} from '@/lib/statutory-payroll-evidence';
import { salaryPeriodBounds } from '@/lib/salary-profile-timeline';
import {
	readStatutoryCompanySettingsRecords,
	readStatutoryEmployeeEligibilityRecords,
	readStatutoryOpeningRecords,
} from '@/server/payroll-statutory-evidence';
import {
	fiscalYearPeriod,
	getProfessionalTaxStateConfig,
	halfYearPeriod,
	type CompanyStatutorySettings,
	type IndiaPayrollEmployeeConfig,
} from './india-statutory-contributions';
import type {
	ExplicitTaxAmount,
	IndiaTaxSlabDefinition,
} from './india-income-tax';
import type { IndiaIncomeTaxStageInput } from './statutory-pipeline';

/**
 * Caller-owned reader and pure reconciliation builder for the statutory
 * pipeline's normalized evidence (#501, ADR-0040).
 *
 * `buildStatutoryPayrollInputs` turns dated reviewed company/employee
 * evidence, reviewed opening figures, employment dates, and recorded
 * Payroll Slip tax into the exact `company`, `employee`, and `incomeTax`
 * shapes `calculatePayrollWithIndiaStatutory` consumes — or blocks with
 * typed reasons. `readStatutoryPayrollInputs` loads that evidence on the
 * caller's connection; every source fails independently into an
 * `unavailable` state, never into a fallback value.
 *
 * Recorded-slip contribution, stated plainly so no reader overclaims it:
 * - Tax deducted: only counted slips supply their stored `tds` column —
 *   paid/processed slips in a finalized/paid run, plus grandfathered
 *   no-run legacy slips when paid. Draft or unpaid slips never count as
 *   tax deducted; their months fall to reviewed openings or gap. A counted
 *   slip whose `tds` is null or unreadable supplies nothing for its month
 *   and blocks that month by name.
 * - Taxable earnings and periodic Professional Tax: an authoritative
 *   newly calculated slip supplies its frozen provenance instead of a
 *   reviewed opening — `currentTaxableEarnings` for taxable earnings, and
 *   the frozen gross plus Professional Tax line for periodic PT. Authoritative
 *   means the month's Payroll Run is `finalized` or `paid`, the slip's
 *   payment status is `paid` or `processed`, and the frozen provenance
 *   Employee, month, and company all match this calculation. Gross pay is
 *   never substituted for taxable earnings, and an opening fragment covering
 *   a month a provenance slip also covers blocks instead of double-counting.
 * - Legacy slips without frozen provenance supply no taxable or periodic PT
 *   figure (`payroll_slips` has no taxable-earnings column, and its `pt`
 *   column was priced by the legacy Maharashtra-only schedule), so those
 *   months still require reviewed opening records.
 *
 * Reconciliation is per figure and per month. Every month from the later of
 * the fiscal-year start and the employment start, up to the month before
 * the target period, must be observed by that figure's sources. An
 * unobserved month blocks with `opening_gap`; it never becomes zero.
 * Opening coverage that overlaps another opening, a recorded slip (tax
 * figure), or a month outside the window blocks instead of being silently
 * clipped or double-counted. An empty window (the first month of the
 * fiscal year, or a joining month) is an explicit zero, because there are
 * no prior months to observe.
 *
 * Not supplied here, by design: the dated tax slab choice, the taxable
 * earning codes, the TDS component code/precision, and
 * `remainingSubPeriods` stay caller evidence (the pipeline validates them).
 * This module invents no company identity (`companyKey` is the caller's),
 * no employment state (employees.state is a postal address, never read),
 * and no statutory rule beyond the pinned PT frequency periods it asks the
 * contributions module to resolve.
 */

// ── Evidence input shapes ───────────────────────────────────────────────

export type StatutoryEmploymentEvidence =
	| Readonly<{
			state: 'read';
			joiningDate: string | null;
			hireDate: string | null;
			exitDate: string | null;
			gender: string | null;
	  }>
	| Readonly<{ state: 'unavailable' }>
	| Readonly<{ state: 'not_found' }>;

/** Frozen figures read from one slip's recorded calculation provenance. */
export type RecordedSlipProvenanceEvidence = Readonly<{
	employeeId: number;
	/** Provenance month as `YYYY-MM`. */
	month: string;
	/** Frozen payload `companyKey`; null on pre-field rows, which supply no figures. */
	company: string | null;
	/** Frozen current-period taxable earnings, or null when not calculated. */
	currentTaxableEarnings: string | null;
	/** Frozen slip gross pay (the periodic PT base), or null when unreadable. */
	grossPay: string | null;
	/** Frozen Professional Tax line amount, or null when no such line exists. */
	professionalTax: string | null;
}>;

export type RecordedSlipEvidence = Readonly<{
	slipId: number;
	/** Payroll month as `YYYY-MM`. */
	month: string;
	/** Stored `tds` column as decimal text, or null when not recorded. */
	taxDeducted: string | null;
	paymentStatus: string | null;
	/** Payroll Run status for the slip month, or null when no run exists. */
	runStatus?: string | null;
	/** Frozen provenance figures; absent on legacy slips. */
	provenance?: RecordedSlipProvenanceEvidence | null;
	/** Stored `pt` column as decimal text; corroborates an absent frozen PT line. */
	storedProfessionalTax?: string | null;
}>;

export type RecordedSlipTaxEvidence =
	| Readonly<{ state: 'read'; slips: readonly RecordedSlipEvidence[] }>
	| Readonly<{ state: 'unavailable' }>;

export type StatutoryOpeningsEvidence =
	| Readonly<{ state: 'read'; records: readonly StatutoryOpeningRecord[] }>
	| Readonly<{ state: 'unavailable' }>;

export type StatutoryIncomeTaxEvidenceInput =
	| Readonly<{ kind: 'none' }>
	| Readonly<{
			kind: 'configured';
			/** Dated slab chosen by the caller; effectiveFrom must be on or before the period start. */
			taxSlab: IndiaTaxSlabDefinition;
			/** Passed through untouched; the pipeline owns its validation. */
			remainingSubPeriods: ExplicitTaxAmount;
			taxableEarningCodes: readonly string[];
			tdsComponentCode: string;
			tdsPrecision: number;
			dependsOnPaymentDays?: boolean;
	  }>;

export type StatutoryPayrollEvidenceInput = Readonly<{
	employeeId: number;
	/** Caller-resolved company identity, exactly as recorded in the evidence table. */
	companyKey: string;
	period: Readonly<{ startDate: string; endDate: string }>;
	company: StatutoryCompanySettingsResolution;
	employeeEligibility: StatutoryEmployeeEligibilityResolution;
	openings: StatutoryOpeningsEvidence;
	recordedSlips: RecordedSlipTaxEvidence;
	employment: StatutoryEmploymentEvidence;
	incomeTax: StatutoryIncomeTaxEvidenceInput;
}>;

// ── Blockers and results ────────────────────────────────────────────────

export type StatutoryInputFigure =
	| 'taxableEarnings'
	| 'taxDeducted'
	| 'professionalTax';

export type StatutoryInputBlockerCode =
	| 'period_invalid'
	| 'company_settings_missing'
	| 'company_settings_unreviewed'
	| 'company_settings_ambiguous'
	| 'company_settings_unavailable'
	| 'company_settings_invalid'
	| 'employee_eligibility_missing'
	| 'employee_eligibility_unreviewed'
	| 'employee_eligibility_ambiguous'
	| 'employee_eligibility_unavailable'
	| 'employee_eligibility_invalid'
	| 'employment_evidence_unavailable'
	| 'employee_not_found'
	| 'employment_dates_invalid'
	| 'employment_outside_period'
	| 'openings_unavailable'
	| 'opening_record_invalid'
	| 'opening_record_fiscal_year_mismatch'
	| 'opening_record_employee_mismatch'
	| 'opening_coverage_outside_window'
	| 'opening_overlap'
	| 'tax_opening_overlaps_recorded_slip'
	| 'opening_gap'
	| 'opening_overlaps_recorded_slip'
	| 'recorded_slip_provenance_mismatch'
	| 'recorded_slips_unavailable'
	| 'recorded_slip_tax_unavailable'
	| 'recorded_slip_duplicate_month'
	| 'recorded_slip_evidence_invalid'
	| 'other_incomes_missing'
	| 'other_incomes_ambiguous'
	| 'income_tax_slab_missing'
	| 'income_tax_slab_invalid'
	| 'income_tax_slab_disabled'
	| 'income_tax_slab_not_yet_effective'
	| 'professional_tax_state_missing'
	| 'professional_tax_state_unsupported';

export type StatutoryInputBlocker = Readonly<{
	code: StatutoryInputBlockerCode;
	message: string;
	field?: string;
	figure?: StatutoryInputFigure;
	recordId?: number;
	recordIds?: readonly number[];
	slipId?: number;
	month?: string;
	months?: readonly string[];
}>;

export type StatutoryFigureReconciliation = Readonly<{
	status: 'explicit' | 'blocked' | 'not-required';
	amount: string | null;
	grossAmount: string | null;
	coveredMonths: readonly string[];
	sourceRecordIds: readonly number[];
	slipIds: readonly number[];
}>;

export type StatutoryPayrollEvidenceSummary = Readonly<{
	employeeId: number;
	companyKey: string;
	period: Readonly<{ startDate: string; endDate: string }>;
	fiscalYear: Readonly<{ start: string; end: string }>;
	windowMonths: readonly string[];
	company: Readonly<{
		kind: StatutoryCompanySettingsResolution['kind'];
		recordId: number | null;
		version: number | null;
		reviewedBy: number | null;
		reviewedAt: string | null;
	}>;
	employeeEligibility: Readonly<{
		kind: StatutoryEmployeeEligibilityResolution['kind'];
		recordId: number | null;
		version: number | null;
		reviewedBy: number | null;
		reviewedAt: string | null;
	}>;
	employment: Readonly<{
		state: StatutoryEmploymentEvidence['state'];
		joiningDate: string | null;
		hireDate: string | null;
		exitDate: string | null;
		employmentStart: string | null;
		employmentStartSource: 'joining_date' | 'hire_date' | null;
		gender: string | null;
	}>;
	recordedSlips: Readonly<{
		state: RecordedSlipTaxEvidence['state'];
		used: readonly RecordedSlipEvidence[];
		excluded: readonly (RecordedSlipEvidence &
			Readonly<{ reason: 'before-window' | 'not-prior' }>)[];
	}>;
	openings: Readonly<{
		state: StatutoryOpeningsEvidence['state'];
		recordIds: readonly number[];
	}>;
	reconciliation: Readonly<{
		taxableEarnings: StatutoryFigureReconciliation;
		taxDeducted: StatutoryFigureReconciliation;
		professionalTax: StatutoryFigureReconciliation;
		otherIncomes: Readonly<{
			status: 'explicit' | 'blocked' | 'not-required';
			amount: string | null;
			recordId: number | null;
		}>;
	}>;
	incomeTax: Readonly<{
		kind: 'none' | 'configured';
		taxSlabName: string | null;
		taxSlabEffectiveFrom: string | null;
		remainingSubPeriodsState: ExplicitTaxAmount['state'] | null;
	}>;
}>;

/** The pipeline-shaped pieces this slice resolves. Structure input stays with the caller. */
export type StatutoryPayrollInputs = Readonly<{
	company: CompanyStatutorySettings;
	employee: Omit<
		IndiaPayrollEmployeeConfig,
		'paymentDays' | 'totalWorkingDays'
	>;
	incomeTax: IndiaIncomeTaxStageInput;
}>;

export type StatutoryPayrollInputsResult =
	| Readonly<{
			kind: 'ready';
			inputs: StatutoryPayrollInputs;
			evidence: StatutoryPayrollEvidenceSummary;
	  }>
	| Readonly<{
			kind: 'blocked';
			reasons: readonly StatutoryInputBlocker[];
			evidence: StatutoryPayrollEvidenceSummary;
	  }>;

// ── Date and month helpers ──────────────────────────────────────────────

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_KEY_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

function isValidDay(value: unknown): value is string {
	if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	const probe = new Date(Date.UTC(year, month - 1, day));
	return (
		probe.getUTCFullYear() === year &&
		probe.getUTCMonth() === month - 1 &&
		probe.getUTCDate() === day
	);
}

function monthOf(date: string): string {
	return date.slice(0, 7);
}

function enumerateMonths(
	fromMonth: string,
	toMonthExclusive: string
): string[] {
	const months: string[] = [];
	let year = Number(fromMonth.slice(0, 4));
	let month = Number(fromMonth.slice(5, 7));
	for (;;) {
		const key = `${year}-${String(month).padStart(2, '0')}`;
		if (key >= toMonthExclusive) break;
		months.push(key);
		month += 1;
		if (month > 12) {
			month = 1;
			year += 1;
		}
		if (months.length > 24) break;
	}
	return months;
}

function coverageMonths(
	coversFromMonth: string,
	coversThroughMonth: string
): string[] {
	// Coverage dates are month starts (YYYY-MM-01), validated upstream.
	const from = coversFromMonth.slice(0, 7);
	const through = coversThroughMonth.slice(0, 7);
	const months = enumerateMonths(from, through);
	months.push(through);
	return months;
}

const AMOUNT_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function parseAmountText(value: string | null): string | null {
	if (value === null || typeof value !== 'string') return null;
	const text = value.trim();
	if (!AMOUNT_PATTERN.test(text)) return null;
	const amount = R(text);
	if (amount.lt(0) || !amount.isFinite()) return null;
	return amount.toFixed();
}

/** Run statuses that lock a month (pinned Payroll Run workflow). */
const AUTHORITATIVE_RUN_STATUSES: Readonly<Record<string, true>> = {
	finalized: true,
	paid: true,
};
/** Slip payment statuses that evidence a submitted, payable slip. */
const AUTHORITATIVE_PAYMENT_STATUSES: Readonly<Record<string, true>> = {
	paid: true,
	processed: true,
};

/**
 * Provenance identity is trustworthy for this calculation: present, and its
 * Employee, month, and company all match the slip and the caller evidence.
 */
function hasValidProvenanceIdentity(
	slip: RecordedSlipEvidence,
	employeeId: number,
	companyKey: string
): boolean {
	const provenance = slip.provenance;
	return (
		provenance != null &&
		provenance.employeeId === employeeId &&
		provenance.month === slip.month &&
		provenance.company === companyKey
	);
}

/**
 * A slip may supply frozen-provenance figures only when its Payroll Run is
 * finalized/paid, the slip was paid/processed, and the provenance identity
 * validates. Legacy slips and draft months fall back to reviewed openings.
 */
function hasAuthoritativeProvenance(
	slip: RecordedSlipEvidence,
	employeeId: number,
	companyKey: string
): boolean {
	return (
		slip.runStatus != null &&
		AUTHORITATIVE_RUN_STATUSES[slip.runStatus] === true &&
		slip.paymentStatus != null &&
		AUTHORITATIVE_PAYMENT_STATUSES[slip.paymentStatus] === true &&
		hasValidProvenanceIdentity(slip, employeeId, companyKey)
	);
}

/**
 * Stored-tax history counts only submitted money: paid/processed slips in
 * a finalized/paid run, plus grandfathered legacy slips with no Payroll
 * Run row at all (published under the run-visibility rule) when paid. A
 * present draft/processing/cancelled run, or an unpaid slip, never counts
 * as tax deducted. Fixture slips with no run status keep the legacy
 * no-run reading.
 */
function countsForTaxHistory(slip: RecordedSlipEvidence): boolean {
	return (
		slip.paymentStatus != null &&
		AUTHORITATIVE_PAYMENT_STATUSES[slip.paymentStatus] === true &&
		(slip.runStatus == null ||
			AUTHORITATIVE_RUN_STATUSES[slip.runStatus] === true)
	);
}

// ── Fragment collection ─────────────────────────────────────────────────

type MoneyFragment = Readonly<{
	recordId: number;
	amount: string;
	months: readonly string[];
}>;

type ProfessionalTaxFragment = Readonly<{
	recordId: number;
	grossAmount: string;
	professionalTaxAmount: string;
	months: readonly string[];
}>;

function notRequiredFigure(): StatutoryFigureReconciliation {
	return {
		status: 'not-required',
		amount: null,
		grossAmount: null,
		coveredMonths: [],
		sourceRecordIds: [],
		slipIds: [],
	};
}

function blockedFigure(): StatutoryFigureReconciliation {
	return { ...notRequiredFigure(), status: 'blocked' };
}

// ── Pure builder ────────────────────────────────────────────────────────

export function buildStatutoryPayrollInputs(
	input: StatutoryPayrollEvidenceInput
): StatutoryPayrollInputsResult {
	const reasons: StatutoryInputBlocker[] = [];
	const period = input?.period ?? { startDate: '', endDate: '' };
	const periodValid =
		isValidDay(period.startDate) &&
		isValidDay(period.endDate) &&
		period.startDate <= period.endDate;
	if (!periodValid) {
		reasons.push({
			code: 'period_invalid',
			field: 'period',
			message:
				'The payroll period must be valid calendar dates with the end on or after the start.',
		});
	}
	const fiscalYear = periodValid
		? fiscalYearPeriod(period.startDate)
		: { start: '', end: '' };
	const targetMonth = periodValid ? monthOf(period.startDate) : '';

	// Company resolution.
	let companySettings: CompanyStatutorySettings | null = null;
	const companyResolution = input?.company;
	switch (companyResolution?.kind) {
		case 'reviewed': {
			const parsed = statutoryCompanySettingsSchema.safeParse(
				companyResolution.record.settings
			);
			if (!parsed.success) {
				reasons.push({
					code: 'company_settings_invalid',
					recordId: companyResolution.record.id,
					message:
						'The reviewed company statutory settings do not match the recorded contract.',
				});
			} else {
				companySettings = parsed.data;
			}
			break;
		}
		case 'missing':
			reasons.push({
				code: 'company_settings_missing',
				message: companyResolution.message,
			});
			break;
		case 'unreviewed':
			reasons.push({
				code: 'company_settings_unreviewed',
				recordId: companyResolution.recordId,
				message: companyResolution.message,
			});
			break;
		case 'ambiguous':
			reasons.push({
				code: 'company_settings_ambiguous',
				recordIds: companyResolution.recordIds,
				message: companyResolution.message,
			});
			break;
		default:
			reasons.push({
				code: 'company_settings_unavailable',
				message: 'Company statutory settings could not be read.',
			});
	}

	// Employee eligibility resolution.
	let eligibilityTerms: ReturnType<
		typeof statutoryEmployeeEligibilitySchema.parse
	> | null = null;
	const employeeResolution = input?.employeeEligibility;
	switch (employeeResolution?.kind) {
		case 'reviewed': {
			const parsed = statutoryEmployeeEligibilitySchema.safeParse(
				employeeResolution.record.eligibility
			);
			if (!parsed.success) {
				reasons.push({
					code: 'employee_eligibility_invalid',
					recordId: employeeResolution.record.id,
					message:
						'The reviewed employee statutory eligibility does not match the recorded contract.',
				});
			} else {
				eligibilityTerms = parsed.data;
			}
			break;
		}
		case 'missing':
			reasons.push({
				code: 'employee_eligibility_missing',
				message: employeeResolution.message,
			});
			break;
		case 'unreviewed':
			reasons.push({
				code: 'employee_eligibility_unreviewed',
				recordId: employeeResolution.recordId,
				message: employeeResolution.message,
			});
			break;
		case 'ambiguous':
			reasons.push({
				code: 'employee_eligibility_ambiguous',
				recordIds: employeeResolution.recordIds,
				message: employeeResolution.message,
			});
			break;
		default:
			reasons.push({
				code: 'employee_eligibility_unavailable',
				message: 'Employee statutory eligibility could not be read.',
			});
	}

	// Employment evidence. Joining wins over hire (Accent roster rule);
	// a present-but-invalid joining date never falls back.
	let employmentStart: string | null = null;
	let employmentStartSource: 'joining_date' | 'hire_date' | null = null;
	let gender: string | null = null;
	let joiningDate: string | null = null;
	let exitDate: string | null = null;
	const employment = input?.employment;
	if (!employment || employment.state === 'unavailable') {
		reasons.push({
			code: 'employment_evidence_unavailable',
			message:
				'Employment dates and gender could not be read for this Employee.',
		});
	} else if (employment.state === 'not_found') {
		reasons.push({
			code: 'employee_not_found',
			message: 'The Employee record was not found for statutory payroll.',
		});
	} else {
		joiningDate = employment.joiningDate;
		exitDate = employment.exitDate;
		gender = employment.gender;
		let datesValid = true;
		for (const [field, value] of [
			['joiningDate', employment.joiningDate],
			['hireDate', employment.hireDate],
			['exitDate', employment.exitDate],
		] as const) {
			if (value !== null && !isValidDay(value)) {
				datesValid = false;
				reasons.push({
					code: 'employment_dates_invalid',
					field,
					message: `Employment date ${field} "${String(value)}" is not a valid calendar date.`,
				});
			}
		}
		if (employment.joiningDate !== null) {
			employmentStart = employment.joiningDate;
			employmentStartSource = 'joining_date';
		} else if (employment.hireDate !== null) {
			employmentStart = employment.hireDate;
			employmentStartSource = 'hire_date';
		}
		if (
			datesValid &&
			employmentStart !== null &&
			exitDate !== null &&
			employmentStart > exitDate
		) {
			reasons.push({
				code: 'employment_dates_invalid',
				message: 'Employment start date is after the exit date.',
			});
			datesValid = false;
		}
		if (
			datesValid &&
			periodValid &&
			((employmentStart !== null && employmentStart > period.endDate) ||
				(exitDate !== null && exitDate < period.startDate))
		) {
			reasons.push({
				code: 'employment_outside_period',
				message: `Employment (${employmentStart ?? '?'} to ${exitDate ?? '?'}) does not overlap ${period.startDate} to ${period.endDate}.`,
			});
		}
	}

	// Reconciliation window: [fiscal-year start, employment start) .. target month.
	const fiscalYearStartMonth = periodValid ? monthOf(fiscalYear.start) : '';
	let windowStartMonth = fiscalYearStartMonth;
	if (employmentStart !== null && isValidDay(employmentStart)) {
		const startMonth = monthOf(employmentStart);
		if (startMonth > windowStartMonth) windowStartMonth = startMonth;
	}
	const windowMonths =
		periodValid && windowStartMonth !== ''
			? enumerateMonths(windowStartMonth, targetMonth)
			: [];
	const windowSet = new Set(windowMonths);

	// Opening records: validate shape, fiscal year, and employee identity.
	const openingsEvidence = input?.openings;
	const openingsUnavailable =
		!openingsEvidence || openingsEvidence.state === 'unavailable';
	const openingRecords: readonly StatutoryOpeningRecord[] =
		openingsEvidence?.state === 'read' ? openingsEvidence.records : [];
	// Pushed lazily by the first figure that needs openings, so an income-tax
	// `none` with monthly Professional Tax can still be ready.
	let openingsUnavailableReported = false;
	const reportOpeningsUnavailable = (): void => {
		if (openingsUnavailableReported) return;
		openingsUnavailableReported = true;
		reasons.push({
			code: 'openings_unavailable',
			message: 'Reviewed opening figures could not be read.',
		});
	};
	const validOpenings: Array<{
		record: StatutoryOpeningRecord;
		terms: ReturnType<typeof statutoryOpeningsSchema.parse>;
	}> = [];
	for (const record of openingRecords) {
		const parsed = statutoryOpeningsSchema.safeParse(record.openings);
		if (!parsed.success) {
			reasons.push({
				code: 'opening_record_invalid',
				recordId: record.id,
				message: `Opening record #${record.id} does not match the recorded contract.`,
			});
			continue;
		}
		if (record.employeeId !== input.employeeId) {
			reasons.push({
				code: 'opening_record_employee_mismatch',
				recordId: record.id,
				message: `Opening record #${record.id} belongs to a different Employee.`,
			});
			continue;
		}
		if (periodValid && record.fiscalYearStart !== fiscalYear.start) {
			reasons.push({
				code: 'opening_record_fiscal_year_mismatch',
				recordId: record.id,
				message: `Opening record #${record.id} asserts figures for fiscal year starting ${record.fiscalYearStart}, not ${fiscalYear.start}.`,
			});
			continue;
		}
		validOpenings.push({ record, terms: parsed.data });
	}

	// Recorded slips: shape validation, then window classification.
	const slipsEvidence = input?.recordedSlips;
	const usedSlips: RecordedSlipEvidence[] = [];
	const excludedSlips: Array<
		RecordedSlipEvidence & { reason: 'before-window' | 'not-prior' }
	> = [];
	const slipTaxByMonth = new Map<
		string,
		{ slip: RecordedSlipEvidence; amount: string }
	>();
	if (!slipsEvidence || slipsEvidence.state === 'unavailable') {
		// Blocked below only when a figure needs slips.
	} else {
		const seenMonths = new Map<string, number>();
		for (const slip of slipsEvidence.slips) {
			if (!MONTH_KEY_PATTERN.test(slip.month)) {
				reasons.push({
					code: 'recorded_slip_evidence_invalid',
					slipId: slip.slipId,
					message: `Recorded Payroll Slip #${slip.slipId} has an invalid month "${String(slip.month)}".`,
				});
				continue;
			}
			const first = seenMonths.get(slip.month);
			if (first !== undefined) {
				reasons.push({
					code: 'recorded_slip_duplicate_month',
					slipId: slip.slipId,
					month: slip.month,
					message: `Two recorded Payroll Slips (#${first} and #${slip.slipId}) cover month ${slip.month}.`,
				});
				continue;
			}
			seenMonths.set(slip.month, slip.slipId);
			if (slip.month >= targetMonth && periodValid) {
				excludedSlips.push({ ...slip, reason: 'not-prior' });
				continue;
			}
			if (!windowSet.has(slip.month)) {
				excludedSlips.push({ ...slip, reason: 'before-window' });
				continue;
			}
			usedSlips.push(slip);
			if (!countsForTaxHistory(slip)) continue;
			const amount = parseAmountText(slip.taxDeducted);
			if (amount !== null) {
				slipTaxByMonth.set(slip.month, { slip, amount });
			}
		}
	}

	// Frozen provenance identity is validated here, once, for every used
	// slip: a mismatch blocks the provenance figures (taxable earnings and
	// periodic PT) instead of trusting amounts frozen for another Employee,
	// month, or company. A pre-field row (frozen company absent) supplies
	// no figures and falls back to reviewed openings without a mismatch.
	// The stored-slip tax path below is unaffected.
	for (const slip of usedSlips) {
		const provenance = slip.provenance;
		if (
			provenance != null &&
			(provenance.employeeId !== input.employeeId ||
				provenance.month !== slip.month ||
				(provenance.company !== null &&
					provenance.company !== input.companyKey))
		) {
			reasons.push({
				code: 'recorded_slip_provenance_mismatch',
				slipId: slip.slipId,
				month: slip.month,
				message: `Recorded Payroll Slip #${slip.slipId} frozen provenance names Employee #${provenance.employeeId} for ${provenance.month} at company ${provenance.company ?? '(none)'}, not Employee #${input.employeeId} for ${slip.month} at ${input.companyKey}. Its frozen amounts are not used.`,
			});
		}
	}

	const incomeTaxConfigured = input?.incomeTax?.kind === 'configured';

	// Fragment helpers (closure over reasons/window).
	const moneyFragments = (
		figure: StatutoryInputFigure,
		window: readonly string[]
	): readonly MoneyFragment[] => {
		const windowLookup = new Set(window);
		const fragments: MoneyFragment[] = [];
		for (const { record, terms } of validOpenings) {
			const coverage =
				figure === 'taxableEarnings'
					? terms.taxableEarningsOpening
					: figure === 'taxDeducted'
						? terms.taxDeductedOpening
						: null;
			if (!coverage) continue;
			const months = coverageMonths(
				coverage.coversFromMonth,
				coverage.coversThroughMonth
			);
			const outside = months.filter((month) => !windowLookup.has(month));
			if (outside.length > 0) {
				reasons.push({
					code: 'opening_coverage_outside_window',
					figure,
					recordId: record.id,
					months: outside,
					message: `Opening record #${record.id} ${figure} coverage includes month(s) ${outside.join(', ')} outside the period being reconciled; its amount cannot be clipped or reused.`,
				});
				continue;
			}
			fragments.push({ recordId: record.id, amount: coverage.amount, months });
		}
		return fragments;
	};

	const assertNoFragmentOverlap = (
		figure: StatutoryInputFigure,
		fragments: readonly { recordId: number; months: readonly string[] }[]
	): void => {
		const byMonth = new Map<string, number>();
		for (const fragment of fragments) {
			for (const month of fragment.months) {
				const existing = byMonth.get(month);
				if (existing !== undefined && existing !== fragment.recordId) {
					reasons.push({
						code: 'opening_overlap',
						figure,
						recordIds: [existing, fragment.recordId],
						month,
						message: `Opening records #${existing} and #${fragment.recordId} both cover ${figure} for ${month}.`,
					});
				} else {
					byMonth.set(month, fragment.recordId);
				}
			}
		}
	};

	const gapBlocker = (
		figure: StatutoryInputFigure,
		missing: readonly string[],
		sourceNames: string
	): void => {
		if (missing.length === 0) return;
		reasons.push({
			code: 'opening_gap',
			figure,
			months: missing,
			message: `No evidence covers ${figure} for ${missing.join(', ')} (from ${sourceNames}). Record the missing months from Payroll Slips or reviewed opening figures; they are never assumed to be zero.`,
		});
	};

	// Taxable earnings (reviewed openings plus authoritative slip provenance).
	let taxableFigure: StatutoryFigureReconciliation = notRequiredFigure();
	if (incomeTaxConfigured) {
		const fragments = moneyFragments('taxableEarnings', windowMonths);
		assertNoFragmentOverlap('taxableEarnings', fragments);
		const slipTaxableByMonth = new Map<
			string,
			{ slip: RecordedSlipEvidence; amount: string }
		>();
		for (const slip of usedSlips) {
			if (
				!hasAuthoritativeProvenance(slip, input.employeeId, input.companyKey)
			) {
				continue;
			}
			const amount = parseAmountText(
				slip.provenance?.currentTaxableEarnings ?? null
			);
			if (amount !== null) {
				slipTaxableByMonth.set(slip.month, { slip, amount });
			}
		}
		for (const fragment of fragments) {
			for (const month of fragment.months) {
				const hit = slipTaxableByMonth.get(month);
				if (hit) {
					reasons.push({
						code: 'opening_overlaps_recorded_slip',
						figure: 'taxableEarnings',
						recordId: fragment.recordId,
						slipId: hit.slip.slipId,
						month,
						message: `Opening record #${fragment.recordId} covers taxableEarnings for ${month}, which also has authoritative provenance on Payroll Slip #${hit.slip.slipId}. Counting both would double-count that month.`,
					});
				}
			}
		}
		const covered = new Set<string>([
			...fragments.flatMap((f) => f.months),
			...slipTaxableByMonth.keys(),
		]);
		const missing = windowMonths.filter((month) => !covered.has(month));
		gapBlocker(
			'taxableEarnings',
			missing,
			'authoritative recorded Payroll Slip provenance or reviewed opening figures'
		);
		if (missing.length > 0 && openingsUnavailable) {
			reportOpeningsUnavailable();
		}
		const figureBlocked =
			missing.length > 0 ||
			reasons.some(
				(reason) =>
					(reason.figure === 'taxableEarnings' &&
						reason.code !== 'opening_gap') ||
					reason.code === 'recorded_slip_provenance_mismatch'
			);
		if (!figureBlocked && periodValid) {
			let total = R(0);
			const slipIds: number[] = [];
			for (const fragment of fragments) {
				total = add(total, fragment.amount);
			}
			for (const { slip, amount } of slipTaxableByMonth.values()) {
				total = add(total, amount);
				slipIds.push(slip.slipId);
			}
			taxableFigure = {
				status: 'explicit',
				amount: total.toFixed(),
				grossAmount: null,
				coveredMonths: [...covered].sort(),
				sourceRecordIds: fragments.map((f) => f.recordId),
				slipIds,
			};
		} else {
			taxableFigure = {
				...blockedFigure(),
				coveredMonths: [...covered].sort(),
			};
		}
	}

	// Tax deducted (slips supply stored tds; openings fill only unobserved months).
	let taxFigure: StatutoryFigureReconciliation = notRequiredFigure();
	if (incomeTaxConfigured && openingsUnavailable) {
		reportOpeningsUnavailable();
		taxFigure = blockedFigure();
	} else if (incomeTaxConfigured) {
		if (!slipsEvidence || slipsEvidence.state === 'unavailable') {
			reasons.push({
				code: 'recorded_slips_unavailable',
				figure: 'taxDeducted',
				message:
					'Recorded Payroll Slips could not be read, so tax already deducted cannot be reconciled.',
			});
			taxFigure = blockedFigure();
		} else {
			const fragments = moneyFragments('taxDeducted', windowMonths);
			assertNoFragmentOverlap('taxDeducted', fragments);
			for (const fragment of fragments) {
				for (const month of fragment.months) {
					const slip = slipTaxByMonth.get(month)?.slip;
					if (slip) {
						reasons.push({
							code: 'tax_opening_overlaps_recorded_slip',
							figure: 'taxDeducted',
							recordId: fragment.recordId,
							slipId: slip.slipId,
							month,
							message: `Opening record #${fragment.recordId} covers tax deducted for ${month}, which also has recorded Payroll Slip #${slip.slipId}. Counting both would double-count that month.`,
						});
					}
				}
			}
			for (const slip of usedSlips) {
				if (!countsForTaxHistory(slip)) continue;
				if (!slipTaxByMonth.has(slip.month)) {
					reasons.push({
						code: 'recorded_slip_tax_unavailable',
						figure: 'taxDeducted',
						slipId: slip.slipId,
						month: slip.month,
						message: `Recorded Payroll Slip #${slip.slipId} for ${slip.month} records no usable tax deducted amount.`,
					});
				}
			}
			const covered = new Set<string>([
				...slipTaxByMonth.keys(),
				...fragments.flatMap((f) => f.months),
			]);
			const missing = windowMonths.filter((month) => !covered.has(month));
			gapBlocker(
				'taxDeducted',
				missing,
				'recorded Payroll Slips or reviewed opening figures'
			);
			const figureBlocked = reasons.some(
				(reason) =>
					reason.figure === 'taxDeducted' ||
					[
						'recorded_slip_tax_unavailable',
						'recorded_slip_duplicate_month',
						'recorded_slip_evidence_invalid',
					].includes(reason.code)
			);
			if (!figureBlocked && periodValid) {
				let total = R(0);
				const slipIds: number[] = [];
				for (const { slip, amount } of slipTaxByMonth.values()) {
					total = add(total, amount);
					slipIds.push(slip.slipId);
				}
				for (const fragment of fragments) total = add(total, fragment.amount);
				taxFigure = {
					status: 'explicit',
					amount: total.toFixed(),
					grossAmount: null,
					coveredMonths: [...covered].sort(),
					sourceRecordIds: fragments.map((f) => f.recordId),
					slipIds,
				};
			} else {
				taxFigure = { ...blockedFigure(), coveredMonths: [...covered].sort() };
			}
		}
	}

	// Other-source income (reviewed annual assertion, required when configured).
	let otherIncomesFigure: StatutoryPayrollEvidenceSummary['reconciliation']['otherIncomes'] =
		{
			status: 'not-required',
			amount: null,
			recordId: null,
		};
	if (incomeTaxConfigured && openingsUnavailable) {
		reportOpeningsUnavailable();
		otherIncomesFigure = { status: 'blocked', amount: null, recordId: null };
	} else if (incomeTaxConfigured) {
		const asserting = validOpenings.filter(
			({ terms }) => terms.otherIncomes !== null
		);
		if (asserting.length === 0) {
			reasons.push({
				code: 'other_incomes_missing',
				message:
					'No reviewed opening record asserts other-source income for this fiscal year. Record an explicit amount, including an explicit zero, before calculating income tax.',
			});
			otherIncomesFigure = { status: 'blocked', amount: null, recordId: null };
		} else if (asserting.length > 1) {
			reasons.push({
				code: 'other_incomes_ambiguous',
				recordIds: asserting.map(({ record }) => record.id),
				message: `Multiple opening records assert other-source income for this fiscal year (#${asserting
					.map(({ record }) => record.id)
					.join(', #')}).`,
			});
			otherIncomesFigure = { status: 'blocked', amount: null, recordId: null };
		} else {
			otherIncomesFigure = {
				status: 'explicit',
				amount: asserting[0]!.terms.otherIncomes,
				recordId: asserting[0]!.record.id,
			};
		}
	}

	// Income-tax slab checks (band validation stays with the pipeline).
	let taxSlabName: string | null = null;
	let taxSlabEffectiveFrom: string | null = null;
	if (incomeTaxConfigured) {
		const configured = input.incomeTax as Extract<
			StatutoryIncomeTaxEvidenceInput,
			{ kind: 'configured' }
		>;
		const slab = configured.taxSlab;
		if (!slab || typeof slab !== 'object') {
			reasons.push({
				code: 'income_tax_slab_missing',
				field: 'incomeTax.taxSlab',
				message:
					'An explicit dated income tax slab is required before calculating income tax.',
			});
		} else if (
			typeof slab.name !== 'string' ||
			slab.name.trim() === '' ||
			!isValidDay(slab.effectiveFrom)
		) {
			reasons.push({
				code: 'income_tax_slab_invalid',
				field: 'incomeTax.taxSlab',
				message:
					'The income tax slab must name itself and carry a valid effective-from date.',
			});
		} else if (slab.disabled === true) {
			reasons.push({
				code: 'income_tax_slab_disabled',
				field: 'incomeTax.taxSlab',
				message: `Income tax slab ${slab.name} is disabled.`,
			});
			taxSlabName = slab.name;
			taxSlabEffectiveFrom = slab.effectiveFrom;
		} else if (periodValid && slab.effectiveFrom > period.startDate) {
			reasons.push({
				code: 'income_tax_slab_not_yet_effective',
				field: 'incomeTax.taxSlab',
				message: `Income tax slab ${slab.name} is effective from ${slab.effectiveFrom}, after payroll period start ${period.startDate}.`,
			});
			taxSlabName = slab.name;
			taxSlabEffectiveFrom = slab.effectiveFrom;
		} else {
			taxSlabName = slab.name;
			taxSlabEffectiveFrom = slab.effectiveFrom;
		}
	}

	// Periodic Professional Tax prior (needed only for periodic states).
	let professionalTaxFigure: StatutoryFigureReconciliation =
		notRequiredFigure();
	let priorProfessionalTax:
		| Readonly<{ gross: string; professionalTax: string }>
		| undefined;
	if (companySettings && eligibilityTerms) {
		const ptGate =
			companySettings.professionalTaxEnabled &&
			(!companySettings.multiCompanyEnabled ||
				companySettings.companyConfigured === true);
		if (ptGate) {
			const state = eligibilityTerms.employmentState;
			if (state === null || state.trim() === '') {
				reasons.push({
					code: 'professional_tax_state_missing',
					message:
						'Professional Tax is enabled but the reviewed eligibility records no employment state.',
				});
				professionalTaxFigure = blockedFigure();
			} else if (periodValid) {
				try {
					const config = getProfessionalTaxStateConfig(state, period.startDate);
					if (config.frequency !== 'monthly') {
						const ptPeriod =
							config.frequency === 'yearly'
								? fiscalYearPeriod(period.startDate)
								: halfYearPeriod(period.startDate);
						const ptWindowStartMonth =
							employmentStart !== null &&
							isValidDay(employmentStart) &&
							monthOf(employmentStart) > monthOf(ptPeriod.start)
								? monthOf(employmentStart)
								: monthOf(ptPeriod.start);
						const ptWindow = enumerateMonths(ptWindowStartMonth, targetMonth);
						const ptWindowSet = new Set(ptWindow);
						const fragments: ProfessionalTaxFragment[] = [];
						for (const { record, terms } of validOpenings) {
							const coverage = terms.professionalTaxOpening;
							if (!coverage) continue;
							const months = coverageMonths(
								coverage.coversFromMonth,
								coverage.coversThroughMonth
							);
							const outside = months.filter((month) => !ptWindowSet.has(month));
							if (outside.length > 0) {
								reasons.push({
									code: 'opening_coverage_outside_window',
									figure: 'professionalTax',
									recordId: record.id,
									months: outside,
									message: `Opening record #${record.id} professionalTax coverage includes month(s) ${outside.join(', ')} outside the current Professional Tax period.`,
								});
								continue;
							}
							fragments.push({
								recordId: record.id,
								grossAmount: coverage.grossAmount,
								professionalTaxAmount: coverage.professionalTaxAmount,
								months,
							});
						}
						assertNoFragmentOverlap('professionalTax', fragments);
						// Authoritative provenance slips inside the PT window supply
						// the exact frozen gross plus Professional Tax line. The
						// pinned pipeline emits no PT line at zero, so an absent
						// line evidences zero only when the slip's stored PT
						// column agrees; otherwise the month covers nothing.
						const slipPtByMonth = new Map<
							string,
							{ slip: RecordedSlipEvidence; gross: string; tax: string }
						>();
						for (const slip of usedSlips) {
							if (!ptWindowSet.has(slip.month)) continue;
							if (
								!hasAuthoritativeProvenance(
									slip,
									input.employeeId,
									input.companyKey
								)
							) {
								continue;
							}
							const gross = parseAmountText(slip.provenance?.grossPay ?? null);
							const lineTax = parseAmountText(
								slip.provenance?.professionalTax ?? null
							);
							const tax =
								lineTax ??
								(parseAmountText(slip.storedProfessionalTax ?? null) === '0'
									? '0'
									: null);
							if (gross === null || tax === null) continue;
							slipPtByMonth.set(slip.month, { slip, gross, tax });
						}
						for (const fragment of fragments) {
							for (const month of fragment.months) {
								const hit = slipPtByMonth.get(month);
								if (hit) {
									reasons.push({
										code: 'opening_overlaps_recorded_slip',
										figure: 'professionalTax',
										recordId: fragment.recordId,
										slipId: hit.slip.slipId,
										month,
										message: `Opening record #${fragment.recordId} covers professionalTax for ${month}, which also has authoritative provenance on Payroll Slip #${hit.slip.slipId}. Counting both would double-count that month.`,
									});
								}
							}
						}
						const covered = new Set<string>([
							...fragments.flatMap((f) => f.months),
							...slipPtByMonth.keys(),
						]);
						const missing = ptWindow.filter((month) => !covered.has(month));
						gapBlocker(
							'professionalTax',
							missing,
							'authoritative recorded Payroll Slip provenance or reviewed opening figures; legacy recorded slip Professional Tax was priced by the Maharashtra schedule and cannot evidence this state'
						);
						if (missing.length > 0 && openingsUnavailable) {
							reportOpeningsUnavailable();
						}
						const figureBlocked = reasons.some(
							(reason) =>
								reason.figure === 'professionalTax' ||
								reason.code === 'recorded_slip_provenance_mismatch'
						);
						if (!figureBlocked) {
							let gross = R(0);
							let tax = R(0);
							const slipIds: number[] = [];
							for (const fragment of fragments) {
								gross = add(gross, fragment.grossAmount);
								tax = add(tax, fragment.professionalTaxAmount);
							}
							for (const {
								slip,
								gross: slipGross,
								tax: slipTax,
							} of slipPtByMonth.values()) {
								gross = add(gross, slipGross);
								tax = add(tax, slipTax);
								slipIds.push(slip.slipId);
							}
							priorProfessionalTax = {
								gross: gross.toFixed(),
								professionalTax: tax.toFixed(),
							};
							professionalTaxFigure = {
								status: 'explicit',
								amount: tax.toFixed(),
								grossAmount: gross.toFixed(),
								coveredMonths: [...covered].sort(),
								sourceRecordIds: fragments.map((f) => f.recordId),
								slipIds,
							};
						} else {
							professionalTaxFigure = {
								...blockedFigure(),
								coveredMonths: [...covered].sort(),
							};
						}
					}
				} catch (error) {
					reasons.push({
						code: 'professional_tax_state_unsupported',
						message:
							error instanceof Error
								? error.message
								: `Unsupported employment state "${state}" for Professional Tax.`,
					});
					professionalTaxFigure = blockedFigure();
				}
			}
		}
	}

	const evidence: StatutoryPayrollEvidenceSummary = {
		employeeId: input?.employeeId ?? 0,
		companyKey: input?.companyKey ?? '',
		period: { startDate: period.startDate, endDate: period.endDate },
		fiscalYear,
		windowMonths,
		company: {
			kind: companyResolution?.kind ?? 'unavailable',
			recordId:
				companyResolution?.kind === 'reviewed'
					? companyResolution.record.id
					: companyResolution?.kind === 'unreviewed'
						? companyResolution.recordId
						: null,
			version:
				companyResolution?.kind === 'reviewed'
					? companyResolution.record.version
					: null,
			reviewedBy:
				companyResolution?.kind === 'reviewed'
					? companyResolution.record.reviewedBy
					: null,
			reviewedAt:
				companyResolution?.kind === 'reviewed'
					? companyResolution.record.reviewedAt
					: null,
		},
		employeeEligibility: {
			kind: employeeResolution?.kind ?? 'unavailable',
			recordId:
				employeeResolution?.kind === 'reviewed'
					? employeeResolution.record.id
					: employeeResolution?.kind === 'unreviewed'
						? employeeResolution.recordId
						: null,
			version:
				employeeResolution?.kind === 'reviewed'
					? employeeResolution.record.version
					: null,
			reviewedBy:
				employeeResolution?.kind === 'reviewed'
					? employeeResolution.record.reviewedBy
					: null,
			reviewedAt:
				employeeResolution?.kind === 'reviewed'
					? employeeResolution.record.reviewedAt
					: null,
		},
		employment: {
			state: employment?.state ?? 'unavailable',
			joiningDate,
			hireDate: employment?.state === 'read' ? employment.hireDate : null,
			exitDate,
			employmentStart:
				employmentStart !== null && isValidDay(employmentStart)
					? employmentStart
					: null,
			employmentStartSource,
			gender,
		},
		recordedSlips: {
			state: slipsEvidence?.state ?? 'unavailable',
			used: usedSlips,
			excluded: excludedSlips,
		},
		openings: {
			state: openingsEvidence?.state ?? 'unavailable',
			recordIds: validOpenings.map(({ record }) => record.id),
		},
		reconciliation: {
			taxableEarnings: taxableFigure,
			taxDeducted: taxFigure,
			professionalTax: professionalTaxFigure,
			otherIncomes: otherIncomesFigure,
		},
		incomeTax: {
			kind: incomeTaxConfigured ? 'configured' : 'none',
			taxSlabName,
			taxSlabEffectiveFrom,
			remainingSubPeriodsState: incomeTaxConfigured
				? ((
						input.incomeTax as Extract<
							StatutoryIncomeTaxEvidenceInput,
							{ kind: 'configured' }
						>
					).remainingSubPeriods?.state ?? null)
				: null,
		},
	};

	if (reasons.length > 0 || !companySettings || !eligibilityTerms) {
		return { kind: 'blocked', reasons, evidence };
	}

	const employee: Omit<
		IndiaPayrollEmployeeConfig,
		'paymentDays' | 'totalWorkingDays'
	> = {
		epfApplicable: eligibilityTerms.epfApplicable,
		contributeOnActualPfWage: eligibilityTerms.contributeOnActualPfWage,
		isPersonWithDisability: eligibilityTerms.isPersonWithDisability,
		lwfExempted: eligibilityTerms.lwfExempted,
		...(eligibilityTerms.employmentState !== null
			? { employmentState: eligibilityTerms.employmentState }
			: {}),
		...(gender !== null ? { gender } : {}),
		joiningDate: evidence.employment.employmentStart,
		relievingDate: exitDate !== null && isValidDay(exitDate) ? exitDate : null,
		...(eligibilityTerms.vpf !== null ? { vpf: eligibilityTerms.vpf } : {}),
		...(priorProfessionalTax
			? { priorPeriodProfessionalTax: priorProfessionalTax }
			: {}),
	};

	let incomeTaxStage: IndiaIncomeTaxStageInput;
	if (incomeTaxConfigured) {
		const configured = input.incomeTax as Extract<
			StatutoryIncomeTaxEvidenceInput,
			{ kind: 'configured' }
		>;
		incomeTaxStage = {
			kind: 'configured',
			taxSlab: configured.taxSlab,
			openingTaxableEarnings: {
				state: 'explicit',
				amount: taxableFigure.amount ?? '0',
			},
			openingTaxDeducted: {
				state: 'explicit',
				amount: taxFigure.amount ?? '0',
			},
			remainingSubPeriods: configured.remainingSubPeriods,
			otherIncomes: {
				state: 'explicit',
				amount: otherIncomesFigure.amount ?? '0',
			},
			taxableEarningCodes: [...configured.taxableEarningCodes],
			tdsComponentCode: configured.tdsComponentCode,
			tdsPrecision: configured.tdsPrecision,
			...(configured.dependsOnPaymentDays !== undefined
				? { dependsOnPaymentDays: configured.dependsOnPaymentDays }
				: {}),
		};
	} else {
		incomeTaxStage = { kind: 'none' };
	}

	return {
		kind: 'ready',
		inputs: { company: companySettings, employee, incomeTax: incomeTaxStage },
		evidence,
	};
}

// ── Accent evidence reader ──────────────────────────────────────────────

const employmentRowsSchema = z.array(
	z.object({
		joining_date: z.union([z.string(), z.date()]).nullable(),
		hire_date: z.union([z.string(), z.date()]).nullable(),
		exit_date: z.union([z.string(), z.date()]).nullable(),
		gender: z.string().nullable(),
	})
);

const slipRowsSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		month: z.union([z.string(), z.date()]),
		tds: z.union([z.string(), z.number()]).nullable(),
		pt: z.union([z.string(), z.number()]).nullable().optional(),
		payment_status: z.string().nullable(),
		run_status: z.string().nullable().optional(),
		provenance_employee_id: z.number().int().positive().nullable().optional(),
		provenance_month: z.union([z.string(), z.date()]).nullable().optional(),
		provenance_payload: z.unknown().optional(),
	})
);

function storedDayText(value: string | Date | null): string | null {
	if (value === null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = value.trim();
	return text === '' ? null : text.slice(0, 10);
}

/** The frozen figures this reader may reuse from a provenance payload. */
const slipPayloadFiguresSchema = z.object({
	companyKey: z.string().optional(),
	totals: z.object({ grossPay: z.string() }),
	components: z.object({
		deductions: z.array(z.object({ code: z.string(), amount: z.string() })),
	}),
	statutoryProvenance: z
		.object({
			grossPay: z.string().nullable().optional(),
			incomeTax: z
				.object({
					status: z.string(),
					currentTaxableEarnings: z.string().optional(),
				})
				.optional(),
		})
		.optional(),
});

/**
 * Reads only the exact frozen figures: current taxable earnings (solely
 * from a calculated income-tax provenance), slip gross pay (the periodic
 * PT base), and the single Professional Tax deduction line. Anything
 * unreadable or absent reads as null here and covers no month downstream;
 * gross is never used as taxable earnings.
 */
function extractProvenanceFigures(payload: unknown): Readonly<{
	companyKey: string | null;
	currentTaxableEarnings: string | null;
	grossPay: string | null;
	professionalTax: string | null;
}> {
	const empty = {
		companyKey: null,
		currentTaxableEarnings: null,
		grossPay: null,
		professionalTax: null,
	};
	let raw: unknown = payload;
	if (typeof raw === 'string') {
		try {
			raw = JSON.parse(raw);
		} catch {
			return empty;
		}
	}
	const parsed = slipPayloadFiguresSchema.safeParse(raw);
	if (!parsed.success) return empty;
	const statutory = parsed.data.statutoryProvenance;
	const ptLines = parsed.data.components.deductions.filter(
		(line) => line.code === 'Professional_Tax'
	);
	return {
		companyKey: parsed.data.companyKey ?? null,
		currentTaxableEarnings:
			statutory?.incomeTax?.status === 'calculated'
				? (statutory.incomeTax.currentTaxableEarnings ?? null)
				: null,
		grossPay: statutory?.grossPay ?? parsed.data.totals.grossPay,
		professionalTax: ptLines.length === 1 ? ptLines[0]!.amount : null,
	};
}

async function readStatutoryEmployment(
	connection: PoolConnection,
	employeeId: number
): Promise<StatutoryEmploymentEvidence> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT joining_date, hire_date, exit_date, gender
			FROM employees
			WHERE id = ${employeeId} AND isDelete = 0
			LIMIT 1
		`);
		const [row] = employmentRowsSchema.parse(rows);
		if (!row) return { state: 'not_found' };
		const genderText = row.gender?.trim();
		return {
			state: 'read',
			joiningDate: storedDayText(row.joining_date),
			hireDate: storedDayText(row.hire_date),
			exitDate: storedDayText(row.exit_date),
			// Only the bench values the pipeline understands pass through;
			// any other stored text is preserved as-is for the builder's
			// evidence and rejected downstream where a rule needs it.
			gender: genderText ? genderText : null,
		};
	} catch (error) {
		console.error(
			'Statutory payroll employment read failed',
			{ employeeId },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return { state: 'unavailable' };
	}
}

async function readRecordedSlipTax(
	connection: PoolConnection,
	employeeId: number,
	fiscalYearStart: string,
	periodStart: string
): Promise<RecordedSlipTaxEvidence> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT ps.id, ps.month, ps.tds, ps.pt, ps.payment_status,
			       pr.status AS run_status,
			       pp.employee_id AS provenance_employee_id,
			       pp.month AS provenance_month,
			       pp.payload AS provenance_payload
			FROM payroll_slips ps
			LEFT JOIN payroll_runs pr
			  ON pr.month = MONTH(ps.month) AND pr.year = YEAR(ps.month)
			  AND pr.run_number = 1
			LEFT JOIN payroll_slip_provenance pp
			  ON pp.slip_id = ps.id AND pp.employee_id = ps.employee_id
			WHERE ps.employee_id = ${employeeId}
			  AND ps.month >= ${fiscalYearStart}
			  AND ps.month < ${periodStart}
			ORDER BY ps.month ASC, ps.id ASC
		`);
		const slips = slipRowsSchema.parse(rows);
		const evidence: RecordedSlipEvidence[] = [];
		for (const slip of slips) {
			const day = storedDayText(slip.month);
			const provenanceEmployeeId = slip.provenance_employee_id ?? null;
			const provenanceDay = storedDayText(slip.provenance_month ?? null);
			const figures = extractProvenanceFigures(slip.provenance_payload);
			evidence.push({
				slipId: slip.id,
				// An unreadable stored month stays visibly invalid for the
				// builder instead of being dropped here.
				month: day === null ? '' : day.slice(0, 7),
				taxDeducted: slip.tds === null ? null : String(slip.tds).trim(),
				storedProfessionalTax: slip.pt == null ? null : String(slip.pt).trim(),
				paymentStatus: slip.payment_status,
				runStatus: slip.run_status ?? null,
				// Company identity comes only from the frozen payload
				// `companyKey` (absent on pre-field rows); the Employee's
				// current company is never used as proof.
				provenance:
					provenanceEmployeeId === null
						? null
						: {
								employeeId: provenanceEmployeeId,
								month: provenanceDay === null ? '' : provenanceDay.slice(0, 7),
								company: figures.companyKey,
								currentTaxableEarnings: figures.currentTaxableEarnings,
								grossPay: figures.grossPay,
								professionalTax: figures.professionalTax,
							},
			});
		}
		return { state: 'read', slips: evidence };
	} catch (error) {
		console.error(
			'Statutory payroll recorded slip read failed',
			{ employeeId, fiscalYearStart, periodStart },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return { state: 'unavailable' };
	}
}

/**
 * Reads every Accent evidence source for one Employee, company key, and
 * payroll month on the caller's connection and reconciles it through
 * `buildStatutoryPayrollInputs`. The dated anchor is the later of the
 * period start and a valid in-period employment start, matching the
 * Payroll Agreement and Frappe assignment selection. Each source fails
 * independently into an `unavailable` evidence state.
 */
export async function readStatutoryPayrollInputs(
	connection: PoolConnection,
	input: Readonly<{
		employeeId: number;
		companyKey: string;
		month: string;
		incomeTax: StatutoryIncomeTaxEvidenceInput;
	}>
): Promise<StatutoryPayrollInputsResult> {
	const { start: periodStart, end: periodEnd } = salaryPeriodBounds(
		input.month
	);
	const employment = await readStatutoryEmployment(
		connection,
		input.employeeId
	);

	let anchor = periodStart;
	if (employment.state === 'read') {
		const candidate = employment.joiningDate ?? employment.hireDate;
		if (
			candidate !== null &&
			isValidDay(candidate) &&
			candidate > periodStart
		) {
			anchor = candidate;
		}
	}

	let company: StatutoryCompanySettingsResolution;
	try {
		company = selectStatutoryCompanySettings(
			await readStatutoryCompanySettingsRecords(connection, input.companyKey),
			anchor
		);
	} catch {
		company = {
			kind: 'unavailable',
			message: 'Company statutory settings could not be read.',
		};
	}

	let employeeEligibility: StatutoryEmployeeEligibilityResolution;
	try {
		employeeEligibility = selectStatutoryEmployeeEligibility(
			await readStatutoryEmployeeEligibilityRecords(
				connection,
				input.employeeId
			),
			anchor
		);
	} catch {
		employeeEligibility = {
			kind: 'unavailable',
			message: 'Employee statutory eligibility could not be read.',
		};
	}

	const fiscalYearStart = fiscalYearPeriod(periodStart).start;
	let openings: StatutoryOpeningsEvidence;
	try {
		openings = {
			state: 'read',
			records: await readStatutoryOpeningRecords(connection, {
				employeeId: input.employeeId,
				fiscalYearStart,
			}),
		};
	} catch {
		openings = { state: 'unavailable' };
	}

	const recordedSlips = await readRecordedSlipTax(
		connection,
		input.employeeId,
		fiscalYearStart,
		periodStart
	);

	return buildStatutoryPayrollInputs({
		employeeId: input.employeeId,
		companyKey: input.companyKey,
		period: { startDate: periodStart, endDate: periodEnd },
		company,
		employeeEligibility,
		openings,
		recordedSlips,
		employment,
		incomeTax: input.incomeTax,
	});
}
