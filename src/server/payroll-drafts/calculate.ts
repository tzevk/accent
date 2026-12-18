/**
 * Payroll draft calculation seam (issue #510).
 *
 * This pure core combines the already-approved previews into the amounts a
 * generated Payroll Slip persists, exactly once:
 *
 * - monthly Pay Basis: the prorated earnings from `calculateMonthlyPreview`
 *   (#508) plus the overtime amount from `buildOvertimePreview` (#507/#509);
 * - office Contract monthly pay (#518): a `contract` Salary Type on the
 *   monthly Pay Basis pays the agreed Monthly earnings prorated by the
 *   inclusive calendar days covered by the employment and agreement bounds
 *   in the month — never by payable attendance, and never with automatic
 *   overtime. Hourly Contract and non-Contract monthly drafts keep the
 *   rules above unchanged;
 * - deputation pay (#520): an active Client Deployment prices
 *   Client-Confirmed Hours × the Salary Profile hourly wage only —
 *   attendance, classified time and overtime decide nothing, internal
 *   hours are never added, and a missing report, unconfirmed hours or a
 *   missing hourly wage block by name (an explicit confirmed zero is
 *   valid and prices zero);
 * - hourly Pay Basis: the overtime preview's regular + overtime totals
 *   (#509), with no payment-days proration and no second absence deduction;
 * - explicit profile allowances (bonus, incentive, other allowances),
 *   recoveries (loan, advance, other deductions) and signed adjustments
 *   supplied through the seam (#515);
 * - statutory deductions and employer contributions from the built-in
 *   India rules in `./statutory.ts` (#511), replaceable wholesale by a
 *   supplied `statutory` result, and income tax from a supplied result,
 *   an explicit profile percentage, or the dated India slab engine over
 *   resolved tax-period evidence (#512, `./india-income-tax`) — each seam
 *   independent.
 *
 * No amount is ever inferred from CTC (`employer_cost`, legacy gross
 * fields): a profile without explicit Pay Basis terms blocks the draft by
 * name. Blocked drafts price nothing (`slip: null`) so a partial total can
 * never be written as if it were the month.
 *
 * The returned `calculation_snapshot` (version 1) persists the terms, time
 * evidence, statutory evidence, components and totals the slip was priced
 * from. Readers use the slip's recorded columns; the snapshot exists so a
 * later reader can tell whether a saved draft still matches the current
 * agreement, terms, statutory evidence, income-tax evidence and time
 * (`findStalePayrollEmployees`) without repricing it.
 */

import { createHash } from 'node:crypto';
import {
	R,
	add,
	div,
	flagEnabled,
	mul,
	moneyOrNull,
	moneyOrZero,
	pctOf,
	round0,
	round2,
	roundToNearest,
	sub,
	toNumber,
} from '@/lib/money';
import {
	deputationOfSnapshot,
	hasDeputationStamp,
	type PayrollDeputationStamp,
} from '@/lib/payroll-deputation';
import { payTermsOf, type SalaryPayTerms } from '@/lib/salary-pay-terms';
import {
	calculateMonthlyPreview,
	proratedBasicPlusDaForOvertime,
	type MonthlyEarningComponentInput,
	type MonthlyPayrollPreview,
} from '@/server/payroll-monthly/calculate';
import {
	basicPlusDaOf,
	buildOvertimePreview,
	type PayrollOvertimePreview,
} from '@/server/payroll-time/overtime';
import type { PayrollTimeDay } from '@/server/payroll-time/classify';
import {
	calculateBuiltInStatutory,
	statutoryEvidenceFingerprint,
	statutoryEvidenceOf,
	type PayrollStatutoryEvidenceSnapshot,
} from './statutory';
import {
	calculateIndiaIncomeTax,
	PINNED_INDIA_TAX_SLABS,
	type ExplicitTaxAmount,
	type IndiaIncomeTaxResult,
	type IndiaTaxSlabDefinition,
} from './india-income-tax';

export type { ExplicitTaxAmount } from './india-income-tax';
export { PINNED_INDIA_TAX_SLABS } from './india-income-tax';

export interface PayrollDraftBlocker {
	code: string;
	message: string;
	action: string | null;
}

export interface PayrollDraftAmountItem {
	code: string;
	label: string;
	amount: number;
}

/**
 * One signed adjustment priced into a draft (#515). The trace fields name
 * the durable `payroll_adjustments` row and the paid slip it corrects;
 * seam-supplied items without a row leave them null.
 */
export interface PayrollDraftAdjustmentItem extends PayrollDraftAmountItem {
	adjustment_id?: number | null;
	original_slip_id?: number | null;
	target_month?: string | null;
	reason?: string | null;
	created_by?: number | null;
}

export interface PayrollDraftStatutory {
	pf_employee: number;
	esic_employee: number;
	pt: number;
	mlwf: number;
	retention: number;
	lwf: number;
	pf_employer: number;
	esic_employer: number;
	mlwf_employer: number;
	insurance: number;
	gratuity: number;
	pf_admin: number;
	edli: number;
	/** Employer LWF share for non-Maharashtra states; snapshot-only field. */
	lwf_employer?: number;
}

export interface PayrollDraftIncomeTax {
	tds: number;
	tds_percentage: number | null;
	/**
	 * How `tds` was priced (#512): a supplied seam result, the profile's
	 * explicit flat TDS percentage, the dated India slab calculation over
	 * period evidence, or a reviewed exemption for the period. There is
	 * no silent no-tax method: without one of these explicit decisions the
	 * draft blocks on missing income-tax evidence.
	 */
	method?: 'percentage' | 'slab' | 'supplied' | 'exempt';
	/** India tax period (financial year) start, `YYYY-04-01`; slab method only. */
	tax_period_start?: string | null;
	tax_slab_name?: string | null;
	tax_slab_effective_from?: string | null;
	opening_taxable_earnings?: number | null;
	opening_tax_deducted?: number | null;
	other_incomes?: number | null;
	current_taxable_earnings?: number | null;
	full_cycle_taxable_earnings?: number | null;
	remaining_sub_periods?: number | null;
	payment_days_share?: number | null;
	annual_taxable_amount?: number | null;
	annual_tax?: number | null;
	surcharge?: number | null;
	other_charges?: number | null;
	/**
	 * Fingerprint of the evidence this deduction was priced from (slab,
	 * period, opening figures, prior slip months). Changed evidence makes
	 * the saved draft stale (`income_tax_changed`); readers never reprice.
	 */
	evidence_fingerprint?: string | null;
	/**
	 * Salary-sheet percentage TDS keeps the calculated amount beside the
	 * applied rounded deduction. `tds` is the applied amount (nearest
	 * ₹100 for a flat percentage); `tds_unrounded` is the exact percentage
	 * result and `tds_base` the earnings it was calculated on (gross less
	 * bonus).
	 */
	tds_unrounded?: number | null;
	tds_base?: number | null;
	tds_rounding?: 'nearest_100' | null;
}

/**
 * Resolved income-tax evidence for one tax period (#512), supplied by the
 * loader (`./index`) from recorded prior Payroll Slips plus the HR-reviewed
 * opening row, or directly by a caller through the seam. Every figure is
 * explicit, missing or unavailable: an explicit zero is evidence, a missing
 * figure blocks the affected draft by name. Omitting `otherIncomes` means
 * no other-source income, as upstream defaults it to zero.
 */
export interface PayrollIncomeTaxEvidence {
	openingTaxableEarnings: ExplicitTaxAmount;
	openingTaxDeducted: ExplicitTaxAmount;
	otherIncomes?: ExplicitTaxAmount;
	/**
	 * HR-reviewed exemption from income tax for this period. Selecting a
	 * slab (`taxSlabName`) overrides the exemption and prices the slab.
	 */
	exempt?: boolean;
	/** Employee-chosen slab name; null resolves the latest pinned slab covering the period. */
	taxSlabName?: string | null;
	/** Months in the tax period before this draft with no recorded slip and no opening cover. */
	missingHistoryMonths?: string[];
	/** Prior slip months in the tax period whose figures were summed into the openings. */
	priorSlipMonths?: string[];
}

/**
 * Client Deployment evidence for one employee/month (#520, ADR 0041), as
 * the loader resolves it through `readClientDeploymentForMonth` on the
 * caller's executor. The deployment's presence selects deputation pricing
 * before any time-based branch: `confirmed` prices `hours` (an explicit
 * zero stays 0 and is valid), `missing`/`unconfirmed`/`unavailable` block
 * by name, and no client rate is ever read here. `unavailable` is the
 * stale check's fail-closed evidence when the read itself could not
 * complete; it matches no recorded stamp.
 */
export interface PayrollDeputationEvidence {
	deployment_id: number;
	project_id: number;
	state: 'missing' | 'unconfirmed' | 'confirmed' | 'unavailable';
	/** Recorded client hours; null only when the report is missing. */
	hours: number | null;
	report_id: number | null;
	report_fingerprint: string | null;
	/** Work month, `YYYY-MM-01`. */
	work_month: string;
}

export interface PayrollCalculationSnapshot {
	version: 1;
	month: string;
	employee_id: number;
	pay_basis: 'monthly' | 'hourly';
	salary_profile: {
		id: number | null;
		source: string | null;
		effective_from: string | null;
		effective_to: string | null;
		/**
		 * Roster Salary Type the draft was priced under (#518). Older
		 * snapshots may omit it; stale detection then keeps prior rules.
		 */
		salary_type?: string | null;
	};
	pay_terms: SalaryPayTerms;
	employment: {
		start: string | null;
		end: string | null;
		clip_start: string | null;
		clip_end: string | null;
	};
	monthly_preview: MonthlyPayrollPreview | null;
	overtime_preview: PayrollOvertimePreview | null;
	time_evidence: {
		fingerprint: string;
		days: Array<{
			date: string;
			source: string;
			minutes: number | null;
			candidate_minutes: number | null;
			confirmation_state: string;
			blocker_code: string | null;
			input_fingerprint: string;
		}>;
	};
	allowances: PayrollDraftAmountItem[];
	recoveries: PayrollDraftAmountItem[];
	statutory: PayrollDraftStatutory;
	statutory_evidence: PayrollStatutoryEvidenceSnapshot;
	income_tax: PayrollDraftIncomeTax;
	adjustments: PayrollDraftAdjustmentItem[];
	/**
	 * Deputation provenance frozen at generation (#520); absent on every
	 * regular slip. Readers classify payability by this stamp alone —
	 * never by a live deployment — so a later client-side change cannot
	 * reclassify a recorded slip.
	 */
	deputation?: PayrollDeputationStamp;
	earnings: {
		monthly_earnings_prorated: number | null;
		hourly_regular_amount: number | null;
		hourly_overtime_amount: number | null;
		hourly_total_amount: number | null;
		overtime_amount: number | null;
		bonus: number;
		incentive: number;
		other_allowances: number;
	};
	deductions: {
		pf_employee: number;
		esic_employee: number;
		pt: number;
		mlwf: number;
		retention: number;
		lwf: number;
		tds: number;
		other_deductions: number;
		loan_recovery: number;
		advance_deduction: number;
		total_deductions: number;
	};
	employer_contributions: {
		pf_employer: number;
		esic_employer: number;
		mlwf_employer: number;
		insurance: number;
		gratuity: number;
		pf_admin: number;
		edli: number;
		total_employer_contributions: number;
	};
	totals: {
		gross: number;
		total_earnings: number;
		total_deductions: number;
		net_pay: number;
		total_employer_contributions: number;
		employer_cost: number;
		/** Signed sum of `adjustments`, already inside gross/total_earnings. */
		adjustment_amount: number;
	};
}

/** The slip fields `payrollToParams` writes, plus the snapshot. */
export interface PayrollDraftSlip {
	month: string;
	employee_id: number;
	gross: number;
	ctc_used: number;
	basis_hours: number;
	hourly_rate: number;
	logged_hours: number;
	da_used: number;
	da: number;
	basic: number;
	basic_plus_da: number;
	hra: number;
	conveyance: number;
	call_allowance: number;
	other_allowances: number;
	bonus: number;
	incentive: number;
	ot_rate: number;
	total_earnings: number;
	pf_employee: number;
	esic_employee: number;
	pt: number;
	mlwf: number;
	retention: number;
	lwf: number;
	tds: number;
	tds_percentage: number | null;
	/** Signed sum of the traced adjustments priced into this slip (#515). */
	adjustment_amount: number;
	other_deductions: number;
	loan_recovery: number;
	advance_deduction: number;
	total_deductions: number;
	net_pay: number;
	pf_employer: number;
	esic_employer: number;
	mlwf_employer: number;
	insurance: number;
	gratuity: number;
	pf_admin: number;
	edli: number;
	total_employer_contributions: number;
	employer_cost: number;
	attendance: {
		standard_working_days: number;
		days_present: number;
		days_absent: number;
		days_leave: number;
		weekly_off: number;
		holidays: number;
		half_days: number;
		payable_days: number;
		lop_days: number;
		overtime_hours: number;
		has_attendance_data: boolean;
	};
	full_month: { gross: number; other_allowances: number };
	lop_deduction: number;
	pl_total: number;
	pl_used: number;
	pl_balance: number;
	payment_status: 'pending';
	remarks: null;
	calculation_snapshot: PayrollCalculationSnapshot;
}

export interface PayrollDraftInput {
	/** `YYYY-MM` or `YYYY-MM-01`. */
	month: string;
	employee_id: number;
	employee_code?: string | null;
	employee_name?: string | null;
	/** Exact agreement identity from the locked roster member. */
	profile_id: number | null;
	profile_source: string | null;
	/** Roster salary type (`monthly`, `contract`, …); kept distinct from Pay Basis. */
	salary_type?: string | null;
	employment_start: string | null;
	employment_end: string | null;
	employmentInvalid?: boolean;
	/** The dated Salary Profile row the roster selected. */
	profile: Record<string, unknown> | null;
	/** Explicit earning components from `monthlyEarningComponentsOf`. */
	monthlyComponents: MonthlyEarningComponentInput[];
	/**
	 * Classified payroll-time days from `loadPayrollTime` (#505). Office
	 * Contract calendar-only drafts (#518) may pass `[]`: pay follows
	 * calendar coverage and no attendance is fabricated for them.
	 */
	days: PayrollTimeDay[];
	includeBonus?: boolean;
	/** #511 seam: a complete statutory result replaces the built-in rules. */
	statutory?: PayrollDraftStatutory | null;
	/** #512 seam: a resolved income-tax result replaces the built-in percentage. */
	incomeTax?: PayrollDraftIncomeTax | null;
	/** Alias of `incomeTax` (snake_case, as supplied by loaders); `incomeTax` wins. */
	income_tax?: PayrollDraftIncomeTax | null;
	/**
	 * #512: resolved period evidence for the slab calculation. When the
	 * loader supplies it (recorded prior slips plus the HR opening row),
	 * the slab method prices the deduction; every required figure must be
	 * explicit. Ignored when a supplied result or explicit percentage wins.
	 */
	incomeTaxEvidence?: PayrollIncomeTaxEvidence | null;
	/** #515 seam: signed adjustments priced once into this draft. */
	adjustments?: PayrollDraftAdjustmentItem[];
	/**
	 * #520: active Client Deployment evidence for this employee/month.
	 * When supplied (including missing/unconfirmed states) the draft
	 * prices deputation from confirmed client hours only and bypasses
	 * attendance, classified time and overtime entirely.
	 */
	deputation?: PayrollDeputationEvidence | null;
}

export interface PayrollDraftResult {
	status: 'ready' | 'blocked';
	blockers: PayrollDraftBlocker[];
	pay_basis: SalaryPayTerms['pay_basis'];
	pay_terms: SalaryPayTerms;
	slip: PayrollDraftSlip | null;
	calculation_snapshot: PayrollCalculationSnapshot | null;
}

function dateText(value: unknown): string | null {
	if (value === null || value === undefined || String(value).trim() === '') {
		return null;
	}
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value).slice(0, 10);
}

function monthKeyOf(month: string): string {
	return month.slice(0, 7);
}

function integerOr(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Normalized Salary Type text (`contract`, `monthly`, …), when recorded. */
function salaryTypeText(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const text = value.trim().toLowerCase();
	return text === '' ? null : text;
}

/** True only for a real `YYYY-MM-DD` calendar date. */
function isCalendarDateText(value: string | null): boolean {
	if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const [year, month, day] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	);
}

/** Inclusive calendar-day count between two valid `YYYY-MM-DD` dates. */
function inclusiveCalendarDays(start: string, end: string): number {
	const [startYear, startMonth, startDay] = start.split('-').map(Number);
	const [endYear, endMonth, endDay] = end.split('-').map(Number);
	const diff =
		Date.UTC(endYear, endMonth - 1, endDay) -
		Date.UTC(startYear, startMonth - 1, startDay);
	return Math.round(diff / 86_400_000) + 1;
}

/**
 * Monthly-preview blockers office Contract pay does not use (#518):
 * attendance decides nothing for a fixed monthly amount, so a missing or
 * invalid attendance record, an incomplete working calendar and a month
 * with no working days never block (or reduce) an office Contract draft.
 * Employment-date and terms/component blockers still surface for review.
 */
const OFFICE_CONTRACT_IGNORED_BLOCKER_CODES: Record<string, true> = {
	missing_attendance: true,
	invalid_attendance_status: true,
	incomplete_work_calendar: true,
	duplicate_calendar_day: true,
	calendar_no_working_days: true,
};

/**
 * The one office Contract predicate (#518), shared by the draft
 * calculator, the server loader (`./index`, which skips the classified
 * time load for calendar-only pay) and the monthly preview loader: a
 * `contract` Salary Type on the monthly Pay Basis. The roster Salary
 * Type wins; the selected profile's recorded type is the fallback; an
 * explicit `payBasis` (a saved snapshot's recorded basis) wins over
 * deriving terms from `profile`. Hourly Contract pay is not office
 * Contract pay and keeps the hourly rules until #520.
 */
export function isOfficeContractPay(input: {
	salaryType?: unknown;
	profile?: Record<string, unknown> | null;
	payBasis?: unknown;
}): boolean {
	const salaryType =
		salaryTypeText(input.salaryType) ??
		salaryTypeText(input.profile?.salary_type);
	const payBasis =
		input.payBasis !== undefined
			? input.payBasis
			: payTermsOf(input.profile).pay_basis;
	return salaryType === 'contract' && payBasis === 'monthly';
}

/** Inclusive calendar coverage of one month under employment/agreement bounds. */
export interface OfficeCalendarCoverage {
	coveredDays: number;
	daysInMonth: number;
	coverStart: string;
	coverEnd: string;
	agreementDatesInvalid: boolean;
}

/**
 * Calendar coverage for office Contract pay (#518): the inclusive days
 * of `month` covered by the employment and agreement bounds, over the
 * month's calendar days. Pure and attendance-free — the shared
 * calendar-only seam #520 builds on without pricing deployment hours.
 * Invalid agreement dates are named (`agreementDatesInvalid`) and
 * dropped from the bounds, exactly as the draft calculator has always
 * treated them; invalid employment bounds are dropped the same way.
 */
export function officeCalendarCoverageOf(input: {
	month: string;
	employmentStart?: string | null;
	employmentEnd?: string | null;
	agreementStart?: string | null;
	agreementEnd?: string | null;
}): OfficeCalendarCoverage {
	const monthKey = monthKeyOf(input.month);
	const [yearText, monthText] = monthKey.split('-');
	const daysInMonth = new Date(
		Date.UTC(Number(yearText), Number(monthText), 0)
	).getUTCDate();
	const monthStart = `${monthKey}-01`;
	const monthEnd = `${monthKey}-${String(daysInMonth).padStart(2, '0')}`;
	const agreementStart = dateText(input.agreementStart ?? null);
	const agreementEnd = dateText(input.agreementEnd ?? null);
	const agreementDatesInvalid =
		(agreementStart !== null && !isCalendarDateText(agreementStart)) ||
		(agreementEnd !== null && !isCalendarDateText(agreementEnd)) ||
		(agreementStart !== null &&
			agreementEnd !== null &&
			isCalendarDateText(agreementStart) &&
			isCalendarDateText(agreementEnd) &&
			agreementStart > agreementEnd);
	const validBounds = (values: Array<string | null>): string[] =>
		values.filter(
			(value): value is string => value !== null && isCalendarDateText(value)
		);
	const coverStart = validBounds([
		monthStart,
		dateText(input.employmentStart ?? null),
		agreementStart,
	]).reduce((max, value) => (value > max ? value : max), monthStart);
	const coverEnd = validBounds([
		monthEnd,
		dateText(input.employmentEnd ?? null),
		agreementEnd,
	]).reduce((min, value) => (value < min ? value : min), monthEnd);
	const coveredDays =
		coverStart <= coverEnd ? inclusiveCalendarDays(coverStart, coverEnd) : 0;
	return {
		coveredDays,
		daysInMonth,
		coverStart,
		coverEnd,
		agreementDatesInvalid,
	};
}

export interface OfficeMonthlyPreviewOutcome {
	/** The preview re-priced by calendar coverage (office blockers excluded). */
	preview: MonthlyPayrollPreview;
	/**
	 * Office-specific blockers (`agreement_dates_invalid`,
	 * `outside_agreement_month`). Both always carry a corrective action,
	 * so the type narrows `PayrollDraftBlocker.action` to non-null — the
	 * monthly preview shape requires an actionable message per blocker.
	 */
	blockers: Array<PayrollDraftBlocker & { action: string }>;
	coverage: OfficeCalendarCoverage;
	coveredDays: number;
	daysInMonth: number;
	agreementDatesInvalid: boolean;
	coverStart: string;
	coverEnd: string;
}

/**
 * The finalized office Contract adjustment of a monthly preview (#518):
 * attendance/calendar preview blockers are dropped, the agreed monthly
 * earnings are re-prorated by inclusive calendar coverage, and office
 * blockers are reported separately for the caller to surface. Pure —
 * it reads no day evidence, so a preview computed from no classified
 * days (`days: []`) prices identically and never invents attendance:
 * `payable_days` falls back to the covered calendar days. Shared by
 * draft generation here and the monthly preview loader.
 */
export function applyOfficeCalendarPreview(input: {
	month: string;
	preview: MonthlyPayrollPreview;
	employmentStart?: string | null;
	employmentEnd?: string | null;
	agreementStart?: string | null;
	agreementEnd?: string | null;
}): OfficeMonthlyPreviewOutcome {
	const monthlyPreview = input.preview;
	const coverage = officeCalendarCoverageOf(input);
	const { coveredDays, daysInMonth, agreementDatesInvalid } = coverage;
	const blockers: Array<PayrollDraftBlocker & { action: string }> = [];
	if (agreementDatesInvalid) {
		blockers.push({
			code: 'agreement_dates_invalid',
			message:
				'The Salary Profile agreement dates are invalid, so the calendar days covered in this month cannot be trusted',
			action:
				'Correct the agreement effective dates on the Salary Profile, then reload the preview.',
		});
	}
	const filteredBlockers = monthlyPreview.blockers.filter(
		(blocker) => OFFICE_CONTRACT_IGNORED_BLOCKER_CODES[blocker.code] !== true
	);
	if (
		!agreementDatesInvalid &&
		coveredDays === 0 &&
		!filteredBlockers.some(
			(blocker) =>
				blocker.code === 'outside_employment_month' ||
				blocker.code === 'employment_dates_invalid'
		)
	) {
		blockers.push({
			code: 'outside_agreement_month',
			message: 'The agreement does not cover any calendar day in this month',
			action:
				'Choose the month inside the agreement window, or correct the agreement dates on the Salary Profile.',
		});
	}
	const prorateByCalendar = (amount: number): number =>
		round2(toNumber(R(amount).times(R(coveredDays)).div(R(daysInMonth))));
	const fullMonthlyEarnings = monthlyPreview.monthly_earnings_full;
	const components = monthlyPreview.components.map((component) => ({
		...component,
		prorated_amount:
			fullMonthlyEarnings === null
				? null
				: prorateByCalendar(component.full_amount),
	}));
	const proratedTotal =
		fullMonthlyEarnings === null
			? null
			: components.length > 0
				? round2(
						toNumber(
							components.reduce(
								(sum, component) => add(sum, component.prorated_amount ?? 0),
								R(0)
							)
						)
					)
				: prorateByCalendar(fullMonthlyEarnings);
	const preview: MonthlyPayrollPreview = {
		...monthlyPreview,
		status:
			filteredBlockers.length === 0 && blockers.length === 0
				? 'ready'
				: 'blocked',
		blockers: filteredBlockers,
		components,
		monthly_earnings_prorated: proratedTotal,
		payable_days:
			monthlyPreview.payable_days ?? (coveredDays > 0 ? coveredDays : null),
	};
	return {
		preview,
		blockers,
		coverage,
		coveredDays,
		daysInMonth,
		agreementDatesInvalid,
		coverStart: coverage.coverStart,
		coverEnd: coverage.coverEnd,
	};
}

/**
 * Deterministic fingerprint of one employee/month of classified time plus
 * the employment window. The same loader inputs always produce the same
 * fingerprint; any changed day source, minutes, confirmation, blocker,
 * attendance status or employment date changes it. Snapshot days keep the
 * per-day `input_fingerprint`, so a stored snapshot reproduces the same
 * fingerprint without reloading the timesheet.
 */
export function payrollTimeFingerprint(
	days: readonly Record<string, unknown>[],
	options: {
		month: string;
		employmentStart: string | null;
		employmentEnd: string | null;
	}
): string {
	const lines = [
		`month=${monthKeyOf(options.month)}`,
		`employment=${options.employmentStart ?? ''}..${options.employmentEnd ?? ''}`,
	];
	for (const day of days) {
		const blocker = day.blocker as { code?: unknown } | null | undefined;
		lines.push(
			[
				String(day.date ?? ''),
				String(day.source ?? ''),
				day.minutes === null || day.minutes === undefined
					? ''
					: String(day.minutes),
				day.candidate_minutes === null || day.candidate_minutes === undefined
					? ''
					: String(day.candidate_minutes),
				String(day.confirmation_state ?? ''),
				String(blocker?.code ?? day.blocker_code ?? ''),
				String(day.input_fingerprint ?? ''),
			].join('|')
		);
	}
	return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function timeEvidenceOf(
	days: readonly PayrollTimeDay[],
	fingerprint: string
): PayrollCalculationSnapshot['time_evidence'] {
	return {
		fingerprint,
		days: days.map((day) => ({
			date: day.date,
			source: day.source,
			minutes: day.minutes,
			candidate_minutes: day.candidate_minutes,
			confirmation_state: day.confirmation_state,
			blocker_code: day.blocker?.code ?? null,
			input_fingerprint: day.input_fingerprint,
		})),
	};
}

function dedupeBlockers(
	blockers: PayrollDraftBlocker[]
): PayrollDraftBlocker[] {
	const seen = new Set<string>();
	return blockers.filter((blocker) => {
		const key = `${blocker.code}|${blocker.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

interface StatutoryOutcome {
	statutory: PayrollDraftStatutory;
	blockers: PayrollDraftBlocker[];
	evidence: PayrollStatutoryEvidenceSnapshot;
}

/**
 * Built-in India statutory pricing (#511; rules, evidence model and
 * pinned upstream examples live in `./statutory.ts`). A supplied
 * `statutory` result replaces this stage wholesale at the call site.
 */
function calculateStatutory(input: {
	profile: Record<string, unknown>;
	month: string;
	employmentStart: string | null;
	employmentEnd: string | null;
	earningsBase: number;
	basicPlusDa: number;
	basicPlusDaFull: number;
	basic: number;
}): StatutoryOutcome {
	const outcome = calculateBuiltInStatutory({
		profile: input.profile,
		month: input.month,
		employmentStart: input.employmentStart,
		employmentEnd: input.employmentEnd,
		earningsBase: input.earningsBase,
		pfWagePaid: input.basicPlusDa,
		pfWageFull: input.basicPlusDaFull,
		basicPaid: input.basic,
	});
	return {
		statutory: outcome.statutory,
		blockers: outcome.blockers,
		evidence: outcome.evidence,
	};
}

/** India tax period (financial year) start for a payroll month: `YYYY-04-01`. */
export function taxPeriodStartOf(month: string): string {
	const year = Number(month.slice(0, 4));
	const monthNumber = Number(month.slice(5, 7));
	return `${monthNumber >= 4 ? year : year - 1}-04-01`;
}

/** Remaining sub-periods in the tax period including this month (Apr 12 … Mar 1). */
export function remainingSubPeriodsOf(month: string): number {
	const monthNumber = Number(month.slice(5, 7));
	return monthNumber >= 4 ? 16 - monthNumber : 4 - monthNumber;
}

function explicitFigureText(figure: ExplicitTaxAmount | undefined): string {
	if (!figure) return 'omitted';
	if (figure.state !== 'explicit') return figure.state;
	return `explicit:${round2(toNumber(R(figure.amount)))}`;
}

function explicitFigureAmount(
	figure: ExplicitTaxAmount | undefined
): number | null {
	return figure?.state === 'explicit'
		? round2(toNumber(R(figure.amount)))
		: null;
}

function resolvedSlabName(
	periodStart: string,
	requested: string | null | undefined
): string | null {
	if (requested) return requested;
	let best: IndiaTaxSlabDefinition | null = null;
	for (const slab of Object.values(PINNED_INDIA_TAX_SLABS)) {
		if (
			slab.effectiveFrom <= periodStart &&
			(best === null || slab.effectiveFrom > best.effectiveFrom)
		) {
			best = slab;
		}
	}
	return best?.name ?? null;
}

/**
 * Fingerprint of the income-tax evidence a draft is priced from: the
 * method in force (supplied result, explicit percentage, slab evidence or
 * none), the tax period and slab, every opening figure state, other-source
 * income, missing-history months and the prior slip months summed in.
 * Current-period earnings are deliberately excluded — a changed pay term
 * or time input already stales the draft through its own reason; this
 * fingerprint moves only when the tax evidence itself changes (#512).
 */
export function incomeTaxEvidenceFingerprint(input: {
	month: string;
	profile: Record<string, unknown>;
	salaryType?: string | null;
	evidence?: PayrollIncomeTaxEvidence | null;
	supplied?: PayrollDraftIncomeTax | null;
}): string {
	const periodStart = taxPeriodStartOf(input.month);
	let lines: string[];
	if (input.supplied) {
		lines = [
			`method=supplied`,
			`tds=${round2(input.supplied.tds)}`,
			`tds_percentage=${input.supplied.tds_percentage ?? ''}`,
		];
	} else {
		const rawRate = input.profile.tds_percentage;
		const hasRate =
			rawRate !== undefined &&
			rawRate !== null &&
			String(rawRate).trim() !== '';
		if (hasRate) {
			lines = [
				`method=percentage`,
				`tds_percentage=${moneyOrNull(rawRate) ?? String(rawRate)}`,
				`tds_base=earnings_minus_bonus`,
				`tds_rounding=nearest_100`,
			];
		} else if (input.evidence?.exempt === true && !input.evidence.taxSlabName) {
			// A selected slab overrides the reviewed exemption (mirrors
			// the pricing priority in `calculateIncomeTax`).
			lines = [`method=exempt`, `period=${periodStart}`];
		} else if (input.evidence) {
			const evidence = input.evidence;
			lines = [
				`method=slab`,
				`period=${periodStart}`,
				`slab=${resolvedSlabName(periodStart, evidence.taxSlabName) ?? ''}`,
				`opening_taxable=${explicitFigureText(evidence.openingTaxableEarnings)}`,
				`opening_deducted=${explicitFigureText(evidence.openingTaxDeducted)}`,
				`other_incomes=${explicitFigureText(evidence.otherIncomes)}`,
				`exempt=${evidence.exempt === true}`,
				`missing_history=${[...(evidence.missingHistoryMonths ?? [])].sort().join(',')}`,
				`prior_slips=${[...(evidence.priorSlipMonths ?? [])].sort().join(',')}`,
				`remaining=${remainingSubPeriodsOf(input.month)}`,
			];
		} else {
			lines = [`method=missing`, `period=${periodStart}`];
		}
	}
	return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function taxFigureBlocker(
	figure: ExplicitTaxAmount | undefined,
	label: string
): PayrollDraftBlocker | null {
	if (!figure || figure.state === 'explicit') return null;
	return {
		code:
			figure.state === 'unavailable'
				? 'income_tax_evidence_unavailable'
				: 'income_tax_evidence_missing',
		message: `The ${label} for this tax period is ${
			figure.state === 'unavailable' ? 'unavailable' : 'missing'
		}, so income tax cannot be priced`,
		action:
			'Record the period opening figures (explicit zero is valid) in Income tax evidence before generating this draft.',
	};
}

interface IncomeTaxPricingInput {
	profile: Record<string, unknown>;
	salaryType: string | null;
	month: string;
	earningsBase: number;
	/** Bonus excluded from the salary-sheet flat-percentage TDS base. */
	bonusAmount?: number;
	currentTaxableEarnings: number;
	fullCycleTaxableEarnings: number;
	paymentDaysShare: string | null;
	override: PayrollDraftIncomeTax | null | undefined;
	evidence: PayrollIncomeTaxEvidence | null | undefined;
}

function calculateIncomeTax(input: IncomeTaxPricingInput): {
	incomeTax: PayrollDraftIncomeTax;
	blockers: PayrollDraftBlocker[];
} {
	if (input.override) {
		const tdsPercentage =
			input.override.tds_percentage === null ||
			input.override.tds_percentage === undefined
				? null
				: round2(input.override.tds_percentage);
		return {
			incomeTax: {
				tds: round2(input.override.tds),
				tds_percentage: tdsPercentage,
				method: 'supplied',
				current_taxable_earnings: round2(input.currentTaxableEarnings),
				evidence_fingerprint: incomeTaxEvidenceFingerprint({
					month: input.month,
					profile: input.profile,
					salaryType: input.salaryType,
					supplied: { tds: input.override.tds, tds_percentage: tdsPercentage },
				}),
			},
			blockers: [],
		};
	}
	const rawRate = input.profile.tds_percentage;
	if (
		rawRate !== undefined &&
		rawRate !== null &&
		String(rawRate).trim() !== ''
	) {
		const rate = moneyOrNull(rawRate);
		if (rate === null || rate > 100) {
			return {
				incomeTax: { tds: 0, tds_percentage: null },
				blockers: [
					{
						code: 'income_tax_evidence_invalid',
						message:
							'The recorded TDS percentage is invalid, so income tax cannot be priced',
						action:
							'Correct the TDS percentage on the Salary Profile (0 to 100).',
					},
				],
			};
		}
		const base = sub(input.earningsBase, input.bonusAmount ?? 0);
		const tdsBase = base.isNegative() ? 0 : round2(toNumber(base));
		const tdsUnrounded = round2(toNumber(pctOf(tdsBase, rate, 2)));
		return {
			incomeTax: {
				// Salary sheet: percentage TDS on gross less bonus, rounded
				// half-up to the nearest ₹100. The unrounded entry stays
				// recorded beside it for display.
				tds: toNumber(roundToNearest(tdsUnrounded, 100)),
				tds_unrounded: tdsUnrounded,
				tds_base: tdsBase,
				tds_rounding: 'nearest_100',
				tds_percentage: rate,
				method: 'percentage',
				current_taxable_earnings: round2(input.currentTaxableEarnings),
				evidence_fingerprint: incomeTaxEvidenceFingerprint({
					month: input.month,
					profile: input.profile,
					salaryType: input.salaryType,
					evidence: input.evidence ?? null,
				}),
			},
			blockers: [],
		};
	}
	if (input.evidence?.exempt === true && !input.evidence.taxSlabName) {
		// Reviewed exemption for this period: an explicit HR decision, not
		// a default. Selecting a slab above (via `taxSlabName`) overrides
		// it and prices the slab instead.
		return {
			incomeTax: {
				tds: 0,
				tds_percentage: null,
				method: 'exempt',
				tax_period_start: taxPeriodStartOf(input.month),
				current_taxable_earnings: round2(input.currentTaxableEarnings),
				evidence_fingerprint: incomeTaxEvidenceFingerprint({
					month: input.month,
					profile: input.profile,
					salaryType: input.salaryType,
					evidence: input.evidence,
				}),
			},
			blockers: [],
		};
	}
	if (input.evidence) {
		return calculateSlabIncomeTax(input, input.evidence);
	}
	// No supplied result, no explicit percentage (not even zero), no
	// reviewed exemption and no period evidence: missing evidence blocks
	// every basis instead of silently pricing zero tax.
	return {
		incomeTax: { tds: 0, tds_percentage: null },
		blockers: [
			{
				code: 'income_tax_evidence_missing',
				message:
					'No income-tax evidence or explicit TDS decision is recorded for this agreement, so income tax cannot be priced from a guessed rate or a default zero',
				action:
					'Record the TDS percentage (explicit zero is valid) on the Salary Profile, or record opening income-tax evidence or a reviewed exemption for this tax period.',
			},
		],
	};
}

/**
 * Slab income tax over resolved period evidence (#512). The caller/loader
 * has summed prior-slip taxable earnings and tax deducted for the tax
 * period and reviewed openings into `evidence`; this stage prices the
 * pinned India Payroll engine over those figures plus the current-period
 * bases. Any missing or unavailable figure, uncovered prior month, or
 * unknown/not-yet-effective slab blocks by name — nothing defaults to zero.
 */
function calculateSlabIncomeTax(
	input: IncomeTaxPricingInput,
	evidence: PayrollIncomeTaxEvidence
): { incomeTax: PayrollDraftIncomeTax; blockers: PayrollDraftBlocker[] } {
	const periodStart = taxPeriodStartOf(input.month);
	const blockers: PayrollDraftBlocker[] = [];
	const missingHistoryMonths = evidence.missingHistoryMonths ?? [];
	if (missingHistoryMonths.length > 0) {
		blockers.push({
			code: 'income_tax_history_missing',
			message: `No recorded Payroll Slip or opening cover for ${missingHistoryMonths.join(', ')} in this tax period, so prior taxable earnings and tax deducted are incomplete`,
			action:
				'Record opening taxable earnings and tax deducted through those months in Income tax evidence (explicit zero is valid).',
		});
	}
	for (const [figure, label] of [
		[evidence.openingTaxableEarnings, 'opening taxable earnings'],
		[evidence.openingTaxDeducted, 'tax deducted till date'],
		[evidence.otherIncomes, 'other-source income'],
	] as const) {
		const blocker = taxFigureBlocker(figure, label);
		if (blocker) blockers.push(blocker);
	}
	const slabName = resolvedSlabName(periodStart, evidence.taxSlabName);
	const slab = slabName ? PINNED_INDIA_TAX_SLABS[slabName] : undefined;
	if (!slab) {
		blockers.push(
			evidence.taxSlabName
				? {
						code: 'income_tax_slab_unsupported',
						message: `The recorded income tax slab (${evidence.taxSlabName}) is not one of the pinned India Payroll regimes, so income tax cannot be priced`,
						action:
							'Choose a pinned tax slab in Income tax evidence, or clear the slab choice to use the regime covering this tax period.',
					}
				: {
						code: 'income_tax_slab_missing',
						message:
							'No pinned income tax slab covers this tax period, so income tax cannot be priced',
						action:
							'Record a covering tax slab in Income tax evidence before generating this draft.',
					}
		);
	} else if (slab.effectiveFrom > periodStart) {
		blockers.push({
			code: 'income_tax_slab_not_yet_effective',
			message: `The income tax slab ${slab.name} takes effect ${slab.effectiveFrom}, after this tax period starts (${periodStart}), so it does not apply here`,
			action:
				'Choose the slab covering this tax period in Income tax evidence.',
		});
	}
	if (blockers.length > 0 || !slab) {
		return { incomeTax: { tds: 0, tds_percentage: null }, blockers };
	}

	const otherIncomes: ExplicitTaxAmount = evidence.otherIncomes ?? {
		state: 'explicit',
		amount: 0,
	};
	let result: IndiaIncomeTaxResult;
	try {
		result = calculateIndiaIncomeTax({
			taxSlab: slab,
			payrollPeriodStart: periodStart,
			openingTaxableEarnings: evidence.openingTaxableEarnings,
			openingTaxDeducted: evidence.openingTaxDeducted,
			currentTaxableEarnings: {
				state: 'explicit',
				amount: String(round2(input.currentTaxableEarnings)),
			},
			fullCycleTaxableEarnings: {
				state: 'explicit',
				amount: String(round2(input.fullCycleTaxableEarnings)),
			},
			remainingSubPeriods: {
				state: 'explicit',
				amount: String(remainingSubPeriodsOf(input.month)),
			},
			otherIncomes,
			paymentDaysShare: input.paymentDaysShare
				? { state: 'explicit', amount: input.paymentDaysShare }
				: undefined,
			precision: 2,
			rounding: 'commercial',
		});
	} catch (error) {
		return {
			incomeTax: { tds: 0, tds_percentage: null },
			blockers: [
				{
					code: 'income_tax_slab_invalid',
					message: `The income tax slab (${slab.name}) cannot be priced: ${
						error instanceof Error ? error.message : 'invalid slab'
					}`,
					action:
						'Correct the tax slab or opening figures in Income tax evidence.',
				},
			],
		};
	}
	if (result.kind === 'blocked') {
		return {
			incomeTax: { tds: 0, tds_percentage: null },
			blockers: result.blockers.map((blocker) => ({
				code: blocker.code.startsWith('unavailable-')
					? 'income_tax_evidence_unavailable'
					: 'income_tax_evidence_missing',
				message: blocker.message,
				action:
					'Record the period opening figures (explicit zero is valid) in Income tax evidence before generating this draft.',
			})),
		};
	}

	const amount = (value: unknown): number => round2(toNumber(R(String(value))));
	return {
		incomeTax: {
			tds: amount(result.payPeriodTds.toString()),
			tds_percentage: null,
			method: 'slab',
			tax_period_start: periodStart,
			tax_slab_name: slab.name,
			tax_slab_effective_from: slab.effectiveFrom,
			opening_taxable_earnings: explicitFigureAmount(
				evidence.openingTaxableEarnings
			),
			opening_tax_deducted: explicitFigureAmount(evidence.openingTaxDeducted),
			other_incomes: explicitFigureAmount(otherIncomes),
			current_taxable_earnings: amount(
				result.currentTaxableEarnings.toString()
			),
			full_cycle_taxable_earnings: amount(
				result.fullCycleTaxableEarnings.toString()
			),
			remaining_sub_periods: amount(result.remainingSubPeriods.toString()),
			payment_days_share:
				input.paymentDaysShare === null ? 1 : amount(input.paymentDaysShare),
			annual_taxable_amount: amount(result.annualTaxableAmount.toString()),
			annual_tax: amount(result.annualTax.totalTaxAmount.toString()),
			surcharge: amount(result.annualTax.surchargeAmount.toString()),
			other_charges: amount(result.annualTax.otherChargesAmount.toString()),
			evidence_fingerprint: incomeTaxEvidenceFingerprint({
				month: input.month,
				profile: input.profile,
				salaryType: input.salaryType,
				evidence,
			}),
		},
		blockers: [],
	};
}

/** True when confirmed deputation evidence cannot price as recorded. */
function deputationEvidenceInvalid(
	evidence: PayrollDeputationEvidence,
	month: string
): boolean {
	const positive = (value: number | null): boolean =>
		value !== null && Number.isInteger(value) && value > 0;
	return (
		!positive(evidence.deployment_id) ||
		!positive(evidence.project_id) ||
		!positive(evidence.report_id) ||
		typeof evidence.report_fingerprint !== 'string' ||
		evidence.report_fingerprint.trim() === '' ||
		evidence.hours === null ||
		!Number.isFinite(evidence.hours) ||
		evidence.hours < 0 ||
		`${monthKeyOf(evidence.work_month)}-01` !== month
	);
}

/**
 * The named blockers deputation evidence itself raises (#520): a missing
 * or unconfirmed report never falls back to internal time, a confirmed
 * report with unusable evidence blocks as invalid, and the Salary Profile
 * supplies the hourly wage only — when it records none (Monthly earnings
 * or a legacy agreement, where a wage is not applicable) the draft fails
 * explicitly instead of deriving a wage from Monthly earnings or CTC.
 * No client billing rate exists on this path, so one can never block.
 */
function deputationBlockersOf(input: {
	evidence: PayrollDeputationEvidence;
	wage: number | null;
	month: string;
}): PayrollDraftBlocker[] {
	const { evidence, wage, month } = input;
	if (evidence.state === 'missing') {
		return [
			{
				code: 'client_deployment_report_missing',
				message:
					'No client hours report is recorded for this deployment month, so Deputation Pay cannot be priced from internal time',
				action:
					'Record the client hours for this month on the Client Deployment, then have HR confirm them before generating this draft.',
			},
		];
	}
	if (evidence.state === 'unconfirmed') {
		return [
			{
				code: 'client_deployment_report_unconfirmed',
				message:
					'The client hours for this deployment month are recorded but not HR-confirmed, so Deputation Pay cannot be priced yet',
				action:
					'Have HR confirm the recorded client hours for this month before generating this draft.',
			},
		];
	}
	if (evidence.state === 'unavailable') {
		return [
			{
				code: 'client_deployment_unavailable',
				message:
					'The client deployment for this month could not be loaded, so Deputation Pay cannot be priced',
				action:
					'Reload the preview; if it persists, report the unavailable client deployment.',
			},
		];
	}
	if (deputationEvidenceInvalid(evidence, month)) {
		return [
			{
				code: 'client_deployment_report_invalid',
				message:
					'The confirmed client hours report for this deployment month is incomplete, so Deputation Pay cannot be priced from it',
				action:
					'Reload the client deployment report; if it persists, report the incomplete confirmed report.',
			},
		];
	}
	if (wage === null) {
		return [
			{
				code: 'hourly_wage_missing',
				message:
					'The dated Salary Profile records no Hourly wage for this deputation month, so Deputation Pay cannot be priced; Monthly earnings and CTC are never substituted for the wage',
				action:
					'Record the agreed Hourly wage on the Salary Profile effective in this work month.',
			},
		];
	}
	return [];
}

/** Whether current deployment evidence still matches a frozen stamp. */
function deputationEvidenceMatchesStamp(
	evidence: PayrollDeputationEvidence,
	stamp: PayrollDeputationStamp
): boolean {
	if (evidence.hours === null || !Number.isFinite(evidence.hours)) {
		return false;
	}
	return (
		evidence.deployment_id === stamp.deployment_id &&
		evidence.project_id === stamp.project_id &&
		evidence.report_id === stamp.report_id &&
		evidence.report_fingerprint === stamp.report_fingerprint &&
		round2(evidence.hours) === round2(stamp.confirmed_hours) &&
		`${monthKeyOf(evidence.work_month)}-01` === stamp.work_month
	);
}

/**
 * Combine the previews, allowances, recoveries, statutory amounts and tax
 * into one draft slip (or the named blockers that prevent it). Pure: the
 * loader supplies the classified time days and the roster-selected profile.
 */
export function calculatePayrollDraft(
	input: PayrollDraftInput
): PayrollDraftResult {
	const profile = input.profile ?? {};
	const month = `${monthKeyOf(input.month)}-01`;
	const payTerms = payTermsOf(profile);
	const blockers: PayrollDraftBlocker[] = [];

	// Deputation pay (#520) resolves before every time-based branch: an
	// active deployment prices confirmed client hours × the recorded
	// hourly wage only. Attendance, classified time, overtime and the
	// Pay Basis amounts decide nothing here; statutory, income-tax,
	// allowances, recoveries and signed adjustments keep their rules.
	const deputation = input.deputation ?? null;
	const isDeputation = deputation !== null;
	const deputationWage = payTerms.hourly_wage;
	const deputationValid =
		deputation !== null &&
		deputation.state === 'confirmed' &&
		!deputationEvidenceInvalid(deputation, month);
	const deputationPricedHours =
		deputationValid &&
		deputation !== null &&
		deputationWage !== null &&
		deputation.hours !== null
			? round2(deputation.hours)
			: null;
	const deputationAmount =
		deputationPricedHours !== null && deputationWage !== null
			? round2(toNumber(mul(deputationWage, deputationPricedHours)))
			: null;
	const deputationBlockers: PayrollDraftBlocker[] =
		deputation !== null
			? deputationBlockersOf({
					evidence: deputation,
					wage: deputationWage,
					month,
				})
			: [];

	const fingerprint = payrollTimeFingerprint(
		input.days as unknown as Record<string, unknown>[],
		{
			month,
			employmentStart: input.employment_start,
			employmentEnd: input.employment_end,
		}
	);

	const monthlyPreview = calculateMonthlyPreview({
		month,
		employmentStart: input.employment_start,
		employmentEnd: input.employment_end,
		employmentInvalid: input.employmentInvalid === true,
		payTerms,
		components: input.monthlyComponents,
		days: input.days.map((day) => ({
			date: day.date,
			day_type: day.day_type,
			attendance_status: day.attendance_status,
			leave_days: day.leave_days,
			project_minutes: day.evidence.projects.reduce(
				(sum, project) => sum + project.minutes,
				0
			),
			overtime_minutes: day.overtime_minutes,
		})),
	});

	// Office Contract monthly pay (#518): a `contract` Salary Type paid on
	// the monthly basis, priced by the shared calendar-only seam. The
	// roster Salary Type wins; the selected agreement's recorded type is
	// the fallback. Hourly Contract drafts are not office Contract pay
	// and keep their prior rules until #520. Classified days may be
	// absent (`days: []`) here: attendance decides nothing, and none is
	// fabricated — the slip attendance below says so when no days came in.
	const salaryType =
		salaryTypeText(input.salary_type) ?? salaryTypeText(profile.salary_type);
	// Deputation wins over office Contract pay (#520): a deployed
	// contract-type employee is priced from confirmed client hours, never
	// from calendar coverage.
	const isOfficeContract =
		!isDeputation &&
		isOfficeContractPay({
			salaryType,
			payBasis: payTerms.pay_basis,
		});
	const calendarOnly = isOfficeContract && input.days.length === 0;
	const officeBlockers: PayrollDraftBlocker[] = [];
	let officeCoverage: OfficeCalendarCoverage | null = null;
	let effectiveMonthlyPreview = monthlyPreview;
	if (isOfficeContract) {
		const outcome = applyOfficeCalendarPreview({
			month,
			preview: monthlyPreview,
			employmentStart: input.employment_start,
			employmentEnd: input.employment_end,
			agreementStart: dateText(profile.effective_from ?? null),
			agreementEnd: dateText(profile.effective_to ?? null),
		});
		officeBlockers.push(...outcome.blockers);
		officeCoverage = outcome.coverage;
		effectiveMonthlyPreview = outcome.preview;
	}

	// The salary sheet prices monthly overtime on the month's prorated
	// Basic+DA (the same components shown on the slip), not the full-month
	// figure. For a full calendar month this is the recorded Basic+DA; for a
	// partial month it follows the sheet's paid-days proration. Hourly and
	// office-contract drafts keep their prior inputs.
	const overtimeBasicPlusDa =
		!isDeputation && payTerms.pay_basis === 'monthly' && !isOfficeContract
			? proratedBasicPlusDaForOvertime(
					effectiveMonthlyPreview,
					basicPlusDaOf(profile)
				)
			: basicPlusDaOf(profile);

	const overtimePreview = buildOvertimePreview({
		month,
		employee: input.employee_id
			? {
					id: input.employee_id,
					employee_id: input.employee_code ?? String(input.employee_id),
					name: input.employee_name ?? '',
				}
			: null,
		days: input.days,
		payTerms,
		basic_plus_da: overtimeBasicPlusDa,
		agreement: {
			state:
				input.profile_id !== null &&
				input.profile_id !== undefined &&
				input.profile_source
					? 'selected'
					: 'unavailable',
			source: input.profile_source,
			agreement_id: input.profile_id,
			effective_from: dateText(profile.effective_from),
			effective_to: dateText(profile.effective_to),
			conflict_ids: [],
		},
		agreementBlocker:
			input.profile_id !== null &&
			input.profile_id !== undefined &&
			input.profile_source
				? null
				: {
						code: 'salary_agreement_missing',
						date: null,
						message: 'No Salary Profile is recorded for this employee',
						action: 'Resolve the Salary Profile for this employee.',
					},
	});

	// Canonical term/time blockers per basis. The monthly preview owns the
	// monthly term codes; the overtime preview owns hourly term codes and
	// the per-day time-review codes for both bases.
	if (!isDeputation && payTerms.pay_basis === null) {
		blockers.push({
			code:
				payTerms.conflicting_fields.length > 0
					? 'pay_basis_conflicting'
					: 'pay_basis_missing',
			message:
				payTerms.conflicting_fields.length > 0
					? `The dated Salary Profile records conflicting pay terms (${payTerms.conflicting_fields.join(', ')})`
					: 'The dated Salary Profile has no explicit Pay Basis, so pay cannot be priced from agreed terms',
			action:
				'Record Monthly earnings or Hourly wage on the Salary Profile; payroll never infers pay from CTC.',
		});
	} else if (!isDeputation && payTerms.conflicting_fields.length > 0) {
		blockers.push({
			code: 'pay_basis_conflicting',
			message: `The dated Salary Profile records conflicting pay terms (${payTerms.conflicting_fields.join(', ')})`,
			action:
				'Correct the Salary Profile terms so only the chosen Pay Basis amount is recorded.',
		});
	}

	if (isDeputation) {
		for (const blocker of deputationBlockers) {
			blockers.push(blocker);
		}
	} else if (payTerms.pay_basis === 'monthly') {
		for (const blocker of effectiveMonthlyPreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
		blockers.push(...officeBlockers);
		// Office Contract pay never adds overtime and its per-day time
		// review decides nothing, so those blockers do not apply (#518).
		if (!isOfficeContract) {
			for (const blocker of overtimePreview.blockers) {
				// Term blockers are already named by the monthly preview; keep the
				// per-day time-review blockers. The calendar already checks working days.
				if (blocker.date !== null) {
					blockers.push({
						code: blocker.code,
						message: blocker.message,
						action: blocker.action,
					});
				}
			}
		}
	} else if (payTerms.pay_basis === 'hourly') {
		for (const blocker of overtimePreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
	}

	if (
		!isDeputation &&
		input.employmentInvalid === true &&
		payTerms.pay_basis === 'hourly'
	) {
		blockers.push({
			code: 'employment_dates_invalid',
			message:
				'Employment dates are invalid or missing, so the employed part of the month cannot be trusted',
			action:
				'Correct the joining/leaving dates on the Employee record, then reload the preview.',
		});
	}

	// Component columns from the prorated monthly components (zero unless
	// the preview priced them).
	const componentAmount = (code: string): number => {
		// Deputation never prices monthly components (#520).
		if (isDeputation) return 0;
		const component = effectiveMonthlyPreview.components.find(
			(candidate) => candidate.code === code
		);
		return component?.prorated_amount ?? 0;
	};
	const basic = componentAmount('basic');
	const da = componentAmount('da');
	const hra = componentAmount('hra');
	const conveyance = componentAmount('conveyance');
	const callAllowance = componentAmount('call_allowance');
	const componentOtherAllowances = componentAmount('other_allowances');
	const basicPlusDa = round2(toNumber(add(basic, da)));
	const componentFullAmount = (code: string): number =>
		isDeputation
			? 0
			: (effectiveMonthlyPreview.components.find(
					(candidate) => candidate.code === code
				)?.full_amount ?? 0);
	const basicPlusDaFull = round2(
		toNumber(add(componentFullAmount('basic'), componentFullAmount('da')))
	);

	// Allowances, each once. The override `other_allowances` head is already
	// inside the monthly components, so the profile amount is added only
	// when no such component exists.
	const allowances: PayrollDraftAmountItem[] = [];
	const bonusAmount = moneyOrNull(profile.bonus) ?? 0;
	const includeBonus =
		input.includeBonus === true &&
		flagEnabled(profile.bonus_applicable) &&
		bonusAmount > 0;
	if (includeBonus) {
		allowances.push({ code: 'bonus', label: 'Bonus', amount: bonusAmount });
	}
	const incentiveAmount = flagEnabled(profile.incentive_applicable)
		? moneyOrZero(profile.incentive)
		: 0;
	if (incentiveAmount > 0) {
		allowances.push({
			code: 'incentive',
			label: 'Incentive',
			amount: incentiveAmount,
		});
	}
	const hasOtherComponent =
		!isDeputation &&
		effectiveMonthlyPreview.components.some(
			(component) => component.code === 'other_allowances'
		);
	const otherAllowanceAmount = hasOtherComponent
		? 0
		: moneyOrZero(profile.other_allowances);
	if (otherAllowanceAmount > 0) {
		allowances.push({
			code: 'other_allowances',
			label: 'Other allowances',
			amount: otherAllowanceAmount,
		});
	}

	// Recoveries, each once. Loss-of-pay is never added here: monthly
	// payable days and hourly priced minutes already carry it.
	const recoveries: PayrollDraftAmountItem[] = [];
	const loanRecovery = flagEnabled(profile.loan_active)
		? moneyOrZero(profile.loan_amount_per_month)
		: 0;
	if (loanRecovery > 0) {
		recoveries.push({
			code: 'loan_recovery',
			label: 'Loan recovery',
			amount: loanRecovery,
		});
	}
	const advanceDeduction = flagEnabled(profile.advance_active)
		? moneyOrZero(profile.advance_amount)
		: 0;
	if (advanceDeduction > 0) {
		recoveries.push({
			code: 'advance_deduction',
			label: 'Advance deduction',
			amount: advanceDeduction,
		});
	}
	const otherDeductionsAmount = moneyOrZero(profile.other_deductions);
	if (otherDeductionsAmount > 0) {
		recoveries.push({
			code: 'other_deductions',
			label: 'Other deductions',
			amount: otherDeductionsAmount,
		});
	}
	const recoveriesTotal = round2(
		toNumber(recoveries.reduce((sum, item) => add(sum, item.amount), R(0)))
	);

	const adjustments: PayrollDraftAdjustmentItem[] = (
		input.adjustments ?? []
	).map((item) => ({
		code: item.code,
		label: item.label,
		amount: round2(item.amount),
		adjustment_id: item.adjustment_id ?? null,
		original_slip_id: item.original_slip_id ?? null,
		target_month: item.target_month ?? null,
		reason: item.reason ?? null,
		created_by: item.created_by ?? null,
	}));
	const adjustmentsTotal = round2(
		toNumber(adjustments.reduce((sum, item) => add(sum, item.amount), R(0)))
	);

	// Deputation earnings are the confirmed-hours amount alone (#520):
	// it takes the hourly regular slot so statutory/tax bases treat it
	// exactly like hourly regular pay, with no overtime ever added.
	const monthlyEarnings = isDeputation
		? null
		: payTerms.pay_basis === 'monthly'
			? (effectiveMonthlyPreview.monthly_earnings_prorated ?? 0)
			: null;
	const hourlyRegular = isDeputation
		? deputationAmount
		: payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.regular_amount
			: null;
	const hourlyOvertime = isDeputation
		? 0
		: payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.overtime_amount
			: null;
	const hourlyTotal = isDeputation
		? deputationAmount
		: payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.total_amount
			: null;
	// Office Contract pay is fixed: overtime worked is never added (#518).
	const overtimeAmount = isDeputation
		? 0
		: payTerms.pay_basis === 'monthly'
			? isOfficeContract
				? 0
				: (overtimePreview.totals.overtime_amount ?? 0)
			: hourlyOvertime;

	const previewEarnings = isDeputation
		? (deputationAmount ?? 0)
		: payTerms.pay_basis === 'monthly'
			? (effectiveMonthlyPreview.monthly_earnings_prorated ?? 0)
			: payTerms.pay_basis === 'hourly'
				? (hourlyTotal ?? 0)
				: 0;
	const allowanceTotal = round2(
		toNumber(allowances.reduce((sum, item) => add(sum, item.amount), R(0)))
	);
	const bonus = allowances.find((item) => item.code === 'bonus')?.amount ?? 0;
	// Salary sheet: gross is a whole-rupee total (ROUND(SUM(...), 0)),
	// half-up, while component columns keep their recorded precision.
	const totalEarnings = round0(
		add(
			previewEarnings,
			payTerms.pay_basis === 'monthly' ? (overtimeAmount ?? 0) : 0,
			allowanceTotal,
			adjustmentsTotal
		)
	);

	// PF/ESI wage base (#511): the priced basis earnings, never a
	// silent zero. Hourly agreements price both from regular pay;
	// monthly agreements use prorated Basic+DA when those heads exist,
	// otherwise the prorated Monthly earnings that were actually paid.
	// Unknown monthly components stay blocked by the preview blockers
	// above, so this fallback never prices an unpriced month.
	// Gratuity is not part of this wage base: the statutory stage
	// receives `basic` alone (prorated recorded Basic, ₹0 when no Basic
	// component was priced), so hourly regular pay never invents a
	// Basic for the gratuity provision.
	const pfWagePaidBase = isDeputation
		? (deputationAmount ?? 0)
		: payTerms.pay_basis === 'hourly'
			? (hourlyRegular ?? 0)
			: basicPlusDa > 0
				? basicPlusDa
				: (effectiveMonthlyPreview.monthly_earnings_prorated ?? 0);
	const pfWageFullBase = isDeputation
		? (deputationAmount ?? 0)
		: payTerms.pay_basis === 'hourly'
			? (hourlyRegular ?? 0)
			: basicPlusDaFull > 0
				? basicPlusDaFull
				: (effectiveMonthlyPreview.monthly_earnings_full ?? 0);

	const statutoryOutcome: StatutoryOutcome = input.statutory
		? {
				statutory: {
					pf_employee: round2(input.statutory.pf_employee ?? 0),
					esic_employee: round2(input.statutory.esic_employee ?? 0),
					pt: round2(input.statutory.pt ?? 0),
					mlwf: round2(input.statutory.mlwf ?? 0),
					retention: round2(input.statutory.retention ?? 0),
					lwf: round2(input.statutory.lwf ?? 0),
					pf_employer: round2(input.statutory.pf_employer ?? 0),
					esic_employer: round2(input.statutory.esic_employer ?? 0),
					mlwf_employer: round2(input.statutory.mlwf_employer ?? 0),
					insurance: round2(input.statutory.insurance ?? 0),
					gratuity: round2(input.statutory.gratuity ?? 0),
					pf_admin: round2(input.statutory.pf_admin ?? 0),
					edli: round2(input.statutory.edli ?? 0),
					lwf_employer: round2(input.statutory.lwf_employer ?? 0),
				} satisfies PayrollDraftStatutory,
				blockers: [] as PayrollDraftBlocker[],
				evidence: {
					...statutoryEvidenceOf(profile),
					fingerprint: statutoryEvidenceFingerprint(
						statutoryEvidenceOf(profile)
					),
					pf: null,
					esic: null,
					pt: null,
					lwf: null,
				},
			}
		: calculateStatutory({
				profile,
				month,
				employmentStart: input.employment_start,
				employmentEnd: input.employment_end,
				earningsBase: totalEarnings,
				basicPlusDa: pfWagePaidBase,
				basicPlusDaFull: pfWageFullBase,
				basic,
			});
	blockers.push(...statutoryOutcome.blockers);

	// Taxable bases for the slab engine (#512): every earning in this
	// draft is taxable (Accent records no per-component taxable flag), so
	// the current basis is total earnings on the payment-days basis and
	// the full-cycle basis swaps the prorated monthly earnings for the
	// full month. Hourly drafts project from the current month itself.
	const fullCycleTaxableEarnings = isDeputation
		? totalEarnings
		: payTerms.pay_basis === 'monthly'
			? round2(
					toNumber(
						add(
							effectiveMonthlyPreview.monthly_earnings_full ??
								effectiveMonthlyPreview.monthly_earnings_prorated ??
								0,
							overtimeAmount ?? 0,
							allowanceTotal,
							adjustmentsTotal
						)
					)
				)
			: totalEarnings;
	// Office Contract tax spreading follows the same calendar coverage as
	// its pay (#518); other monthly drafts use the salary-sheet calendar
	// paid-day share.
	const paymentDaysShare = isDeputation
		? null
		: isOfficeContract && officeCoverage !== null
			? div(
					R(officeCoverage.coveredDays),
					R(officeCoverage.daysInMonth)
				).toString()
			: payTerms.pay_basis === 'monthly' &&
				  effectiveMonthlyPreview.days_in_month > 0 &&
				  effectiveMonthlyPreview.calendar_payable_days !== null
				? div(
						R(effectiveMonthlyPreview.calendar_payable_days),
						R(effectiveMonthlyPreview.days_in_month)
					).toString()
				: null;

	const taxOutcome = calculateIncomeTax({
		profile,
		salaryType: input.salary_type ?? null,
		month,
		earningsBase: totalEarnings,
		bonusAmount: bonus,
		currentTaxableEarnings: totalEarnings,
		fullCycleTaxableEarnings,
		paymentDaysShare,
		override: input.incomeTax ?? input.income_tax ?? null,
		evidence: input.incomeTaxEvidence ?? null,
	});
	blockers.push(...taxOutcome.blockers);

	const uniqueBlockers = dedupeBlockers(blockers);
	if (uniqueBlockers.length > 0) {
		return {
			status: 'blocked',
			blockers: uniqueBlockers,
			pay_basis: payTerms.pay_basis,
			pay_terms: payTerms,
			slip: null,
			calculation_snapshot: null,
		};
	}

	const { statutory } = statutoryOutcome;
	const { incomeTax } = taxOutcome;
	const totalDeductions = round2(
		toNumber(
			add(
				statutory.pf_employee,
				statutory.esic_employee,
				statutory.pt,
				statutory.mlwf,
				statutory.retention,
				statutory.lwf,
				incomeTax.tds,
				recoveriesTotal
			)
		)
	);
	const netPay = round2(toNumber(sub(totalEarnings, totalDeductions)));
	const totalEmployerContributions = round2(
		toNumber(
			add(
				statutory.pf_employer,
				statutory.esic_employer,
				statutory.mlwf_employer,
				statutory.insurance,
				statutory.gratuity,
				statutory.pf_admin,
				statutory.edli,
				statutory.lwf_employer ?? 0
			)
		)
	);
	const employerCost = round2(
		toNumber(add(totalEarnings, totalEmployerContributions))
	);

	const incentive =
		allowances.find((item) => item.code === 'incentive')?.amount ?? 0;
	const otherAllowancesColumn = round2(
		toNumber(add(componentOtherAllowances, otherAllowanceAmount))
	);

	// The frozen provenance (#520): exactly the shared stamp shape, from
	// the confirmed evidence this slip priced — immutable once recorded.
	const deputationStamp: PayrollDeputationStamp | null =
		isDeputation &&
		deputation !== null &&
		deputationPricedHours !== null &&
		deputation.report_id !== null &&
		typeof deputation.report_fingerprint === 'string'
			? {
					deployment_id: deputation.deployment_id,
					project_id: deputation.project_id,
					report_id: deputation.report_id,
					report_fingerprint: deputation.report_fingerprint,
					confirmed_hours: deputationPricedHours,
					work_month: month,
				}
			: null;

	const snapshot: PayrollCalculationSnapshot = {
		version: 1,
		month,
		employee_id: input.employee_id,
		// Deputation prices per hour, so its recorded basis is hourly even
		// when the agreement's own Pay Basis reads monthly (#520).
		pay_basis: (isDeputation ? 'hourly' : payTerms.pay_basis) as
			| 'monthly'
			| 'hourly',
		salary_profile: {
			id: input.profile_id ?? null,
			source: input.profile_source ?? null,
			effective_from: dateText(profile.effective_from),
			effective_to: dateText(profile.effective_to),
			salary_type: salaryType,
		},
		pay_terms: payTerms,
		employment: {
			start: effectiveMonthlyPreview.employment.start,
			end: effectiveMonthlyPreview.employment.end,
			clip_start: effectiveMonthlyPreview.employment.clip_start,
			clip_end: effectiveMonthlyPreview.employment.clip_end,
		},
		monthly_preview:
			!isDeputation && payTerms.pay_basis === 'monthly'
				? effectiveMonthlyPreview
				: null,
		overtime_preview: isDeputation ? null : overtimePreview,
		time_evidence: timeEvidenceOf(input.days, fingerprint),
		allowances,
		recoveries,
		statutory,
		statutory_evidence: statutoryOutcome.evidence,
		income_tax: incomeTax,
		adjustments,
		...(deputationStamp ? { deputation: deputationStamp } : {}),
		earnings: {
			monthly_earnings_prorated: monthlyEarnings,
			hourly_regular_amount: hourlyRegular,
			hourly_overtime_amount: hourlyOvertime,
			hourly_total_amount: hourlyTotal,
			overtime_amount: overtimeAmount ?? 0,
			bonus,
			incentive,
			other_allowances: otherAllowancesColumn,
		},
		deductions: {
			pf_employee: statutory.pf_employee,
			esic_employee: statutory.esic_employee,
			pt: statutory.pt,
			mlwf: statutory.mlwf,
			retention: statutory.retention,
			lwf: statutory.lwf,
			tds: incomeTax.tds,
			other_deductions: recoveriesTotal,
			loan_recovery: loanRecovery,
			advance_deduction: advanceDeduction,
			total_deductions: totalDeductions,
		},
		employer_contributions: {
			pf_employer: statutory.pf_employer,
			esic_employer: statutory.esic_employer,
			mlwf_employer: statutory.mlwf_employer,
			insurance: statutory.insurance,
			gratuity: statutory.gratuity,
			pf_admin: statutory.pf_admin,
			edli: statutory.edli,
			total_employer_contributions: totalEmployerContributions,
		},
		totals: {
			gross: totalEarnings,
			total_earnings: totalEarnings,
			total_deductions: totalDeductions,
			net_pay: netPay,
			total_employer_contributions: totalEmployerContributions,
			employer_cost: employerCost,
			adjustment_amount: adjustmentsTotal,
		},
	};

	const plTotal = integerOr(profile.pl_total, 21);
	const plUsed = integerOr(profile.pl_used, 0);
	// Office Contract pay carries no overtime rate: none is ever added.
	// Deputation slips record the agreed hourly wage itself (#520).
	const hourlyRate = isDeputation
		? round2(deputationWage ?? 0)
		: isOfficeContract
			? 0
			: round2(overtimePreview.overtime_hourly_rate ?? 0);
	const slip: PayrollDraftSlip = {
		month,
		employee_id: input.employee_id,
		gross: totalEarnings,
		ctc_used: 0,
		basis_hours: isDeputation
			? (deputationPricedHours ?? 0)
			: payTerms.pay_basis === 'hourly'
				? (overtimePreview.totals.payable_hours ?? 0)
				: 0,
		hourly_rate:
			isDeputation || payTerms.pay_basis === 'hourly' ? hourlyRate : 0,
		logged_hours: isDeputation
			? (deputationPricedHours ?? 0)
			: payTerms.pay_basis === 'hourly'
				? round2(overtimePreview.totals.known_minutes / 60)
				: round2(effectiveMonthlyPreview.project_minutes_known / 60),
		da_used: da,
		da,
		basic,
		basic_plus_da: basicPlusDa,
		hra,
		conveyance,
		call_allowance: callAllowance,
		other_allowances: otherAllowancesColumn,
		bonus,
		incentive,
		ot_rate: hourlyRate,
		total_earnings: totalEarnings,
		pf_employee: statutory.pf_employee,
		esic_employee: statutory.esic_employee,
		pt: statutory.pt,
		mlwf: statutory.mlwf,
		retention: statutory.retention,
		lwf: statutory.lwf,
		tds: incomeTax.tds,
		tds_percentage: incomeTax.tds_percentage,
		adjustment_amount: adjustmentsTotal,
		other_deductions: recoveriesTotal,
		loan_recovery: loanRecovery,
		advance_deduction: advanceDeduction,
		total_deductions: totalDeductions,
		net_pay: netPay,
		pf_employer: statutory.pf_employer,
		esic_employer: statutory.esic_employer,
		mlwf_employer: statutory.mlwf_employer,
		insurance: statutory.insurance,
		gratuity: statutory.gratuity,
		pf_admin: statutory.pf_admin,
		edli: statutory.edli,
		total_employer_contributions: totalEmployerContributions,
		employer_cost: employerCost,
		attendance: {
			standard_working_days: isDeputation
				? 0
				: effectiveMonthlyPreview.total_working_days,
			// Calendar-only office drafts came in with no classified days:
			// covered calendar days are payable, but they were never
			// recorded as present, so no attendance total is invented.
			days_present:
				calendarOnly || isDeputation
					? 0
					: round2(
							(effectiveMonthlyPreview.payable_days ?? 0) -
								effectiveMonthlyPreview.paid_leave_days
						),
			days_absent:
				effectiveMonthlyPreview.absent_days +
				effectiveMonthlyPreview.unpaid_leave_days,
			days_leave: effectiveMonthlyPreview.paid_leave_days,
			weekly_off: 0,
			holidays: 0,
			half_days: effectiveMonthlyPreview.half_days,
			payable_days: isDeputation
				? 0
				: (effectiveMonthlyPreview.payable_days ?? 0),
			lop_days:
				effectiveMonthlyPreview.absent_days +
				effectiveMonthlyPreview.unpaid_leave_days,
			overtime_hours: overtimePreview.totals.overtime_hours ?? 0,
			has_attendance_data: !calendarOnly && !isDeputation,
		},
		full_month: {
			gross:
				payTerms.pay_basis === 'monthly' && !isDeputation
					? round2(
							toNumber(
								add(
									effectiveMonthlyPreview.monthly_earnings_full ?? 0,
									overtimeAmount ?? 0
								)
							)
						)
					: totalEarnings,
			other_allowances: otherAllowancesColumn,
		},
		lop_deduction: 0,
		pl_total: plTotal,
		pl_used: plUsed,
		pl_balance: integerOr(profile.pl_balance, plTotal - plUsed),
		payment_status: 'pending',
		remarks: null,
		calculation_snapshot: snapshot,
	};

	return {
		status: 'ready',
		blockers: [],
		pay_basis: payTerms.pay_basis,
		pay_terms: payTerms,
		slip,
		calculation_snapshot: snapshot,
	};
}

export type PayrollStaleReason =
	| 'missing_snapshot'
	| 'snapshot_version_unsupported'
	| 'agreement_changed'
	| 'terms_changed'
	| 'statutory_changed'
	| 'income_tax_changed'
	| 'adjustments_changed'
	| 'deputation_changed'
	| 'time_changed';

export interface PayrollStaleEmployee {
	employee_id: number;
	employee_name: string | null;
	reason: PayrollStaleReason;
}

export interface PayrollStaleMember {
	employee_id: number;
	name?: string | null;
	profile_id?: number | null;
	profile_source?: string | null;
	/** Roster Salary Type, when the caller carries it (#518). */
	salary_type?: string | null;
	salary_profile?: Record<string, unknown> | null;
	/**
	 * Employment window for the roster member (#518). Office Contract
	 * coverage is decided by these dates, so a moved window stales a
	 * stored office draft even though attendance time does not.
	 */
	employment_start?: string | null;
	employment_end?: string | null;
}

export interface PayrollStaleSlip {
	employee_id: number;
	name?: string | null;
	employee_name?: string | null;
	calculation_snapshot?: unknown;
	payment_status?: string | null;
}

/**
 * Whether a saved slip was priced as office Contract pay (#518), by the
 * same shared predicate generation uses — applied to the snapshot's own
 * recorded Salary Type and Pay Basis. Snapshots without a recorded
 * Salary Type are not office snapshots and keep the prior time rules.
 * The stale loader uses this to skip the classified-time load entirely;
 * the comparator uses it to ignore any time fingerprint.
 */
/**
 * Whether a saved slip was priced as deputation pay (#520), by the same
 * fail-closed stamp presence the payment guards use
 * (`hasDeputationStamp` in `@/lib/payroll-deputation`): any plain-object
 * `deputation` stamp counts, whatever its fields. The stale loader uses
 * this (with the current deployment evidence) to skip the classified-time
 * load entirely for deputation slips.
 */
export function isDeputationSnapshot(slip: PayrollStaleSlip): boolean {
	return hasDeputationStamp(slip.calculation_snapshot);
}

export function isOfficeContractSnapshot(slip: PayrollStaleSlip): boolean {
	const snapshot = parseSnapshot(slip.calculation_snapshot);
	if (!snapshot) return false;
	const savedSalaryProfile = (snapshot.salary_profile ?? {}) as Record<
		string,
		unknown
	>;
	return isOfficeContractPay({
		salaryType: savedSalaryProfile.salary_type,
		payBasis: snapshot.pay_basis,
	});
}

function parseSnapshot(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'string') {
		try {
			const parsed = JSON.parse(value) as unknown;
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function termsEqual(
	left: Record<string, unknown>,
	right: SalaryPayTerms
): boolean {
	const fields = (value: unknown): string[] =>
		Array.isArray(value) ? value.map((entry) => String(entry)).sort() : [];
	return (
		(left.pay_basis ?? null) === right.pay_basis &&
		moneyOrNull(left.monthly_earnings ?? null) ===
			(right.monthly_earnings === null
				? null
				: round2(right.monthly_earnings)) &&
		moneyOrNull(left.hourly_wage ?? null) ===
			(right.hourly_wage === null ? null : round2(right.hourly_wage)) &&
		// Drafts priced with a separate rate require explicit regeneration.
		left.overtime_rate == null &&
		fields(left.conflicting_fields).join(',') ===
			[...right.conflicting_fields].sort().join(',')
	);
}

/**
 * Why one saved slip no longer matches the current agreement/terms,
 * statutory evidence, income-tax evidence, adjustments or time, or null
 * when it is current. Reasons are checked in a fixed priority order:
 * missing snapshot, unsupported version, changed agreement, changed
 * terms, changed statutory evidence, changed income-tax evidence,
 * changed adjustments, changed deputation evidence, changed time. A
 * snapshot without statutory
 * evidence (pre-#511) counts as changed evidence. The tax-evidence,
 * adjustment and time checks run only when their current evidence is
 * supplied (the async loader computes them); without it the pure check
 * still covers the earlier reasons. A paid slip is frozen history and
 * is never stale for adjustments: a pending adjustment for its month
 * simply has no destination there.
 */
export function staleReasonForSlip(input: {
	member: PayrollStaleMember | null;
	slip: PayrollStaleSlip;
	currentTimeFingerprint?: string | null;
	currentIncomeTaxFingerprint?: string | null;
	pendingAdjustmentIds?: readonly number[];
	/**
	 * Current Client Deployment evidence for this employee/month (#520),
	 * when the loader resolved it. `undefined` means not supplied: only a
	 * stamped slip then fails closed, while an unstamped slip keeps the
	 * prior time/office rules. `null` is an explicit successful read that
	 * no deployment covers the month, so an unstamped slip likewise stays
	 * regular; a stamped slip is stale because its deployment is gone.
	 * Any supplied evidence object — confirmed, missing, unconfirmed or
	 * unavailable (a failed read) — stales an unstamped slip.
	 */
	currentDeputation?: PayrollDeputationEvidence | null;
}): PayrollStaleReason | null {
	const snapshot = parseSnapshot(input.slip.calculation_snapshot);
	if (!snapshot || snapshot.version === undefined) {
		return 'missing_snapshot';
	}
	if (snapshot.version !== 1) {
		return 'snapshot_version_unsupported';
	}

	const member = input.member;
	if (member) {
		const savedProfile = (snapshot.salary_profile ?? {}) as Record<
			string,
			unknown
		>;
		const profile = member.salary_profile ?? {};
		if (
			(savedProfile.id ?? null) !== (member.profile_id ?? null) ||
			(savedProfile.source ?? null) !== (member.profile_source ?? null) ||
			(savedProfile.effective_from ?? null) !==
				dateText(profile.effective_from) ||
			(savedProfile.effective_to ?? null) !== dateText(profile.effective_to)
		) {
			return 'agreement_changed';
		}
		// A recorded Salary Type change (e.g. a Contract-to-Payroll
		// conversion on the same agreement) changes the pricing rules
		// even when the Pay Basis amounts happen to stay equal (#518).
		// Snapshots and profiles that do not record a type keep prior
		// behaviour: no comparison is invented for them.
		const savedSalaryType = salaryTypeText(savedProfile.salary_type);
		const currentSalaryType = salaryTypeText(profile.salary_type);
		if (
			savedSalaryType !== null &&
			currentSalaryType !== null &&
			savedSalaryType !== currentSalaryType
		) {
			return 'terms_changed';
		}
		const savedTerms = (snapshot.pay_terms ?? {}) as Record<string, unknown>;
		if (!termsEqual(savedTerms, payTermsOf(profile))) {
			return 'terms_changed';
		}
		const savedEvidence = snapshot.statutory_evidence as
			| Record<string, unknown>
			| undefined;
		if (
			!savedEvidence ||
			typeof savedEvidence.fingerprint !== 'string' ||
			savedEvidence.fingerprint !==
				statutoryEvidenceFingerprint(statutoryEvidenceOf(profile))
		) {
			return 'statutory_changed';
		}
	}

	if (
		input.currentIncomeTaxFingerprint !== undefined &&
		input.currentIncomeTaxFingerprint !== null &&
		input.currentIncomeTaxFingerprint !== ''
	) {
		const incomeTax = (snapshot.income_tax ?? {}) as Record<string, unknown>;
		if (incomeTax.evidence_fingerprint !== input.currentIncomeTaxFingerprint) {
			return 'income_tax_changed';
		}
	}

	if (
		input.pendingAdjustmentIds !== undefined &&
		input.pendingAdjustmentIds.length > 0 &&
		input.slip.payment_status !== 'paid'
	) {
		const pricedIds = new Set(
			(Array.isArray(snapshot.adjustments) ? snapshot.adjustments : [])
				.map((item) =>
					item != null && typeof item === 'object'
						? Number((item as Record<string, unknown>).adjustment_id)
						: NaN
				)
				.filter((id) => Number.isInteger(id) && id > 0)
		);
		if (input.pendingAdjustmentIds.some((id) => !pricedIds.has(id))) {
			return 'adjustments_changed';
		}
	}

	// Deputation provenance (#520): `null` current evidence is an explicit
	// successful read that no deployment covers the month, so an unstamped
	// (regular/office) slip simply stays on its regular rules below —
	// classified time and the employment window decide it exactly as
	// before deputation evidence existed, and omitted context
	// (`undefined`) keeps that prior behaviour too. Any supplied evidence
	// object means a deployment is present now (`confirmed`, `missing`
	// or `unconfirmed`) or the read itself failed (`unavailable`): an
	// unstamped slip was not priced for it and fails closed. A stamped
	// slip is current only while the deployment covering the month still
	// confirms the exact report it froze — same deployment, project,
	// report, fingerprint and hours; missing context, no deployment, a
	// missing/unconfirmed report, an unavailable read or a moved report
	// all fail closed, and classified time decides nothing for it.
	const slipDeputation = isDeputationSnapshot(input.slip);
	let deputationCurrent = false;
	if (slipDeputation) {
		const stamp = deputationOfSnapshot(input.slip.calculation_snapshot);
		const current = input.currentDeputation ?? null;
		if (
			!stamp ||
			!current ||
			current.state !== 'confirmed' ||
			!deputationEvidenceMatchesStamp(current, stamp)
		) {
			return 'deputation_changed';
		}
		deputationCurrent = true;
	} else if (input.currentDeputation) {
		return 'deputation_changed';
	}

	// Office Contract snapshots (#518) are priced from calendar coverage,
	// not classified time: a moved time fingerprint alone never stales
	// them. Their employment window does decide coverage, so a moved
	// window (when the caller supplies it) still reads `time_changed`.
	// Snapshots without a recorded Salary Type keep the prior rule.
	if (!deputationCurrent && isOfficeContractSnapshot(input.slip)) {
		if (member) {
			const employment = (snapshot.employment ?? {}) as Record<string, unknown>;
			const startMoved =
				member.employment_start !== undefined &&
				dateText(member.employment_start ?? null) !==
					dateText(employment.start ?? null);
			const endMoved =
				member.employment_end !== undefined &&
				dateText(member.employment_end ?? null) !==
					dateText(employment.end ?? null);
			if (startMoved || endMoved) {
				return 'time_changed';
			}
		}
	} else if (
		!deputationCurrent &&
		input.currentTimeFingerprint !== undefined &&
		input.currentTimeFingerprint !== null
	) {
		const evidence = (snapshot.time_evidence ?? {}) as Record<string, unknown>;
		if (evidence.fingerprint !== input.currentTimeFingerprint) {
			return 'time_changed';
		}
	}
	return null;
}

/**
 * Every stale slip among `slips`, sorted by employee id. `timeFingerprints`
 * optionally carries current fingerprints keyed by employee id (a Map or a
 * plain record); slips whose employee is not in `members` can still be
 * flagged for a missing/unsupported snapshot.
 */
export function findStalePayrollEmployees(input: {
	members: readonly PayrollStaleMember[];
	slips: readonly PayrollStaleSlip[];
	timeFingerprints?: Map<number, string> | Record<number, string> | null;
	incomeTaxFingerprints?: Map<number, string> | Record<number, string>;
	pendingAdjustmentIdsByEmployee?:
		| Map<number, readonly number[]>
		| Record<number, readonly number[]>
		| null;
	/**
	 * Current deputation evidence keyed by employee id (#520). Presence
	 * of the key (even with a null value) means the evidence was resolved
	 * for that employee; absence means it was not supplied.
	 */
	deputationByEmployee?:
		| Map<number, PayrollDeputationEvidence | null>
		| Record<number, PayrollDeputationEvidence | null>;
}): PayrollStaleEmployee[] {
	const memberById = new Map(
		input.members.map((member) => [Number(member.employee_id), member])
	);
	const fingerprintFor = (
		fingerprints:
			| Map<number, string>
			| Record<number, string>
			| null
			| undefined,
		employeeId: number
	): string | null => {
		if (!fingerprints) return null;
		if (fingerprints instanceof Map) {
			return fingerprints.get(employeeId) ?? null;
		}
		return fingerprints[employeeId] ?? null;
	};
	const deputationFor = (
		employeeId: number
	): PayrollDeputationEvidence | null | undefined => {
		const byEmployee = input.deputationByEmployee;
		if (!byEmployee) return undefined;
		if (byEmployee instanceof Map) {
			return byEmployee.has(employeeId)
				? (byEmployee.get(employeeId) ?? null)
				: undefined;
		}
		return employeeId in byEmployee
			? (byEmployee[employeeId] ?? null)
			: undefined;
	};
	const pendingIdsFor = (employeeId: number): readonly number[] => {
		const pending = input.pendingAdjustmentIdsByEmployee;
		if (!pending) return [];
		if (pending instanceof Map) return pending.get(employeeId) ?? [];
		return pending[employeeId] ?? [];
	};

	const stale: PayrollStaleEmployee[] = [];
	for (const slip of [...input.slips].sort(
		(left, right) => Number(left.employee_id) - Number(right.employee_id)
	)) {
		const employeeId = Number(slip.employee_id);
		const member = memberById.get(employeeId) ?? null;
		const reason = staleReasonForSlip({
			member,
			slip,
			currentTimeFingerprint: fingerprintFor(
				input.timeFingerprints,
				employeeId
			),
			currentIncomeTaxFingerprint: fingerprintFor(
				input.incomeTaxFingerprints,
				employeeId
			),
			pendingAdjustmentIds: pendingIdsFor(employeeId),
			currentDeputation: deputationFor(employeeId),
		});
		if (reason) {
			stale.push({
				employee_id: employeeId,
				employee_name: slip.employee_name ?? slip.name ?? member?.name ?? null,
				reason,
			});
		}
	}
	return stale;
}
