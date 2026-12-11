import { R } from '@/lib/money';
import type { ExplicitTaxAmount } from './india-income-tax';

/**
 * Pure payroll-period-factor derivation for Accent monthly payroll (#501,
 * ADR-0040). It replaces the caller-invented `remainingSubPeriods` count for
 * `calculateIndiaIncomeTax` with the pinned upstream derivation. It reads no
 * database and knows no slab, company, or Payroll Run state.
 *
 * Source of truth (pinned WSL bench): HRMS
 * `1b2d7e034e0de8e30a9e513541d7741710587ad5`,
 * `hrms/payroll/doctype/payroll_period/payroll_period.py:get_period_factor`,
 * with `get_exact_month_diff` from `hrms/hr/utils.py`. The tax caller is
 * `SalarySlip.calculate_net_pay` in
 * `hrms/payroll/doctype/salary_slip/salary_slip.py`, which stores
 * `get_period_factor(...)[1]` as `remaining_sub_periods`;
 * `calculate_variable_tax` consumes that count. (The benefit caller uses
 * `[0]`, total sub-periods, which this result also reports.)
 *
 * Upstream Monthly formula, ported exactly:
 * - Clipping: `joining` replaces the payroll-period start when it is later;
 *   `relieving` replaces the payroll-period end when it is earlier.
 * - `totalSubPeriods = getExactMonthDiff(payrollPeriodEnd, payrollPeriodStart)`
 *   on the original, unclipped payroll period.
 * - `remainingSubPeriods = getExactMonthDiff(clippedPeriodEnd, slipStart)`.
 * - `getExactMonthDiff(end, start)` is the calendar month difference plus
 *   one when `end.day >= start.day` (so 2026-04-01..2027-03-31 counts 12,
 *   and a 16th-to-15th payroll period also counts 12).
 *
 * Contract limits and deliberate divergences, stated plainly:
 * - Monthly only. Accent payroll is monthly. The known upstream frequencies
 *   (Bimonthly, Fortnightly, Weekly, Daily) are refused with
 *   `unsupported-payroll-frequency`; the upstream day-count branch for them
 *   is not ported and is never approximated as whole months.
 * - No payment-days branch. The upstream tax caller passes the default
 *   `depends_on_payment_days=0`, and no pinned caller passes `1`. A tax row
 *   that depends on payment days is spread by the payment-days share in
 *   `calculateIndiaIncomeTax`, not by this count.
 * - Joining does not change the Monthly remaining count upstream: the
 *   joining-clipped start is computed but the Monthly branch never reads
 *   it, so a mid-period joining still counts from the slip start. The
 *   clipped start is reported as evidence only. A relieving date does
 *   count, through the clipped period end.
 * - The slip period must lie inside the payroll period. Upstream resolves
 *   the payroll period by containment (`get_payroll_period`), so a slip
 *   outside or overlapping the boundary has no payroll period there; this
 *   helper blocks it instead of clipping the slip or returning the raw
 *   factor for an uncontained slip.
 * - Joining evidence is required, as upstream `SalarySlip.validate_dates`
 *   refuses a slip without a joining date. The raw factor's
 *   `getdate(None)` = today behaviour is never reproduced. Joining after
 *   the slip end and relieving before the slip start also block, matching
 *   the upstream validation throws. Joining after relieving blocks as an
 *   empty employment window.
 * - Nothing defaults. Missing or unavailable evidence blocks with named
 *   reasons; an explicit relieving none is the only legitimate absence.
 *
 * Dates are calendar `YYYY-MM-DD` values validated arithmetically; no
 * `Date` object or timezone is involved, so there is no rollover or drift.
 * Not yet wired into the statutory inputs, preview, or generation paths:
 * callers still supply `remainingSubPeriods` there until a later slice
 * consumes this derivation.
 */

type Amount = ReturnType<typeof R>;

/**
 * A fetched calendar date, or the reason it cannot be used. `explicit_none`
 * means the source was read and records no date (the normal relieving case
 * for a current employee); `missing` and `unavailable` never become a date.
 */
export type ExplicitCalendarDateEvidence =
	| Readonly<{ state: 'explicit'; date: string }>
	| Readonly<{ state: 'explicit_none' }>
	| Readonly<{ state: 'missing' }>
	| Readonly<{ state: 'unavailable' }>;

export type PayrollPeriodFactorInput = Readonly<{
	/** Payroll Period start date (the financial-year window upstream), `YYYY-MM-DD`. */
	payrollPeriodStartDate: string;
	/** Payroll Period end date, `YYYY-MM-DD`. */
	payrollPeriodEndDate: string;
	/** Current slip period start date, `YYYY-MM-DD`. */
	slipPeriodStartDate: string;
	/** Current slip period end date, `YYYY-MM-DD`. */
	slipPeriodEndDate: string;
	/** Payroll frequency as recorded upstream; Accent derives Monthly only. */
	payrollFrequency: string;
	/**
	 * Employment start evidence (upstream Employee date of joining). The
	 * caller maps its read employment start here; this helper reads nothing.
	 */
	joiningDate: ExplicitCalendarDateEvidence;
	/** Employment end evidence (upstream Employee relieving date), or explicit none. */
	relievingDate: ExplicitCalendarDateEvidence;
}>;

export type PayrollPeriodFactorBlockerCode =
	| 'missing-payroll-period-start-date'
	| 'invalid-payroll-period-start-date'
	| 'missing-payroll-period-end-date'
	| 'invalid-payroll-period-end-date'
	| 'missing-slip-period-start-date'
	| 'invalid-slip-period-start-date'
	| 'missing-slip-period-end-date'
	| 'invalid-slip-period-end-date'
	| 'missing-payroll-frequency'
	| 'invalid-payroll-frequency'
	| 'unsupported-payroll-frequency'
	| 'missing-joining-date'
	| 'unavailable-joining-date'
	| 'invalid-joining-date'
	| 'missing-relieving-date'
	| 'unavailable-relieving-date'
	| 'invalid-relieving-date'
	| 'payroll-period-end-before-start'
	| 'slip-period-end-before-start'
	| 'slip-period-outside-payroll-period'
	| 'joining-date-after-slip-period-end'
	| 'relieving-date-before-slip-period-start'
	| 'joining-date-after-relieving-date';

export type PayrollPeriodFactorBlocker = Readonly<{
	code: PayrollPeriodFactorBlockerCode;
	field: string;
	message: string;
}>;

export type PayrollPeriodFactorResult =
	| Readonly<{
			kind: 'calculated';
			payrollFrequency: 'Monthly';
			payrollPeriodStartDate: string;
			payrollPeriodEndDate: string;
			slipPeriodStartDate: string;
			slipPeriodEndDate: string;
			joiningDate: string;
			relievingDate: string | null;
			/** Payroll-period start after the upstream joining clip (evidence only). */
			clippedPeriodStartDate: string;
			/** Payroll-period end after the upstream relieving clip. */
			clippedPeriodEndDate: string;
			/** Upstream factor `[0]`: sub-periods in the whole payroll period. */
			totalSubPeriods: Amount;
			/** Upstream factor `[1]`: sub-periods remaining including the current one. */
			remainingSubPeriods: Amount;
			/** The same count as explicit evidence for `calculateIndiaIncomeTax`. */
			remainingSubPeriodsEvidence: ExplicitTaxAmount;
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly PayrollPeriodFactorBlocker[];
	  }>;

// ── Calendar dates (pure arithmetic, no Date/timezone) ─────────────────

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

type CalendarDate = Readonly<{
	text: string;
	year: number;
	month: number;
	day: number;
}>;

function daysInMonth(year: number, month: number): number {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return (
		[31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
	);
}

function parseCalendarDate(value: unknown): CalendarDate | null {
	const match = typeof value === 'string' ? DAY_PATTERN.exec(value) : null;
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
		return null;
	}
	return { text: value as string, year, month, day };
}

function compareCalendar(a: CalendarDate, b: CalendarDate): number {
	return a.year - b.year || a.month - b.month || a.day - b.day;
}

/** Upstream `get_exact_month_diff(end, start)`. */
function getExactMonthDiff(end: CalendarDate, start: CalendarDate): number {
	const diff = (end.year - start.year) * 12 + (end.month - start.month);
	return end.day >= start.day ? diff + 1 : diff;
}

// ── Evidence resolution ────────────────────────────────────────────────

function resolvePlainDate(
	value: unknown,
	field: string,
	missingCode: PayrollPeriodFactorBlockerCode,
	invalidCode: PayrollPeriodFactorBlockerCode,
	label: string,
	blockers: PayrollPeriodFactorBlocker[]
): CalendarDate | null {
	if (value === undefined || value === null || value === '') {
		blockers.push({
			code: missingCode,
			field,
			message: `The ${label} is missing: supply it explicitly, never a default.`,
		});
		return null;
	}
	const parsed = parseCalendarDate(value);
	if (!parsed) {
		blockers.push({
			code: invalidCode,
			field,
			message: `The ${label} "${String(value)}" is not a valid YYYY-MM-DD calendar date.`,
		});
		return null;
	}
	return parsed;
}

type ResolvedExplicitDate =
	| Readonly<{ kind: 'date'; value: CalendarDate }>
	| Readonly<{ kind: 'none' }>
	| Readonly<{ kind: 'blocked' }>;

function resolveExplicitDate(
	evidence: ExplicitCalendarDateEvidence | undefined,
	field: string,
	label: string,
	codes: Readonly<{
		missing: PayrollPeriodFactorBlockerCode;
		unavailable: PayrollPeriodFactorBlockerCode;
		invalid: PayrollPeriodFactorBlockerCode;
	}>,
	blockers: PayrollPeriodFactorBlocker[]
): ResolvedExplicitDate {
	if (!evidence || typeof evidence !== 'object') {
		blockers.push({
			code: codes.missing,
			field,
			message: `The ${label} evidence is missing: supply the fetched date explicitly, never a default.`,
		});
		return { kind: 'blocked' };
	}
	if (evidence.state === 'missing') {
		blockers.push({
			code: codes.missing,
			field,
			message: `The ${label} evidence is missing: supply the fetched date explicitly, never a default.`,
		});
		return { kind: 'blocked' };
	}
	if (evidence.state === 'unavailable') {
		blockers.push({
			code: codes.unavailable,
			field,
			message: `The ${label} is unavailable: resolve the failed read before deriving remaining sub-periods.`,
		});
		return { kind: 'blocked' };
	}
	if (evidence.state === 'explicit_none') return { kind: 'none' };
	if (evidence.state !== 'explicit') {
		throw new Error(`Unsupported ${label} evidence state`);
	}
	const parsed = parseCalendarDate(evidence.date);
	if (!parsed) {
		blockers.push({
			code: codes.invalid,
			field,
			message: `The ${label} "${String(evidence.date)}" is not a valid YYYY-MM-DD calendar date.`,
		});
		return { kind: 'blocked' };
	}
	return { kind: 'date', value: parsed };
}

const UPSTREAM_NON_MONTHLY_FREQUENCIES = new Set([
	'Bimonthly',
	'Fortnightly',
	'Weekly',
	'Daily',
]);

// ── Derivation ─────────────────────────────────────────────────────────

export function derivePayrollPeriodFactor(
	input: PayrollPeriodFactorInput
): PayrollPeriodFactorResult {
	if (!input || typeof input !== 'object') {
		throw new Error('Missing or invalid payroll period factor input');
	}

	const blockers: PayrollPeriodFactorBlocker[] = [];

	const payrollPeriodStart = resolvePlainDate(
		input.payrollPeriodStartDate,
		'payrollPeriodStartDate',
		'missing-payroll-period-start-date',
		'invalid-payroll-period-start-date',
		'payroll period start date',
		blockers
	);
	const payrollPeriodEnd = resolvePlainDate(
		input.payrollPeriodEndDate,
		'payrollPeriodEndDate',
		'missing-payroll-period-end-date',
		'invalid-payroll-period-end-date',
		'payroll period end date',
		blockers
	);
	const slipPeriodStart = resolvePlainDate(
		input.slipPeriodStartDate,
		'slipPeriodStartDate',
		'missing-slip-period-start-date',
		'invalid-slip-period-start-date',
		'slip period start date',
		blockers
	);
	const slipPeriodEnd = resolvePlainDate(
		input.slipPeriodEndDate,
		'slipPeriodEndDate',
		'missing-slip-period-end-date',
		'invalid-slip-period-end-date',
		'slip period end date',
		blockers
	);

	if (
		input.payrollFrequency === undefined ||
		input.payrollFrequency === null ||
		input.payrollFrequency === ''
	) {
		blockers.push({
			code: 'missing-payroll-frequency',
			field: 'payrollFrequency',
			message:
				'The payroll frequency is missing: supply it explicitly, never a default.',
		});
	} else if (typeof input.payrollFrequency !== 'string') {
		blockers.push({
			code: 'invalid-payroll-frequency',
			field: 'payrollFrequency',
			message: `The payroll frequency "${String(input.payrollFrequency)}" is not a recorded upstream payroll frequency.`,
		});
	} else if (UPSTREAM_NON_MONTHLY_FREQUENCIES.has(input.payrollFrequency)) {
		blockers.push({
			code: 'unsupported-payroll-frequency',
			field: 'payrollFrequency',
			message: `Payroll frequency ${input.payrollFrequency} is not derived here: Accent payroll is monthly, and the upstream day-count branch is not ported.`,
		});
	} else if (input.payrollFrequency !== 'Monthly') {
		blockers.push({
			code: 'invalid-payroll-frequency',
			field: 'payrollFrequency',
			message: `The payroll frequency "${input.payrollFrequency}" is not a recorded upstream payroll frequency.`,
		});
	}

	const joining = resolveExplicitDate(
		input.joiningDate,
		'joiningDate',
		'joining date',
		{
			missing: 'missing-joining-date',
			unavailable: 'unavailable-joining-date',
			invalid: 'invalid-joining-date',
		},
		blockers
	);
	if (joining.kind === 'none') {
		blockers.push({
			code: 'missing-joining-date',
			field: 'joiningDate',
			message:
				'No joining date is recorded: upstream refuses a salary slip without a date of joining, so remaining sub-periods cannot be derived.',
		});
	}
	const joiningDate = joining.kind === 'date' ? joining.value : null;

	const relieving = resolveExplicitDate(
		input.relievingDate,
		'relievingDate',
		'relieving date',
		{
			missing: 'missing-relieving-date',
			unavailable: 'unavailable-relieving-date',
			invalid: 'invalid-relieving-date',
		},
		blockers
	);
	const relievingDate = relieving.kind === 'date' ? relieving.value : null;

	if (
		blockers.length > 0 ||
		!payrollPeriodStart ||
		!payrollPeriodEnd ||
		!slipPeriodStart ||
		!slipPeriodEnd ||
		!joiningDate
	) {
		return { kind: 'blocked', blockers };
	}

	if (compareCalendar(payrollPeriodEnd, payrollPeriodStart) < 0) {
		blockers.push({
			code: 'payroll-period-end-before-start',
			field: 'payrollPeriodEndDate',
			message: 'The payroll period end date is before its start date.',
		});
	}
	const slipRangeValid = compareCalendar(slipPeriodEnd, slipPeriodStart) >= 0;
	if (!slipRangeValid) {
		blockers.push({
			code: 'slip-period-end-before-start',
			field: 'slipPeriodEndDate',
			message: 'The slip period end date is before its start date.',
		});
	}
	if (
		compareCalendar(payrollPeriodEnd, payrollPeriodStart) >= 0 &&
		slipRangeValid &&
		(compareCalendar(slipPeriodStart, payrollPeriodStart) < 0 ||
			compareCalendar(slipPeriodEnd, payrollPeriodEnd) > 0)
	) {
		blockers.push({
			code: 'slip-period-outside-payroll-period',
			field: 'slipPeriodStartDate',
			message:
				'The slip period lies outside or overlaps the boundary of the payroll period: upstream resolves the payroll period by containment, so no factor is derived for an uncontained slip.',
		});
	}
	if (compareCalendar(joiningDate, slipPeriodEnd) > 0) {
		blockers.push({
			code: 'joining-date-after-slip-period-end',
			field: 'joiningDate',
			message:
				'The joining date is after the slip period end: upstream refuses a salary slip for an employee joining after the period.',
		});
	}
	if (relievingDate && compareCalendar(relievingDate, slipPeriodStart) < 0) {
		blockers.push({
			code: 'relieving-date-before-slip-period-start',
			field: 'relievingDate',
			message:
				'The relieving date is before the slip period start: upstream refuses a salary slip for an employee who left before the period.',
		});
	}
	if (relievingDate && compareCalendar(joiningDate, relievingDate) > 0) {
		blockers.push({
			code: 'joining-date-after-relieving-date',
			field: 'joiningDate',
			message:
				'The joining date is after the relieving date: the employment window inside this period is empty.',
		});
	}

	if (blockers.length > 0) {
		return { kind: 'blocked', blockers };
	}

	// Upstream clipping: joining moves the period start later, relieving
	// moves the period end earlier. The Monthly remaining count reads only
	// the clipped end; the clipped start is evidence.
	const clippedPeriodStart =
		compareCalendar(joiningDate, payrollPeriodStart) > 0
			? joiningDate
			: payrollPeriodStart;
	const clippedPeriodEnd =
		relievingDate && compareCalendar(relievingDate, payrollPeriodEnd) < 0
			? relievingDate
			: payrollPeriodEnd;

	const totalSubPeriods = getExactMonthDiff(
		payrollPeriodEnd,
		payrollPeriodStart
	);
	const remainingSubPeriods = getExactMonthDiff(
		clippedPeriodEnd,
		slipPeriodStart
	);
	const remaining = R(remainingSubPeriods);

	return {
		kind: 'calculated',
		payrollFrequency: 'Monthly',
		payrollPeriodStartDate: payrollPeriodStart.text,
		payrollPeriodEndDate: payrollPeriodEnd.text,
		slipPeriodStartDate: slipPeriodStart.text,
		slipPeriodEndDate: slipPeriodEnd.text,
		joiningDate: joiningDate.text,
		relievingDate: relievingDate?.text ?? null,
		clippedPeriodStartDate: clippedPeriodStart.text,
		clippedPeriodEndDate: clippedPeriodEnd.text,
		totalSubPeriods: R(totalSubPeriods),
		remainingSubPeriods: remaining,
		remainingSubPeriodsEvidence: {
			state: 'explicit',
			amount: remaining.toString(),
		},
	};
}
