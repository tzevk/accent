/**
 * Daily overtime preview — pure builder over one classified payroll-time
 * month (`classify.ts`) plus the explicit Pay Basis terms on the covering
 * Salary Profile (`salary-pay-terms.ts`). Issue #507; extended by the
 * hourly earnings preview (#509), which reuses this same split, days and
 * totals instead of duplicating them. Generation (#510) consumes the
 * month `totals` recorded here, so the preview and the slip can never
 * drift into two different hourly formulas.
 *
 * Hourly earnings (#509): regular minutes earn the explicit Hourly wage
 * and overtime minutes the full Overtime rate, each minute exactly once.
 * A confirmed zero prices at zero; unresolved fallback/missing time
 * blocks every month amount (candidate amounts are shown for review
 * only). No payment-days proration and no second absence deduction ever
 * apply to hourly amounts — Payable Hours already are the priced time.
 *
 * Rules (ADR-0040 time portion, issue #503):
 * - Project minutes are already summed per Timesheet day by the loader
 *   (`buildPayrollTimeReview`), across every project on that day.
 * - The split is fixed at 480 minutes (8 hours) for both Pay Bases,
 *   regardless of the Salary Profile's standard daily hours or the
 *   Timesheet Report standard day. The first 480 minutes of a day are
 *   regular time; every minute past 480 is overtime. There is no
 *   two-hour Payable OT gate and no netting across days: a short day
 *   never cancels another day's overtime.
 * - Every overtime minute earns the full agreed Overtime rate. Monthly
 *   staff receive that amount on top of day-based earnings; hourly staff
 *   have overtime minutes priced at the Overtime rate instead of the
 *   Hourly wage. The Overtime rate is required only when overtime exists.
 * - Unreviewed fallback and missing days keep `minutes: null`: their
 *   regular/overtime amounts stay unpriced (candidate split is shown for
 *   review), month totals stay `null`, and the day's named blocker is
 *   carried into the preview blockers.
 *
 * Money is decimal: each day's amount is `minutes / 60 × rate`, rounded
 * half-up to paise; month amounts are the sums of the rounded day amounts,
 * so the visible day rows always add up to the total.
 */

import { R, toNumber } from '@/lib/money';
import type { SalaryPayBasis, SalaryPayTerms } from '@/lib/salary-pay-terms';
import type {
	PayrollDaySource,
	PayrollTimeProjectEvidence,
} from './classify';

/** Fixed daily split: the first eight hours are regular, the rest overtime. */
export const OVERTIME_SPLIT_MINUTES_PER_DAY = 480;

/** One classified day, narrowed to what the overtime split reads. */
export interface OvertimePreviewDayInput {
	date: string;
	source: PayrollDaySource;
	/** Accepted Payable Hours minutes; null while the day needs review. */
	minutes: number | null;
	/** Attendance-supplied minutes awaiting HR confirmation, if any. */
	candidate_minutes: number | null;
	blocker: { code: string; message: string } | null;
	confirmation_state?: 'none' | 'valid' | 'stale';
	evidence?: { projects?: PayrollTimeProjectEvidence[] } | null;
}

export interface PayrollOvertimePreviewDay {
	date: string;
	source: PayrollDaySource;
	/** Accepted minutes; null while the day needs review. */
	minutes: number | null;
	regular_minutes: number | null;
	overtime_minutes: number | null;
	candidate_minutes: number | null;
	candidate_regular_minutes: number | null;
	candidate_overtime_minutes: number | null;
	/** True while fallback/missing time still blocks pricing. */
	needs_review: boolean;
	blocker: { code: string; message: string } | null;
	projects: PayrollTimeProjectEvidence[];
	/** Decimal regular hours (`regular_minutes / 60`); null while unreviewed. */
	regular_hours: number | null;
	/** Decimal overtime hours (`overtime_minutes / 60`); null while unreviewed. */
	overtime_hours: number | null;
	/** Hourly regular earnings for the day; null on a monthly agreement. */
	regular_amount: number | null;
	/** Overtime earnings for the day at the full Overtime rate. */
	overtime_amount: number | null;
	/** Candidate regular value, shown for review but never priced. */
	candidate_regular_amount: number | null;
	/** Candidate overtime value, shown for review but never priced. */
	candidate_overtime_amount: number | null;
	/**
	 * Combined hourly earnings for the day (regular + overtime); null on a
	 * monthly agreement or while either part is unpriced.
	 */
	total_amount: number | null;
}

export interface PayrollOvertimeBlocker {
	code: string;
	date: string | null;
	message: string;
	action: string | null;
}

export interface PayrollOvertimeAgreementInfo {
	state: 'selected' | 'unavailable' | 'ambiguous';
	source: string | null;
	agreement_id: number | null;
	effective_from: string | null;
	effective_to: string | null;
	conflict_ids: number[];
}

export interface PayrollOvertimePreview {
	month: string;
	employee: { id: number; employee_id: string; name: string } | null;
	pay_basis: SalaryPayBasis | null;
	pay_terms: SalaryPayTerms;
	agreement: PayrollOvertimeAgreementInfo | null;
	split_minutes_per_day: typeof OVERTIME_SPLIT_MINUTES_PER_DAY;
	/** No blockers of any kind: time reviewed and every required term present. */
	ready: boolean;
	/** Every day resolved; month minute totals are known. */
	time_ready: boolean;
	days: PayrollOvertimePreviewDay[];
	totals: {
		payable_minutes: number | null;
		regular_minutes: number | null;
		overtime_minutes: number | null;
		known_minutes: number;
		/** Overtime minutes sitting in unreviewed candidate time. */
		candidate_overtime_minutes: number;
		/** Decimal payable hours; null while any day needs review. */
		payable_hours: number | null;
		/** Decimal regular hours; null while any day needs review. */
		regular_hours: number | null;
		/** Decimal overtime hours; null while any day needs review. */
		overtime_hours: number | null;
		/** Hourly regular earnings; null for monthly agreements or blocked time. */
		regular_amount: number | null;
		/** Overtime earnings on top of regular pay; null while unpriced. */
		overtime_amount: number | null;
		/**
		 * Combined hourly earnings (regular + overtime) for generation
		 * (#510); null for monthly agreements or while either part is
		 * unpriced. Monthly overtime stays in `overtime_amount` alone.
		 */
		total_amount: number | null;
	};
	blockers: PayrollOvertimeBlocker[];
}

function splitMinutes(minutes: number): {
	regular: number;
	overtime: number;
} {
	return {
		regular: Math.min(minutes, OVERTIME_SPLIT_MINUTES_PER_DAY),
		overtime: Math.max(0, minutes - OVERTIME_SPLIT_MINUTES_PER_DAY),
	};
}

/** `minutes / 60 × ratePerHour`, half-up to paise, as a JSON number. */
function amountForMinutes(minutes: number, ratePerHour: number): number {
	return toNumber(
		R(ratePerHour).times(minutes).div(60).toDecimalPlaces(2)
	);
}

/** Decimal hours for a minute count, to 4dp; amounts always price minutes. */
function hoursForMinutes(minutes: number | null): number | null {
	return minutes === null
		? null
		: toNumber(R(minutes).div(60).toDecimalPlaces(4));
}

function sumAmounts(amounts: readonly (number | null)[]): number | null {
	if (amounts.some((amount) => amount === null)) return null;
	return toNumber(
		amounts.reduce((total, amount) => total.plus(amount ?? 0), R(0)).toDecimalPlaces(2)
	);
}

/**
 * Build the overtime preview for one classified month.
 *
 * `agreementBlocker` is set by the loader when no single Salary Profile
 * covers the month (missing or ambiguous); term blockers are then moot —
 * there are no agreed terms to name — so only that blocker is reported
 * for terms. `timeBlockers` carries month-level time blockers with no day
 * (for example invalid employment dates) from the classified review.
 */
export function buildOvertimePreview(input: {
	month: string;
	employee?: { id: number; employee_id: string; name: string } | null;
	days: readonly OvertimePreviewDayInput[];
	payTerms: SalaryPayTerms;
	agreement?: PayrollOvertimeAgreementInfo | null;
	agreementBlocker?: PayrollOvertimeBlocker | null;
	timeBlockers?: readonly PayrollOvertimeBlocker[];
}): PayrollOvertimePreview {
	const { payTerms } = input;
	const days: PayrollOvertimePreviewDay[] = [];
	let knownMinutes = 0;
	let candidateOvertimeMinutes = 0;

	for (const day of input.days) {
		const needsReview = day.minutes === null;
		const resolved = day.minutes === null ? null : splitMinutes(day.minutes);
		const candidate =
			day.candidate_minutes === null
				? null
				: splitMinutes(day.candidate_minutes);
		if (day.minutes !== null) knownMinutes += day.minutes;
		if (needsReview && candidate) {
			candidateOvertimeMinutes += candidate.overtime;
		}
		const regularAmount =
			resolved !== null &&
			payTerms.pay_basis === 'hourly' &&
			payTerms.hourly_wage !== null
				? amountForMinutes(resolved.regular, payTerms.hourly_wage)
				: null;
		const overtimeAmount =
			resolved !== null
				? resolved.overtime === 0
					? 0
					: payTerms.overtime_rate !== null
						? amountForMinutes(resolved.overtime, payTerms.overtime_rate)
						: null
				: null;
		days.push({
			date: day.date,
			source: day.source,
			minutes: day.minutes,
			regular_minutes: resolved?.regular ?? null,
			overtime_minutes: resolved?.overtime ?? null,
			candidate_minutes: day.candidate_minutes,
			candidate_regular_minutes: candidate?.regular ?? null,
			candidate_overtime_minutes: candidate?.overtime ?? null,
			needs_review: needsReview,
			blocker: needsReview ? day.blocker : null,
			projects: day.evidence?.projects ?? [],
			regular_hours: hoursForMinutes(resolved?.regular ?? null),
			overtime_hours: hoursForMinutes(resolved?.overtime ?? null),
			regular_amount: regularAmount,
			overtime_amount: overtimeAmount,
			candidate_regular_amount:
				needsReview &&
				candidate !== null &&
				payTerms.pay_basis === 'hourly' &&
				payTerms.hourly_wage !== null
					? amountForMinutes(candidate.regular, payTerms.hourly_wage)
					: null,
			candidate_overtime_amount:
				needsReview &&
				candidate !== null &&
				candidate.overtime > 0 &&
				payTerms.overtime_rate !== null
					? amountForMinutes(candidate.overtime, payTerms.overtime_rate)
					: null,
			total_amount:
				regularAmount !== null && overtimeAmount !== null
					? toNumber(
							R(regularAmount)
								.plus(overtimeAmount)
								.toDecimalPlaces(2)
						)
					: null,
		});
	}

	const timeReady = days.every((day) => !day.needs_review);
	const regularMinutes = timeReady
		? days.reduce((sum, day) => sum + (day.regular_minutes ?? 0), 0)
		: null;
	const overtimeMinutes = timeReady
		? days.reduce((sum, day) => sum + (day.overtime_minutes ?? 0), 0)
		: null;

	const blockers: PayrollOvertimeBlocker[] = [];
	if (input.agreementBlocker) {
		blockers.push(input.agreementBlocker);
	}
	for (const blocker of input.timeBlockers ?? []) {
		blockers.push(blocker);
	}
	for (const day of days) {
		if (day.blocker) {
			blockers.push({
				code: day.blocker.code,
				date: day.date,
				message: day.blocker.message,
				action:
					day.blocker.code === 'fallback_unconfirmed'
						? 'Confirm the fallback minutes or a genuine zero in Payroll Time Review'
						: 'Record the day time or confirm a genuine zero in Payroll Time Review',
			});
		}
	}

	if (!input.agreementBlocker) {
		if (payTerms.conflicting_fields.length > 0) {
			blockers.push({
				code: 'pay_basis_conflicting',
				date: null,
				message: `The Salary Profile records conflicting Pay Basis amounts (${payTerms.conflicting_fields.join(', ')}), so the agreed basis cannot be trusted`,
				action: 'Correct the Salary Profile so only the chosen Pay Basis amount is recorded',
			});
		} else if (payTerms.pay_basis === null) {
			blockers.push({
				code: 'pay_basis_missing',
				date: null,
				message:
					'No Pay Basis is recorded on the Salary Profile, so regular pay cannot be priced from agreed terms',
				action: 'Choose Monthly earnings or Hourly wage on the Salary Profile',
			});
		} else if (
			payTerms.pay_basis === 'monthly' &&
			payTerms.monthly_earnings === null
		) {
			blockers.push({
				code: 'monthly_earnings_missing',
				date: null,
				message:
					'Monthly earnings are missing from the Salary Profile for this monthly agreement',
				action: 'Record the agreed Monthly earnings on the Salary Profile',
			});
		} else if (
			payTerms.pay_basis === 'hourly' &&
			payTerms.hourly_wage === null
		) {
			blockers.push({
				code: 'hourly_wage_missing',
				date: null,
				message:
					'The Hourly wage is missing from the Salary Profile for this hourly agreement',
				action: 'Record the agreed Hourly wage on the Salary Profile',
			});
		}

		const knownOvertime =
			overtimeMinutes ??
			days.reduce((sum, day) => sum + (day.overtime_minutes ?? 0), 0);
		if (
			payTerms.overtime_rate === null &&
			(knownOvertime > 0 || candidateOvertimeMinutes > 0)
		) {
			blockers.push({
				code: 'overtime_rate_missing',
				date: null,
				message:
					'Overtime exists but no Overtime rate is recorded, so overtime cannot be priced',
				action: 'Record the agreed full Overtime rate on the Salary Profile',
			});
		}
	}

	const regularAmount = timeReady && payTerms.pay_basis === 'hourly'
		? sumAmounts(days.map((day) => day.regular_amount))
		: null;
	const overtimeAmount = timeReady
		? sumAmounts(days.map((day) => day.overtime_amount))
		: null;
	return {
		month: input.month,
		employee: input.employee ?? null,
		pay_basis: payTerms.pay_basis,
		pay_terms: payTerms,
		agreement: input.agreement ?? null,
		split_minutes_per_day: OVERTIME_SPLIT_MINUTES_PER_DAY,
		ready: blockers.length === 0 && timeReady,
		time_ready: timeReady,
		days,
		totals: {
			payable_minutes: timeReady ? knownMinutes : null,
			regular_minutes: regularMinutes,
			overtime_minutes: overtimeMinutes,
			known_minutes: knownMinutes,
			candidate_overtime_minutes: candidateOvertimeMinutes,
			payable_hours: hoursForMinutes(
				timeReady ? knownMinutes : null
			),
			regular_hours: hoursForMinutes(regularMinutes),
			overtime_hours: hoursForMinutes(overtimeMinutes),
			regular_amount: regularAmount,
			overtime_amount: overtimeAmount,
			total_amount:
				regularAmount !== null && overtimeAmount !== null
					? toNumber(
							R(regularAmount)
								.plus(overtimeAmount)
								.toDecimalPlaces(2)
						)
					: null,
		},
		blockers,
	};
}
