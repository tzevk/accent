/**
 * Monthly earnings preview — pure calculation for an explicit monthly Pay
 * Basis agreement (issue #508).
 *
 * This is the Frappe HR payment-days model applied to Accent inputs
 * (ADR-0039, ADR-0040; it departs from ADR-0010 for monthly-basis previews):
 *
 * - The denominator is the month's total calendar days, following the
 *   client salary sheet's `Days Paid / Total Days` proration rule.
 * - The numerator is payable calendar days inside the clipped employment
 *   window: every employed calendar day counts, except unpaid leave
 *   (`LWP`/`UL`), authored absence (`A`) and the unpaid half of `HD` on
 *   working days. Working-day present (`P`/`OT`), paid leave and the worked
 *   half of `HD` count once from their authored Attendance Record, never
 *   from project minutes. Low Logged Hours alone never reduce monthly
 *   earnings, and no second loss-of-pay deduction is applied to time
 *   already priced elsewhere. Weekly offs and holidays inside employment
 *   are paid days, as on the sheet.
 * - A working day inside employment with no Attendance Record is missing
 *   attendance: it blocks the preview instead of silently counting as a
 *   full payable day or as an absence.
 * - Each recurring earning component is prorated only when it depends on
 *   payment days:
 *   `amount × payable calendar days / days in month`. A partial month
 *   rounds each prorated component half-up to whole rupees like the sheet;
 *   a full month keeps the recorded component amount (to two decimals).
 *   Other components keep their full amount, and the total is the sum of
 *   the rounded components.
 * - Overtime is reported separately and never added here; pricing it is
 *   the hourly/overtime work (#509), so a missing overtime rate does not
 *   block monthly earnings.
 *
 * The function is pure: callers supply the dated profile terms, the
 * explicit earning components, employment dates and one calendar/
 * attendance day per date. `src/server/payroll-monthly/index.ts` loads
 * those inputs; generation (#510) consumes this same output shape.
 */

import {
	R,
	add,
	flagEnabled,
	moneyOrNull,
	round2,
	roundR,
	toNumber,
} from '@/lib/money';
import type { SalaryPayTerms } from '@/lib/salary-pay-terms';

const EARNING_HEADS: ReadonlyArray<{
	code: string;
	label: string;
	field: string;
}> = [
	{ code: 'basic', label: 'Basic', field: 'basic' },
	{ code: 'da', label: 'DA', field: 'da' },
	{ code: 'hra', label: 'HRA', field: 'hra' },
	{ code: 'conveyance', label: 'Conveyance', field: 'conveyance' },
	{ code: 'call_allowance', label: 'Call allowance', field: 'call_allowance' },
	{
		code: 'other_allowances',
		label: 'Other allowances',
		field: 'other_allowances',
	},
];

/**
 * The explicit recurring earning components recorded on one dated profile.
 * Override heads are used only in manual-override mode; otherwise the
 * agreed Monthly earnings amount is the single component. A legacy profile
 * with neither yields no components — the core then blocks the preview
 * instead of inventing an amount from CTC.
 */
export function monthlyEarningComponentsOf(
	profile: Record<string, unknown> | null | undefined
): MonthlyEarningComponentInput[] {
	if (!profile) return [];
	if (flagEnabled(profile.is_manual_override)) {
		// Zero-only heads are DB defaults, not recorded components: an
		// override recorded for TDS% alone (other_allowances 0.00) must
		// not flip the basis to a sole zero head. Positive heads keep
		// pricing as components (and mismatching totals keep blocking);
		// with none recorded, the agreed Monthly earnings stand alone.
		const components = EARNING_HEADS.flatMap((head) => {
			const amount = moneyOrNull(profile[head.field]);
			return amount === null || amount <= 0
				? []
				: [
						{
							code: head.code,
							label: head.label,
							amount,
							depends_on_payment_days: true,
						},
					];
		});
		if (components.length > 0) return components;
	}
	const monthlyEarnings = moneyOrNull(profile.monthly_earnings);
	if (monthlyEarnings === null) return [];
	return [
		{
			code: 'monthly_earnings',
			label: 'Monthly earnings',
			amount: monthlyEarnings,
			depends_on_payment_days: true,
		},
	];
}

/**
 * Basic+DA used by the monthly salary-sheet overtime rate. The sheet
 * prices overtime from the month's prorated Basic+DA components (the
 * `EPFWAGE` on the October 2026 sheet), not the full-month figure. When
 * component heads were not recorded, the combined Basic+DA evidence is
 * prorated by the same calendar paid-day share. A blocked preview keeps
 * the full recorded value so the existing time blocker stays the only
 * named refusal.
 */
export function proratedBasicPlusDaForOvertime(
	preview: MonthlyPayrollPreview,
	fullBasicPlusDa: number | null
): number | null {
	const basic = preview.components.find(
		(component) => component.code === 'basic'
	);
	const da = preview.components.find((component) => component.code === 'da');
	if (basic || da) {
		if (basic?.prorated_amount === null || da?.prorated_amount === null) {
			return fullBasicPlusDa;
		}
		return round2(
			toNumber(add(basic?.prorated_amount ?? 0, da?.prorated_amount ?? 0))
		);
	}
	if (
		fullBasicPlusDa !== null &&
		preview.calendar_payable_days !== null &&
		preview.days_in_month > 0 &&
		preview.calendar_payable_days !== preview.days_in_month
	) {
		return toNumber(
			roundR(
				R(fullBasicPlusDa)
					.times(preview.calendar_payable_days)
					.div(preview.days_in_month)
			)
		);
	}
	return fullBasicPlusDa;
}

export type MonthlyPreviewDayType = 'working' | 'weekly_off' | 'holiday';

export interface MonthlyPreviewDay {
	/** YYYY-MM-DD */
	date: string;
	day_type: MonthlyPreviewDayType;
	/** Authored attendance status (`P`, `HD`, `PL`, `LWP`, …); null = no record. */
	attendance_status: string | null;
	/** Application-authored leave fraction on the day: 0, 0.5 or 1. */
	leave_days: number;
	/** Informational project minutes; never reduces monthly earnings. */
	project_minutes?: number | null;
	/** Informational overtime minutes; priced separately, never added here. */
	overtime_minutes?: number | null;
}

export interface MonthlyEarningComponentInput {
	code: string;
	label: string;
	/** Full-month agreed amount. */
	amount: number | string;
	/** Frappe `depends_on_payment_days`: prorate by payable/total working days. */
	depends_on_payment_days: boolean;
}

export interface MonthlyPreviewBlocker {
	code: string;
	message: string;
	action: string;
}

export interface MonthlyEarningComponentPreview {
	code: string;
	label: string;
	full_amount: number;
	depends_on_payment_days: boolean;
	/** Null while the preview is blocked: a partial total is never priced. */
	prorated_amount: number | null;
}

export interface MonthlyPayrollPreview {
	month: string;
	status: 'ready' | 'blocked';
	blockers: MonthlyPreviewBlocker[];
	pay_basis: SalaryPayTerms['pay_basis'];
	/** Agreed full-month earnings from the dated profile; null when absent. */
	monthly_earnings_full: number | null;
	/** Sum of the prorated components; null while blocked. */
	monthly_earnings_prorated: number | null;
	components: MonthlyEarningComponentPreview[];
	/** Total calendar days in the payroll month (salary-sheet denominator). */
	days_in_month: number;
	/** Payable calendar days from the sheet's `Days Paid` rule; null while blocked. */
	calendar_payable_days: number | null;
	employment: {
		start: string | null;
		end: string | null;
		clip_start: string | null;
		clip_end: string | null;
	};
	total_working_days: number;
	employed_working_days: number;
	/** Null while day evidence is untrusted (missing/invalid attendance). */
	payable_days: number | null;
	paid_leave_days: number;
	unpaid_leave_days: number;
	absent_days: number;
	half_days: number;
	missing_attendance_days: string[];
	worked_non_working_days: number;
	project_minutes_known: number;
	overtime: {
		minutes: number | null;
		included_in_monthly_earnings: false;
	};
}

export interface CalculateMonthlyPreviewInput {
	/** YYYY-MM or YYYY-MM-01. */
	month: string;
	employmentStart: string | null;
	employmentEnd: string | null;
	employmentInvalid?: boolean;
	/** Dated profile terms from `payTermsOf` (#504). */
	payTerms: SalaryPayTerms;
	components: MonthlyEarningComponentInput[];
	days: MonthlyPreviewDay[];
}

const PAID_LEAVE_CODES: Record<string, true> = {
	PL: true,
	CL: true,
	SL: true,
	ML: true,
	EL: true,
	L: true,
};

const UNPAID_LEAVE_CODES: Record<string, true> = {
	LWP: true,
	UL: true,
};

function monthParts(month: string): {
	key: string;
	start: string;
	end: string;
	dates: string[];
} {
	const key = /^\d{4}-\d{2}(-\d{2})?$/.test(month) ? month.slice(0, 7) : '';
	const [, monthText] = key.split('-');
	const monthNumber = Number(monthText);
	if (
		!key ||
		monthNumber < 1 ||
		monthNumber > 12 ||
		(month.length === 10 && month.slice(8) !== '01')
	) {
		throw new RangeError(`month must be a YYYY-MM month: ${month}`);
	}
	const lastDay = new Date(
		Date.UTC(Number(key.slice(0, 4)), monthNumber, 0)
	).getUTCDate();
	const dates = Array.from(
		{ length: lastDay },
		(_, index) => `${key}-${String(index + 1).padStart(2, '0')}`
	);
	return { key, start: dates[0], end: dates[dates.length - 1], dates };
}

function leaveFraction(value: number, fallback: number): number {
	return value === 0.5 || value === 1 ? value : fallback;
}

export function calculateMonthlyPreview(
	input: CalculateMonthlyPreviewInput
): MonthlyPayrollPreview {
	const {
		key,
		start: monthStart,
		end: monthEnd,
		dates: monthDates,
	} = monthParts(input.month);
	const daysInMonth = monthDates.length;
	const blockers: MonthlyPreviewBlocker[] = [];

	const employmentStart = input.employmentStart;
	const employmentEnd = input.employmentEnd;
	const datesInvalid =
		input.employmentInvalid === true ||
		(employmentStart !== null &&
			employmentEnd !== null &&
			employmentStart > employmentEnd);
	if (datesInvalid) {
		blockers.push({
			code: 'employment_dates_invalid',
			message:
				'Employment dates are invalid or missing, so the employed part of the month cannot be trusted',
			action:
				'Correct the joining/leaving dates on the Employee record, then reload the preview.',
		});
	}

	const outsideMonth =
		(employmentStart !== null && employmentStart > monthEnd) ||
		(employmentEnd !== null && employmentEnd < monthStart);
	const clipStart =
		outsideMonth || datesInvalid
			? null
			: employmentStart !== null && employmentStart > monthStart
				? employmentStart
				: monthStart;
	const clipEndDate =
		outsideMonth || datesInvalid
			? null
			: employmentEnd !== null && employmentEnd < monthEnd
				? employmentEnd
				: monthEnd;
	if (outsideMonth && !datesInvalid) {
		blockers.push({
			code: 'outside_employment_month',
			message: 'Employment does not overlap this month',
			action:
				'Choose the month inside the employment window, or correct the joining/leaving dates.',
		});
	}

	const dayByDate = new Map<string, MonthlyPreviewDay>();
	const duplicateDates: string[] = [];
	for (const day of input.days) {
		if (!day.date.startsWith(`${key}-`)) continue;
		if (dayByDate.has(day.date)) duplicateDates.push(day.date);
		dayByDate.set(day.date, day);
	}
	if (duplicateDates.length > 0) {
		blockers.push({
			code: 'duplicate_calendar_day',
			message: `The work calendar repeats ${duplicateDates.join(', ')}`,
			action:
				'Reload the preview; if it persists, report the duplicated calendar day.',
		});
	}
	const absentCalendarDates = monthDates.filter((date) => !dayByDate.has(date));
	if (absentCalendarDates.length > 0) {
		blockers.push({
			code: 'incomplete_work_calendar',
			message: `The work calendar has no day for ${absentCalendarDates.join(', ')}`,
			action:
				'Reload the preview so every day of the month has a calendar entry.',
		});
	}

	let totalWorkingDays = 0;
	let employedWorkingDays = 0;
	let employedCalendarDays = 0;
	let payableDays = 0;
	let paidLeaveDays = 0;
	let unpaidLeaveDays = 0;
	let absentDays = 0;
	let halfDays = 0;
	let workedNonWorkingDays = 0;
	let projectMinutesKnown = 0;
	let overtimeMinutes: number | null = 0;
	const missingAttendanceDays: string[] = [];
	const invalidAttendanceDays: string[] = [];

	for (const day of dayByDate.values()) {
		if (day.day_type === 'working') totalWorkingDays += 1;
		const inClip =
			clipStart !== null &&
			clipEndDate !== null &&
			day.date >= clipStart &&
			day.date <= clipEndDate;
		if (!inClip) continue;
		employedCalendarDays += 1;

		const projectMinutes = day.project_minutes ?? null;
		if (
			projectMinutes !== null &&
			Number.isFinite(projectMinutes) &&
			projectMinutes > 0
		) {
			projectMinutesKnown += Math.round(projectMinutes);
		}
		const dayOvertime = day.overtime_minutes ?? null;
		if (
			dayOvertime !== null &&
			Number.isFinite(dayOvertime) &&
			dayOvertime >= 0
		) {
			overtimeMinutes =
				overtimeMinutes === null
					? null
					: overtimeMinutes + Math.round(dayOvertime);
		} else {
			overtimeMinutes = null;
		}

		const status = (day.attendance_status ?? '').trim().toUpperCase();
		const presentLike = status === 'P' || status === 'OT';

		if (day.day_type !== 'working') {
			if (presentLike || status === 'HD') workedNonWorkingDays += 1;
			continue;
		}
		employedWorkingDays += 1;

		if (status === '') {
			missingAttendanceDays.push(day.date);
		} else if (presentLike) {
			payableDays += 1;
		} else if (status === 'HD') {
			halfDays += 1;
			payableDays += 0.5;
			unpaidLeaveDays += 0.5;
		} else if (status === 'A') {
			absentDays += 1;
		} else if (PAID_LEAVE_CODES[status] === true) {
			const fraction = leaveFraction(day.leave_days, 1);
			paidLeaveDays += fraction;
			payableDays += 1;
		} else if (UNPAID_LEAVE_CODES[status] === true) {
			const fraction = leaveFraction(day.leave_days, 1);
			unpaidLeaveDays += fraction;
			payableDays += 1 - fraction;
		} else {
			invalidAttendanceDays.push(day.date);
		}
	}

	if (totalWorkingDays === 0 && !datesInvalid && !outsideMonth) {
		blockers.push({
			code: 'calendar_no_working_days',
			message: 'The applicable work calendar has no working days this month',
			action: 'Check the weekly-off and holiday calendar for this month.',
		});
	}
	if (missingAttendanceDays.length > 0) {
		blockers.push({
			code: 'missing_attendance',
			message: `No attendance record for ${missingAttendanceDays.join(', ')}`,
			action:
				'Record attendance (or an authored absent/leave status) for the missing days, then reload the preview. Missing attendance is never treated as present or absent.',
		});
	}
	if (invalidAttendanceDays.length > 0) {
		blockers.push({
			code: 'invalid_attendance_status',
			message: `Attendance status needs review for ${invalidAttendanceDays.join(', ')}`,
			action:
				'Correct the attendance status on those days, then reload the preview.',
		});
	}

	const terms = input.payTerms;
	const monthlyFull = terms.monthly_earnings;
	if (terms.conflicting_fields.length > 0) {
		blockers.push({
			code: 'conflicting_pay_terms',
			message: `The dated Salary Profile records conflicting pay terms (${terms.conflicting_fields.join(', ')})`,
			action:
				'Correct the Salary Profile terms so only the chosen Pay Basis amount is recorded.',
		});
	}
	if (terms.pay_basis === null) {
		blockers.push({
			code: 'missing_pay_basis',
			message: 'The dated Salary Profile has no explicit monthly Pay Basis',
			action:
				'Record Monthly earnings (or Hourly wage) on the Salary Profile; payroll never infers pay from CTC.',
		});
	} else if (terms.pay_basis === 'hourly') {
		blockers.push({
			code: 'pay_basis_not_monthly',
			message: 'This agreement is paid by Hourly wage, not Monthly earnings',
			action:
				'Use the hourly preview for this employee; monthly proration does not apply.',
		});
	} else if (monthlyFull === null) {
		blockers.push({
			code: 'missing_monthly_earnings',
			message:
				'The monthly Salary Profile has no explicit Monthly earnings amount',
			action: 'Enter the agreed Monthly earnings on the dated Salary Profile.',
		});
	}

	const seenCodes: Record<string, true> = {};
	const invalidComponentCodes: string[] = [];
	const components: MonthlyEarningComponentPreview[] = [];
	for (const component of input.components) {
		const code = component.code.trim();
		const fullAmount = moneyOrNull(component.amount);
		if (code === '' || seenCodes[code] === true || fullAmount === null) {
			invalidComponentCodes.push(
				component.label || code || 'unnamed component'
			);
			continue;
		}
		seenCodes[code] = true;
		components.push({
			code,
			label: component.label,
			full_amount: fullAmount,
			depends_on_payment_days: component.depends_on_payment_days === true,
			prorated_amount: null,
		});
	}
	if (input.components.length === 0) {
		blockers.push({
			code: 'missing_earning_components',
			message:
				'No explicit earning components are recorded for this monthly agreement',
			action:
				'Record the monthly earning components on the dated Salary Profile.',
		});
	} else if (invalidComponentCodes.length > 0) {
		blockers.push({
			code: 'invalid_earning_components',
			message: `Earning components need review: ${invalidComponentCodes.join(', ')}`,
			action:
				'Correct or remove the named components on the dated Salary Profile.',
		});
	}
	if (
		monthlyFull !== null &&
		components.length > 0 &&
		invalidComponentCodes.length === 0
	) {
		const componentTotal = components.reduce(
			(sum, component) => add(sum, component.full_amount),
			R(0)
		);
		if (round2(toNumber(componentTotal)) !== round2(monthlyFull)) {
			blockers.push({
				code: 'component_total_mismatch',
				message: `Earning components total ${round2(toNumber(componentTotal))}, not the agreed Monthly earnings ${round2(monthlyFull)}`,
				action:
					'Correct the earning components so they total the agreed Monthly earnings.',
			});
		}
	}

	const dayEvidenceTrusted =
		missingAttendanceDays.length === 0 &&
		invalidAttendanceDays.length === 0 &&
		absentCalendarDates.length === 0 &&
		duplicateDates.length === 0 &&
		!datesInvalid &&
		!outsideMonth;
	const ready = blockers.length === 0;
	// Working-day losses (absent days, unpaid leave and the unpaid half of
	// HD) come off the calendar month's paid days. Weekly offs and holidays
	// inside employment stay paid, matching the salary sheet's Days Paid.
	const calendarPayableDays = dayEvidenceTrusted
		? employedCalendarDays - (employedWorkingDays - payableDays)
		: null;

	let monthlyProrated: number | null = null;
	if (ready && calendarPayableDays !== null) {
		let total = R(0);
		const partialCalendar = calendarPayableDays !== daysInMonth;
		for (const component of components) {
			const prorated = component.depends_on_payment_days
				? partialCalendar
					? toNumber(
							roundR(
								R(component.full_amount)
									.times(R(calendarPayableDays))
									.div(R(daysInMonth))
							)
						)
					: round2(component.full_amount)
				: round2(component.full_amount);
			component.prorated_amount = prorated;
			total = add(total, prorated);
		}
		monthlyProrated = round2(toNumber(total));
	}

	return {
		month: `${key}-01`,
		status: ready ? 'ready' : 'blocked',
		blockers,
		pay_basis: terms.pay_basis,
		monthly_earnings_full: monthlyFull === null ? null : round2(monthlyFull),
		monthly_earnings_prorated: monthlyProrated,
		components,
		days_in_month: monthDates.length,
		calendar_payable_days: dayEvidenceTrusted ? calendarPayableDays : null,
		employment: {
			start: employmentStart,
			end: employmentEnd,
			clip_start: clipStart,
			clip_end: clipEndDate,
		},
		total_working_days: totalWorkingDays,
		employed_working_days: employedWorkingDays,
		payable_days: dayEvidenceTrusted ? payableDays : null,
		paid_leave_days: paidLeaveDays,
		unpaid_leave_days: unpaidLeaveDays,
		absent_days: absentDays,
		half_days: halfDays,
		missing_attendance_days: missingAttendanceDays,
		worked_non_working_days: workedNonWorkingDays,
		project_minutes_known: projectMinutesKnown,
		overtime: {
			minutes: overtimeMinutes,
			included_in_monthly_earnings: false,
		},
	};
}
