/**
 * Daily overtime and hourly earnings preview — pure builder over one
 * classified payroll-time month (`classify.ts`) plus the explicit Pay Basis
 * terms on the covering Salary Profile (`salary-pay-terms.ts`).
 *
 * Overtime policy (client salary sheet):
 * - The first 480 minutes (eight hours) of a day are regular time.
 * - Every minute past 480 is eligible overtime. There is no minimum daily
 *   excess: a one-hour overtime day is paid in full.
 * - Monthly agreements price overtime at `2 × (Basic + DA) ÷ (days in
 *   month × 8)` per hour. The month's overtime amount is rounded half-up
 *   to whole rupees, matching the salary sheet's `ROUND(..., 0)`.
 *   Basic + DA is the agreed component evidence on the Salary Profile;
 *   missing evidence blocks overtime pricing by name instead of being
 *   inferred from Monthly earnings.
 * - Hourly agreements keep the explicit Hourly wage for regular minutes
 *   and the same Hourly wage for overtime minutes, each minute exactly
 *   once, rounded per day to paise.
 * - Monthly staff receive overtime on top of day-based earnings.
 * - Unreviewed fallback and missing days keep `minutes: null`: their
 *   regular/overtime amounts stay unpriced (candidate split is shown for
 *   review), month totals stay `null`, and the day's named blocker is
 *   carried into the preview blockers.
 *
 * Money is decimal. Monthly overtime is one month-level calculation from
 * the total eligible minutes, so the month amount matches the salary
 * sheet even though the day rows show paise reference amounts. Hourly
 * month amounts are the sums of the rounded day amounts, so the visible
 * rows add up to the total. The overtime hourly rate itself is returned
 * unrounded.
 */

import { R, moneyOrNull, roundR, toNumber } from '@/lib/money';
import type { SalaryPayBasis, SalaryPayTerms } from '@/lib/salary-pay-terms';
import type { PayrollDaySource, PayrollTimeProjectEvidence } from './classify';

/** Fixed daily split: the first eight hours are regular. */
export const OVERTIME_SPLIT_MINUTES_PER_DAY = 480;

/** Every minute past the fixed daily split is eligible overtime. */
export function eligibleOvertimeMinutes(workedMinutes: number): number {
	return Math.max(0, workedMinutes - OVERTIME_SPLIT_MINUTES_PER_DAY);
}

/** Calendar days in a `YYYY-MM` or `YYYY-MM-DD` payroll month. */
export function daysInMonthOf(month: string): number {
	const match = /^(\d{4})-(\d{2})/.exec(month);
	if (!match) return 0;
	const year = Number(match[1]);
	const monthNumber = Number(match[2]);
	if (monthNumber < 1 || monthNumber > 12) return 0;
	return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

/**
 * Basic + DA evidence for the monthly overtime rate. Prefer the separate
 * Basic and DA component fields when either is recorded; fall back to the
 * stored combined Basic + DA field for legacy profiles.
 */
export function basicPlusDaOf(
	profile: Record<string, unknown> | null | undefined
): number | null {
	if (!profile) return null;
	const basic = moneyOrNull(profile.basic);
	const da = moneyOrNull(profile.da);
	if (basic !== null || da !== null) {
		return toNumber(
			R(basic ?? 0)
				.plus(da ?? 0)
				.toDecimalPlaces(2)
		);
	}
	return moneyOrNull(profile.basic_plus_da);
}

/**
 * The overtime hourly wage, unrounded. Hourly agreements use the explicit
 * Hourly wage. Monthly agreements use the salary-sheet formula
 * `2 × (Basic + DA) ÷ (days in month × 8)`; missing Basic + DA evidence or
 * an unknown month length leaves the rate unavailable instead of guessing.
 */
export function overtimeHourlyRate(
	payTerms: SalaryPayTerms,
	basicPlusDa: number | null | undefined,
	daysInMonth: number | undefined
): number | null {
	if (payTerms.pay_basis === 'hourly') return payTerms.hourly_wage;
	if (payTerms.pay_basis !== 'monthly') return null;
	if (
		basicPlusDa === null ||
		basicPlusDa === undefined ||
		!Number.isFinite(basicPlusDa) ||
		basicPlusDa <= 0 ||
		daysInMonth === undefined ||
		!Number.isFinite(daysInMonth) ||
		daysInMonth <= 0
	) {
		return null;
	}
	return toNumber(R(basicPlusDa).times(2).div(R(daysInMonth).times(8)));
}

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
	/** Accepted worked minutes; null while the day needs review. */
	minutes: number | null;
	regular_minutes: number | null;
	/**
	 * Eligible overtime minutes: zero for a 1–119 minute excess, the
	 * entire excess from 120. Null while the day needs review.
	 */
	overtime_minutes: number | null;
	candidate_minutes: number | null;
	candidate_regular_minutes: number | null;
	/** Eligible overtime in the candidate minutes, for review only. */
	candidate_overtime_minutes: number | null;
	/** True while fallback/missing time still blocks pricing. */
	needs_review: boolean;
	blocker: { code: string; message: string } | null;
	projects: PayrollTimeProjectEvidence[];
	/** Decimal regular hours (`regular_minutes / 60`); null while unreviewed. */
	regular_hours: number | null;
	/** Decimal eligible overtime hours; null while unreviewed. */
	overtime_hours: number | null;
	/** Hourly regular earnings for the day; null on a monthly agreement. */
	regular_amount: number | null;
	/**
	 * Eligible overtime earnings for the day at the overtime hourly rate.
	 * Monthly rows are paise reference amounts; the month total is the
	 * salary-sheet whole-rupee calculation.
	 */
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
	/**
	 * Overtime hourly rate for the month, unrounded. Monthly agreements
	 * use `2 × (Basic + DA) ÷ (days in month × 8)`; hourly agreements use
	 * the explicit Hourly wage. Null when the required evidence is missing.
	 */
	overtime_hourly_rate: number | null;
	/** Basic + DA evidence used by the monthly overtime rate, when recorded. */
	basic_plus_da: number | null;
	days_in_month: number;
	agreement: PayrollOvertimeAgreementInfo | null;
	split_minutes_per_day: typeof OVERTIME_SPLIT_MINUTES_PER_DAY;
	/** No blockers of any kind: time reviewed and every required term present. */
	ready: boolean;
	/** Every day resolved; month minute totals are known. */
	time_ready: boolean;
	days: PayrollOvertimePreviewDay[];
	totals: {
		/** Paid minutes: regular plus eligible overtime. */
		payable_minutes: number | null;
		regular_minutes: number | null;
		/** Eligible overtime minutes. */
		overtime_minutes: number | null;
		/** Every accepted worked minute. */
		known_minutes: number;
		/** Eligible overtime minutes sitting in unreviewed candidate time. */
		candidate_overtime_minutes: number;
		/** Decimal paid hours; null while any day needs review. */
		payable_hours: number | null;
		/** Decimal regular hours; null while any day needs review. */
		regular_hours: number | null;
		/** Decimal eligible overtime hours; null while any day needs review. */
		overtime_hours: number | null;
		/** Hourly regular earnings; null for monthly agreements or blocked time. */
		regular_amount: number | null;
		/** Overtime earnings on top of regular pay; null while unpriced. */
		overtime_amount: number | null;
		/**
		 * Combined hourly earnings (regular + overtime) for generation;
		 * null for monthly agreements or while either part is unpriced.
		 * Monthly overtime stays in `overtime_amount` alone.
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
		overtime: eligibleOvertimeMinutes(minutes),
	};
}

/** `minutes / 60 × ratePerHour`, half-up to paise, as a JSON number. */
function amountForMinutes(minutes: number, ratePerHour: number): number {
	return toNumber(R(ratePerHour).times(minutes).div(60).toDecimalPlaces(2));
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
		amounts
			.reduce((total, amount) => total.plus(amount ?? 0), R(0))
			.toDecimalPlaces(2)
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
	/** Basic + DA evidence for the monthly salary-sheet overtime rate. */
	basic_plus_da?: number | null;
	agreement?: PayrollOvertimeAgreementInfo | null;
	agreementBlocker?: PayrollOvertimeBlocker | null;
	timeBlockers?: readonly PayrollOvertimeBlocker[];
}): PayrollOvertimePreview {
	const { payTerms } = input;
	const daysInMonth = daysInMonthOf(input.month);
	const basicPlusDa = input.basic_plus_da ?? null;
	const overtimeRate = overtimeHourlyRate(payTerms, basicPlusDa, daysInMonth);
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
					: overtimeRate !== null
						? amountForMinutes(resolved.overtime, overtimeRate)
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
				overtimeRate !== null
					? amountForMinutes(candidate.overtime, overtimeRate)
					: null,
			total_amount:
				regularAmount !== null && overtimeAmount !== null
					? toNumber(R(regularAmount).plus(overtimeAmount).toDecimalPlaces(2))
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
	const payableMinutes =
		regularMinutes !== null && overtimeMinutes !== null
			? regularMinutes + overtimeMinutes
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
				action:
					'Correct the Salary Profile so only the chosen Pay Basis amount is recorded',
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
			overtimeRate === null &&
			(knownOvertime > 0 || candidateOvertimeMinutes > 0) &&
			payTerms.pay_basis === 'monthly'
		) {
			blockers.push({
				code: 'overtime_basic_da_missing',
				date: null,
				message:
					'Overtime exists but Basic + DA is not recorded on the Salary Profile, so the salary-sheet overtime rate cannot be derived',
				action:
					'Record the agreed Basic and DA components on the Salary Profile',
			});
		}
	}

	const regularAmount =
		timeReady && payTerms.pay_basis === 'hourly'
			? sumAmounts(days.map((day) => day.regular_amount))
			: null;
	const overtimeAmount =
		!timeReady || overtimeMinutes === null
			? null
			: payTerms.pay_basis === 'monthly'
				? overtimeMinutes === 0
					? 0
					: overtimeRate !== null
						? toNumber(roundR(R(overtimeRate).times(overtimeMinutes).div(60)))
						: null
				: sumAmounts(days.map((day) => day.overtime_amount));
	return {
		month: input.month,
		employee: input.employee ?? null,
		pay_basis: payTerms.pay_basis,
		pay_terms: payTerms,
		overtime_hourly_rate: overtimeRate,
		basic_plus_da: basicPlusDa,
		days_in_month: daysInMonth,
		agreement: input.agreement ?? null,
		split_minutes_per_day: OVERTIME_SPLIT_MINUTES_PER_DAY,
		ready: blockers.length === 0 && timeReady,
		time_ready: timeReady,
		days,
		totals: {
			payable_minutes: payableMinutes,
			regular_minutes: regularMinutes,
			overtime_minutes: overtimeMinutes,
			known_minutes: knownMinutes,
			candidate_overtime_minutes: candidateOvertimeMinutes,
			payable_hours: hoursForMinutes(payableMinutes),
			regular_hours: hoursForMinutes(regularMinutes),
			overtime_hours: hoursForMinutes(overtimeMinutes),
			regular_amount: regularAmount,
			overtime_amount: overtimeAmount,
			total_amount:
				regularAmount !== null && overtimeAmount !== null
					? toNumber(R(regularAmount).plus(overtimeAmount).toDecimalPlaces(2))
					: null,
		},
		blockers,
	};
}
