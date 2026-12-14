/**
 * Payroll draft calculation seam (issue #510).
 *
 * This pure core combines the already-approved previews into the amounts a
 * generated Payroll Slip persists, exactly once:
 *
 * - monthly Pay Basis: the prorated earnings from `calculateMonthlyPreview`
 *   (#508) plus the overtime amount from `buildOvertimePreview` (#507/#509);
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
	moneyOrNull,
	moneyOrZero,
	pctOf,
	round2,
	sub,
	toNumber,
} from '@/lib/money';
import { payTermsOf, type SalaryPayTerms } from '@/lib/salary-pay-terms';
import {
	calculateMonthlyPreview,
	type MonthlyEarningComponentInput,
	type MonthlyPayrollPreview,
} from '@/server/payroll-monthly/calculate';
import {
	buildOvertimePreview,
	normalHourlyRate,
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
	/** Classified payroll-time days from `loadPayrollTime` (#505). */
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
		return {
			incomeTax: {
				tds: round2(toNumber(pctOf(input.earningsBase, rate, 0))),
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

	const scheduledDays = monthlyPreview.total_working_days;
	const overtimePreview = buildOvertimePreview({
		scheduledDays,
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
	if (payTerms.pay_basis === null) {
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
	} else if (payTerms.conflicting_fields.length > 0) {
		blockers.push({
			code: 'pay_basis_conflicting',
			message: `The dated Salary Profile records conflicting pay terms (${payTerms.conflicting_fields.join(', ')})`,
			action:
				'Correct the Salary Profile terms so only the chosen Pay Basis amount is recorded.',
		});
	}

	if (payTerms.pay_basis === 'monthly') {
		for (const blocker of monthlyPreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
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
	} else if (payTerms.pay_basis === 'hourly') {
		for (const blocker of overtimePreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
	}

	if (input.employmentInvalid === true && payTerms.pay_basis === 'hourly') {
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
		const component = monthlyPreview.components.find(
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
		monthlyPreview.components.find((candidate) => candidate.code === code)
			?.full_amount ?? 0;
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
	const hasOtherComponent = monthlyPreview.components.some(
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

	const monthlyEarnings =
		payTerms.pay_basis === 'monthly'
			? (monthlyPreview.monthly_earnings_prorated ?? 0)
			: null;
	const hourlyRegular =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.regular_amount
			: null;
	const hourlyOvertime =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.overtime_amount
			: null;
	const hourlyTotal =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.total_amount
			: null;
	const overtimeAmount =
		payTerms.pay_basis === 'monthly'
			? (overtimePreview.totals.overtime_amount ?? 0)
			: hourlyOvertime;

	const previewEarnings =
		payTerms.pay_basis === 'monthly'
			? (monthlyPreview.monthly_earnings_prorated ?? 0)
			: payTerms.pay_basis === 'hourly'
				? (hourlyTotal ?? 0)
				: 0;
	const allowanceTotal = round2(
		toNumber(allowances.reduce((sum, item) => add(sum, item.amount), R(0)))
	);
	const totalEarnings = round2(
		toNumber(
			add(
				previewEarnings,
				payTerms.pay_basis === 'monthly' ? (overtimeAmount ?? 0) : 0,
				allowanceTotal,
				adjustmentsTotal
			)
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
	const pfWagePaidBase =
		payTerms.pay_basis === 'hourly'
			? (hourlyRegular ?? 0)
			: basicPlusDa > 0
				? basicPlusDa
				: (monthlyPreview.monthly_earnings_prorated ?? 0);
	const pfWageFullBase =
		payTerms.pay_basis === 'hourly'
			? (hourlyRegular ?? 0)
			: basicPlusDaFull > 0
				? basicPlusDaFull
				: (monthlyPreview.monthly_earnings_full ?? 0);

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
	const fullCycleTaxableEarnings =
		payTerms.pay_basis === 'monthly'
			? round2(
					toNumber(
						add(
							monthlyPreview.monthly_earnings_full ??
								monthlyPreview.monthly_earnings_prorated ??
								0,
							overtimeAmount ?? 0,
							allowanceTotal,
							adjustmentsTotal
						)
					)
				)
			: totalEarnings;
	const paymentDaysShare =
		payTerms.pay_basis === 'monthly' &&
		monthlyPreview.total_working_days > 0 &&
		monthlyPreview.payable_days !== null
			? div(
					R(monthlyPreview.payable_days),
					R(monthlyPreview.total_working_days)
				).toString()
			: null;

	const taxOutcome = calculateIncomeTax({
		profile,
		salaryType: input.salary_type ?? null,
		month,
		earningsBase: totalEarnings,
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

	const bonus = allowances.find((item) => item.code === 'bonus')?.amount ?? 0;
	const incentive =
		allowances.find((item) => item.code === 'incentive')?.amount ?? 0;
	const otherAllowancesColumn = round2(
		toNumber(add(componentOtherAllowances, otherAllowanceAmount))
	);

	const snapshot: PayrollCalculationSnapshot = {
		version: 1,
		month,
		employee_id: input.employee_id,
		pay_basis: payTerms.pay_basis as 'monthly' | 'hourly',
		salary_profile: {
			id: input.profile_id ?? null,
			source: input.profile_source ?? null,
			effective_from: dateText(profile.effective_from),
			effective_to: dateText(profile.effective_to),
		},
		pay_terms: payTerms,
		employment: {
			start: monthlyPreview.employment.start,
			end: monthlyPreview.employment.end,
			clip_start: monthlyPreview.employment.clip_start,
			clip_end: monthlyPreview.employment.clip_end,
		},
		monthly_preview: payTerms.pay_basis === 'monthly' ? monthlyPreview : null,
		overtime_preview: overtimePreview,
		time_evidence: timeEvidenceOf(input.days, fingerprint),
		allowances,
		recoveries,
		statutory,
		statutory_evidence: statutoryOutcome.evidence,
		income_tax: incomeTax,
		adjustments,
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
	const hourlyRate = round2(normalHourlyRate(payTerms, scheduledDays) ?? 0);
	const slip: PayrollDraftSlip = {
		month,
		employee_id: input.employee_id,
		gross: totalEarnings,
		ctc_used: 0,
		basis_hours:
			payTerms.pay_basis === 'hourly'
				? (overtimePreview.totals.payable_hours ?? 0)
				: 0,
		hourly_rate: payTerms.pay_basis === 'hourly' ? hourlyRate : 0,
		logged_hours:
			payTerms.pay_basis === 'hourly'
				? round2(overtimePreview.totals.known_minutes / 60)
				: round2(monthlyPreview.project_minutes_known / 60),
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
			standard_working_days: monthlyPreview.total_working_days,
			days_present: round2(
				(monthlyPreview.payable_days ?? 0) - monthlyPreview.paid_leave_days
			),
			days_absent:
				monthlyPreview.absent_days + monthlyPreview.unpaid_leave_days,
			days_leave: monthlyPreview.paid_leave_days,
			weekly_off: 0,
			holidays: 0,
			half_days: monthlyPreview.half_days,
			payable_days: monthlyPreview.payable_days ?? 0,
			lop_days: monthlyPreview.absent_days + monthlyPreview.unpaid_leave_days,
			overtime_hours: overtimePreview.totals.overtime_hours ?? 0,
			has_attendance_data: true,
		},
		full_month: {
			gross:
				payTerms.pay_basis === 'monthly'
					? round2(
							toNumber(
								add(
									monthlyPreview.monthly_earnings_full ?? 0,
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
	salary_profile?: Record<string, unknown> | null;
}

export interface PayrollStaleSlip {
	employee_id: number;
	name?: string | null;
	employee_name?: string | null;
	calculation_snapshot?: unknown;
	payment_status?: string | null;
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
 * changed adjustments, changed time. A snapshot without statutory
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

	if (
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
