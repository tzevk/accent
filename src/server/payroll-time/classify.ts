/**
 * Pure payroll-time classification — the day rules behind HR time review.
 *
 * Inputs are the Timesheet Report days (`buildDays` in
 * `src/app/reports/timesheet-report/data-source.ts`) plus the month's
 * Effective Daily Entries project minutes per day. The output is one
 * employee/month of day minutes with the source of every day kept explicit:
 *
 * - `project` — Logged Hours exist that day (Historical Daily Activity
 *   Entries plus Work Period slices). Minutes are accepted without review.
 * - `attendance_fallback` — no project time, attendance status supplies
 *   candidate minutes (P = standard day, HD = half day, plus the attendance
 *   overtime column). Candidate minutes are NOT payable until HR confirms.
 * - `missing` — a working day with no project time and no usable attendance
 *   evidence (no row, or a present mark without logged project time in a
 *   project month). Minutes stay `null` — missing time is never zero —
 *   until HR confirms zero (or, when attendance supplies a candidate, the
 *   fallback minutes).
 * - `confirmed_zero` — HR recorded that a missing/fallback day genuinely
 *   has no payable worked minutes.
 * - `attendance_zero` — an authored attendance row says no work happened
 *   (absent or leave status). Zero worked minutes with evidence.
 * - `non_working` / `outside_employment` — calendar or employment window
 *   says the day carries no worked minutes. No review needed.
 *
 * A confirmation records the fingerprint of the inputs it was confirmed
 * against. When any underlying input changes (attendance status, leave
 * fraction, overtime column, weekly-off/holiday flags, project entries,
 * employment window, standard day), the fingerprint no longer matches, the
 * confirmation is reported `stale`, and the day needs review again. Changed
 * inputs therefore invalidate review instead of being silently repriced.
 *
 * Regular/overtime split: minutes up to the fixed eight-hour day are
 * regular, and every minute beyond it is eligible overtime (client salary
 * sheet). Month totals are `null` while any day is blocked — a partial
 * total must never be priced as if it were the month.
 */

import {
	eligibleOvertimeMinutes,
	OVERTIME_SPLIT_MINUTES_PER_DAY,
} from './overtime';
import { createHash } from 'node:crypto';
import { statusKind } from '@/lib/leave-classification';
import type { TsDay } from '@/app/reports/timesheet-report/data-source';

export type PayrollTimeOutcome = 'fallback' | 'zero';

export type PayrollDaySource =
	| 'project'
	| 'attendance_fallback'
	| 'attendance_zero'
	| 'non_working'
	| 'missing'
	| 'confirmed_zero'
	| 'outside_employment';

export type PayrollDayBlockerCode =
	| 'fallback_unconfirmed'
	| 'missing_project_time'
	| 'missing_time';

export interface PayrollTimeProjectEvidence {
	project_code: string;
	project_name: string;
	activity_name: string;
	minutes: number;
}

export interface PayrollTimeConfirmation {
	outcome: PayrollTimeOutcome;
	/** Minutes accepted at confirmation (candidate minutes, or 0 for zero). */
	minutes: number;
	input_fingerprint: string;
	confirmed_by: number;
	confirmed_by_name: string | null;
	confirmed_at: string;
	note: string | null;
}

export interface PayrollTimeDay {
	/** YYYY-MM-DD */
	date: string;
	weekday: string;
	attendance_status: string | null;
	leave_days: number;
	day_type: TsDay['day_type'];
	source: PayrollDaySource;
	/** Accepted worked minutes; null while the day still needs review. */
	minutes: number | null;
	/** Attendance-supplied minutes awaiting (or carrying) confirmation. */
	candidate_minutes: number | null;
	regular_minutes: number | null;
	overtime_minutes: number | null;
	evidence: {
		attendance: {
			status: string | null;
			leave_days: number;
			overtime_minutes: number;
			is_weekly_off: boolean;
			is_holiday: boolean;
			holiday_name: string | null;
		} | null;
		projects: PayrollTimeProjectEvidence[];
		employment_start: string | null;
		employment_end: string | null;
	};
	confirmation: PayrollTimeConfirmation | null;
	confirmation_state: 'none' | 'valid' | 'stale';
	blocker: { code: PayrollDayBlockerCode; message: string } | null;
	input_fingerprint: string;
}

export interface PayrollTimeBlocker {
	date: string | null;
	code: string;
	message: string;
}

export interface PayrollTimeClassification {
	month: string;
	/** Timesheet Report month mode: any project time makes it `project`. */
	mode: 'project' | 'attendance';
	standard_minutes_per_day: number;
	employment: { start: string | null; end: string | null; invalid: boolean };
	days: PayrollTimeDay[];
	blockers: PayrollTimeBlocker[];
	ready: boolean;
	totals: {
		/** Accepted minutes for the whole month; null while blocked. */
		payable_minutes: number | null;
		regular_minutes: number | null;
		overtime_minutes: number | null;
		/** Sum of accepted minutes over resolved days (display only). */
		known_minutes: number;
		by_source: Record<PayrollDaySource, { days: number; minutes: number }>;
	};
}

export interface ClassifyPayrollTimeInput {
	month: string;
	days: TsDay[];
	projectMinutesByDate: Record<string, number>;
	projectEvidenceByDate: Record<string, PayrollTimeProjectEvidence[]>;
	employmentStart: string | null;
	employmentEnd: string | null;
	employmentInvalid?: boolean;
	confirmationsByDate?: Record<string, PayrollTimeConfirmation>;
	standardMinutesPerDay?: number;
}

const DAY_SOURCES: PayrollDaySource[] = [
	'project',
	'attendance_fallback',
	'attendance_zero',
	'non_working',
	'missing',
	'confirmed_zero',
	'outside_employment',
];

function hoursToMinutes(hours: number): number {
	if (!Number.isFinite(hours) || hours <= 0) return 0;
	return Math.round(hours * 60);
}

/**
 * Fingerprint of everything a confirmation was confirmed against. Any
 * change to attendance, calendar flags, project entries, the employment
 * window, or the standard day produces a different fingerprint.
 */
export function payrollDayFingerprint(parts: {
	day: TsDay;
	projectMinutes: number;
	projectEvidence: PayrollTimeProjectEvidence[];
	inEmployment: boolean;
	standardMinutesPerDay: number;
}): string {
	const evidence = [...parts.projectEvidence]
		.map((p) => `${p.project_code}|${p.activity_name}|${p.minutes}`)
		.sort()
		.join(';');
	const payload = JSON.stringify([
		parts.day.date,
		parts.day.status,
		parts.day.leave_days,
		parts.day.overtime_hours,
		parts.day.is_weekly_off,
		parts.day.is_holiday,
		parts.day.holiday_name,
		parts.day.day_type,
		parts.day.hours,
		parts.projectMinutes,
		evidence,
		parts.inEmployment,
		parts.standardMinutesPerDay,
	]);
	return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/** Days HR can confirm with the given outcome in a classified month. */
export function payrollDaysConfirmable(
	day: PayrollTimeDay,
	outcome: PayrollTimeOutcome
): boolean {
	if (day.blocker === null || day.confirmation_state === 'valid') return false;
	if (outcome === 'fallback') {
		return (
			day.candidate_minutes !== null &&
			(day.source === 'attendance_fallback' || day.source === 'missing')
		);
	}
	// Zero: HR records that a missing or fallback day has no payable time.
	return day.source === 'missing' || day.source === 'attendance_fallback';
}

export function classifyPayrollTime(
	input: ClassifyPayrollTimeInput
): PayrollTimeClassification {
	const standardMinutesPerDay = Math.round(
		input.standardMinutesPerDay && input.standardMinutesPerDay > 0
			? input.standardMinutesPerDay
			: 480
	);
	const confirmations = input.confirmationsByDate ?? {};
	const monthHasProject = Object.values(input.projectMinutesByDate).some(
		(minutes) => minutes > 0
	);

	const bySource = Object.fromEntries(
		DAY_SOURCES.map((source) => [source, { days: 0, minutes: 0 }])
	) as PayrollTimeClassification['totals']['by_source'];

	const days: PayrollTimeDay[] = [];
	let knownMinutes = 0;

	for (const day of input.days) {
		const projectMinutes = Math.max(
			0,
			Math.round(input.projectMinutesByDate[day.date] ?? 0)
		);
		const projectEvidence = input.projectEvidenceByDate[day.date] ?? [];
		const inEmployment =
			(input.employmentStart === null || day.date >= input.employmentStart) &&
			(input.employmentEnd === null || day.date <= input.employmentEnd);
		const fingerprint = payrollDayFingerprint({
			day,
			projectMinutes,
			projectEvidence,
			inEmployment,
			standardMinutesPerDay,
		});
		const confirmation = confirmations[day.date] ?? null;
		let confirmationState: PayrollTimeDay['confirmation_state'] = 'none';
		if (confirmation) {
			confirmationState =
				confirmation.input_fingerprint === fingerprint ? 'valid' : 'stale';
		}

		const kind = statusKind(day.status);
		const presentLike = kind === 'present' || kind === 'half_day';
		const authored = day.status !== null && day.status !== '';
		const fallbackCandidate =
			hoursToMinutes(day.hours) + hoursToMinutes(day.overtime_hours);

		let source: PayrollDaySource;
		let minutes: number | null = null;
		let candidateMinutes: number | null = null;
		let blocker: PayrollTimeDay['blocker'] = null;

		if (!inEmployment) {
			source = 'outside_employment';
			minutes = 0;
		} else if (projectMinutes > 0) {
			source = 'project';
			minutes = projectMinutes;
		} else if (day.day_type !== 'working' && !presentLike) {
			// Calendar non-working day with no worked-time claim. A present
			// mark on an off day still goes through fallback/missing below.
			source = 'non_working';
			minutes = 0;
		} else if (!monthHasProject) {
			// Timesheet Report attendance mode for the whole month.
			if (presentLike) {
				source = 'attendance_fallback';
				candidateMinutes = fallbackCandidate;
				blocker = {
					code: 'fallback_unconfirmed',
					message: `${day.date}: attendance fallback time needs HR confirmation before it can be priced`,
				};
			} else if (authored) {
				source = 'attendance_zero';
				minutes = 0;
			} else {
				source = 'missing';
				blocker = {
					code: 'missing_time',
					message: `${day.date}: no project time and no attendance record — time is unavailable, not zero`,
				};
			}
		} else {
			// Project month: attendance alone does not supply payable time.
			if (authored && !presentLike) {
				source = 'attendance_zero';
				minutes = 0;
			} else {
				source = 'missing';
				candidateMinutes = presentLike ? fallbackCandidate : null;
				blocker = presentLike
					? {
							code: 'missing_project_time',
							message: `${day.date}: attendance shows presence but no project time was logged — confirm the fallback minutes or a genuine zero`,
						}
					: {
							code: 'missing_time',
							message: `${day.date}: no project time and no attendance record — time is unavailable, not zero`,
						};
			}
		}

		// Apply a still-valid HR confirmation.
		if (confirmation && confirmationState === 'valid' && blocker !== null) {
			if (
				confirmation.outcome === 'zero' &&
				(source === 'missing' || source === 'attendance_fallback')
			) {
				source = 'confirmed_zero';
				minutes = 0;
				blocker = null;
			} else if (
				confirmation.outcome === 'fallback' &&
				candidateMinutes !== null &&
				confirmation.minutes === candidateMinutes &&
				(source === 'attendance_fallback' || source === 'missing')
			) {
				source = 'attendance_fallback';
				minutes = candidateMinutes;
				blocker = null;
			} else {
				// Fingerprint matches but the outcome no longer fits the day:
				// treat the confirmation as stale rather than pricing from it.
				confirmationState = 'stale';
			}
		}
		if (blocker !== null && confirmationState === 'stale') {
			blocker = {
				...blocker,
				message: `${blocker.message}; a previous confirmation is stale because the underlying inputs changed`,
			};
		}

		if (minutes !== null) knownMinutes += minutes;
		bySource[source].days += 1;
		if (minutes !== null) bySource[source].minutes += minutes;

		days.push({
			date: day.date,
			weekday: day.weekday,
			attendance_status: day.status,
			leave_days: day.leave_days,
			day_type: day.day_type,
			source,
			minutes,
			candidate_minutes: candidateMinutes,
			regular_minutes:
				minutes === null
					? null
					: Math.min(minutes, OVERTIME_SPLIT_MINUTES_PER_DAY),
			overtime_minutes:
				minutes === null ? null : eligibleOvertimeMinutes(minutes),
			evidence: {
				attendance: {
					status: day.status,
					leave_days: day.leave_days,
					overtime_minutes: hoursToMinutes(day.overtime_hours),
					is_weekly_off: day.is_weekly_off,
					is_holiday: day.is_holiday,
					holiday_name: day.holiday_name,
				},
				projects: projectEvidence,
				employment_start: input.employmentStart,
				employment_end: input.employmentEnd,
			},
			confirmation,
			confirmation_state: confirmationState,
			blocker,
			input_fingerprint: fingerprint,
		});
	}

	const blockers: PayrollTimeBlocker[] = [];
	if (input.employmentInvalid) {
		blockers.push({
			date: null,
			code: 'employment_dates_invalid',
			message:
				'Employment dates are invalid or missing, so the employed part of the month cannot be trusted',
		});
	}
	for (const day of days) {
		if (day.blocker) {
			blockers.push({
				date: day.date,
				code: day.blocker.code,
				message: day.blocker.message,
			});
		}
	}

	const ready = blockers.length === 0;
	let regularMinutes: number | null = null;
	let overtimeMinutes: number | null = null;
	if (ready) {
		regularMinutes = 0;
		overtimeMinutes = 0;
		for (const day of days) {
			regularMinutes += day.regular_minutes ?? 0;
			overtimeMinutes += day.overtime_minutes ?? 0;
		}
	}

	return {
		month: input.month,
		mode: monthHasProject ? 'project' : 'attendance',
		standard_minutes_per_day: standardMinutesPerDay,
		employment: {
			start: input.employmentStart,
			end: input.employmentEnd,
			invalid: input.employmentInvalid === true,
		},
		days,
		blockers,
		ready,
		totals: {
			payable_minutes:
				regularMinutes !== null && overtimeMinutes !== null
					? regularMinutes + overtimeMinutes
					: null,
			regular_minutes: regularMinutes,
			overtime_minutes: overtimeMinutes,
			known_minutes: knownMinutes,
			by_source: bySource,
		},
	};
}
