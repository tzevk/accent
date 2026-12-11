import type Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import {
	hasExplicitPayrollComponentRules,
	PAYROLL_COMPONENT_BOOLEAN_FIELDS,
	type PayrollAgreementResolution,
} from '@/lib/payroll-agreement';
import { add, mul, R, sub } from '@/lib/money';
import { resolvePayrollAgreement } from '@/server/payroll-agreements';
import { readSubmittedTimesheet } from '@/server/timesheets/submissions';
import type { TimesheetSubmission } from '@/server/timesheets/submissions';
import {
	readPayrollCalculationSettings,
	type PayrollCalculationSettingsProvenance,
} from './calculation-settings';
import {
	validatePayrollComponentExpression,
	type PayrollCalculationInput,
	type PayrollComponent,
	type PayrollRoundingMode,
	type SubmittedPayableHours,
} from './component-calculation';

/**
 * Server-side input adapter for the pure Frappe-style component calculation
 * (#501, ADR-0040). It maps reviewed Payroll Agreement evidence, submitted
 * Payable Hours, employment dates, calendar holidays, and leave/attendance
 * evidence into one `PayrollCalculationInput`, or blocks with named review
 * reasons when any required evidence is missing, invalid, or cannot be
 * expressed by the stored Accent model.
 *
 * Nothing here supplies a default: Frappe Payroll Settings values, the system
 * rounding method, component precision, and every payment-day input must be
 * present in the evidence the caller passes in. Frappe reference behaviour is
 * the pinned WSL HRMS `salary_slip.py` payment-day logic
 * (`get_working_days_details`, `get_payment_days`,
 * `calculate_lwp_or_ppl_based_on_leave_application`,
 * `calculate_lwp_ppl_and_absent_days_based_on_attendance`) and the Salary
 * Structure Assignment effective-date rule (`from_date <= actual_start_date`,
 * latest first). Accent calendar/leave rows only enter through the explicit
 * evidence shapes below; their sources are preserved in the result evidence.
 * This is a normalization seam for later preview/draft wiring, not a claim of
 * full Frappe parity. A reviewed component may record a fixed amount or a
 * restricted formula, a condition, payment-day proration, and explicit
 * statistical / exclude-from-total / variable-based-on-taxable-salary /
 * remove-if-zero / round-to-integer flags with a precision from 0 to 6;
 * those fields map onto the calculator input unchanged. A legacy component
 * recording none of them keeps today's mapping (precision 2, every flag
 * false). Hourly agreements name their wage component explicitly;
 * pre-feature hourly terms without that selection stay blocked.
 */

/**
 * Precision for legacy fixed components and the synthesized hourly earning,
 * derived from the agreement amount schema (at most two decimal places).
 * Explicit-rules components carry their own recorded precision instead.
 */
export const PAYROLL_COMPONENT_PRECISION = 2;

const COMPONENT_CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
	'leave_without_pay',
]);
const AGREEMENT_AMOUNT_PATTERN = /^[0-9]{1,10}([.][0-9]{1,2})?$/;
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Frappe Payroll Settings + system rounding, as explicit evidence. The
 * persisted, effective-dated source is `payroll_calculation_settings`
 * (`calculation-settings.ts`); a caller may still supply values directly for
 * tests or previews. Absent or invalid values block instead of falling back
 * to Frappe doctype defaults.
 */
export type PayrollSettingsEvidence = Readonly<{
	payrollBasedOn: 'Leave' | 'Attendance';
	includeHolidaysInTotalWorkingDays: boolean;
	considerMarkedAttendanceOnHolidays: boolean;
	considerUnmarkedAttendanceAs: 'Present' | 'Absent';
	dailyWagesFractionForHalfDay: string;
	rounding: PayrollRoundingMode;
}>;

export type EmploymentEvidence =
	| Readonly<{
			state: 'read';
			joiningDate: string | null;
			hireDate: string | null;
			exitDate: string | null;
	  }>
	| Readonly<{ state: 'unavailable' }>
	| Readonly<{ state: 'not_found' }>;

export type HolidayEvidenceEntry = Readonly<{ date: string; source: string }>;

export type CalendarEvidence =
	| Readonly<{
			state: 'read';
			fullDayHolidays: readonly HolidayEvidenceEntry[];
			halfDayHolidays: readonly HolidayEvidenceEntry[];
	  }>
	| Readonly<{ state: 'unavailable' }>;

export type LeaveDayEvidence = Readonly<{
	date: string;
	kind: 'lwp' | 'ppl';
	/** Required for `ppl`: the paid fraction of the daily salary, as a decimal string. */
	fractionOfDailySalaryPerLeave?: string | null;
	halfDay: boolean;
	includeHoliday: boolean;
	source: string;
}>;

export type AttendanceDayEvidence = Readonly<{
	date: string;
	status: 'Present' | 'Absent' | 'Half Day' | 'On Leave';
	leaveKind?: 'lwp' | 'ppl' | 'paid' | null;
	/** Required for partially paid leave: the paid fraction of the daily salary. */
	fractionOfDailySalaryPerLeave?: string | null;
	/** Required for `lwp`/`ppl` leave: whether the leave type counts holidays. */
	includeHoliday?: boolean | null;
	/** Required for half-day attendance: which half was worked. */
	halfDayStatus?: 'Present' | 'Absent' | null;
	source: string;
}>;

export type PayrollCalculationEvidenceInput = Readonly<{
	employeeId: number;
	/** Payroll month as `YYYY-MM`. */
	month: string;
	agreement: PayrollAgreementResolution;
	submittedTimesheet: TimesheetSubmission;
	employment: EmploymentEvidence;
	calendar: CalendarEvidence;
	settings?: PayrollSettingsEvidence;
	leaveDays?:
		| Readonly<{ state: 'read'; days: readonly LeaveDayEvidence[] }>
		| Readonly<{ state: 'unavailable' }>;
	attendanceDays?:
		| Readonly<{ state: 'read'; days: readonly AttendanceDayEvidence[] }>
		| Readonly<{ state: 'unavailable' }>;
}>;

export type PayrollCalculationBlocker = Readonly<{
	code: string;
	message: string;
	agreementId?: number;
	agreementIds?: readonly number[];
	settingsIds?: readonly number[];
	componentCode?: string;
	date?: string;
	field?: string;
}>;

export type PayrollCalculationEvidenceSummary = Readonly<{
	employeeId: number;
	month: string;
	periodStart: string;
	periodEnd: string;
	agreement: Readonly<{
		kind: PayrollAgreementResolution['kind'];
		agreementId: number | null;
		agreementIds: readonly number[];
		version: number | null;
		legacyProfileId: number | null;
		effectiveFrom: string | null;
		effectiveTo: string | null;
		payBasis: string | null;
		payStream: string | null;
		hourlyWage: string | null;
		hourlyWageComponentCode: string | null;
		reviewedBy: number | null;
		reviewedAt: string | null;
	}>;
	submittedTimesheet: Readonly<{
		state: TimesheetSubmission['kind'];
		submittedPayableHours: SubmittedPayableHours;
		submissionId: string | null;
		revision: string | null;
		payableHours: string | null;
		submittedAtMs: number | null;
	}>;
	employment: Readonly<{
		joiningDate: string | null;
		hireDate: string | null;
		exitDate: string | null;
		employmentStart: string | null;
		employmentStartSource: 'joining_date' | 'hire_date' | null;
		actualStartDate: string | null;
		actualEndDate: string | null;
	}>;
	calendar: Readonly<{
		fullDayHolidays: readonly HolidayEvidenceEntry[];
		halfDayHolidays: readonly HolidayEvidenceEntry[];
	}>;
	settings: PayrollSettingsEvidence | null;
	/** Persisted settings row that supplied `settings`, when one was read. */
	calculationSettings: PayrollCalculationSettingsProvenance | null;
	paymentDays: string | null;
	totalWorkingDays: string | null;
	leaveWithoutPayDays: string | null;
	absentDays: string | null;
	/**
	 * The one precision shared by every mapped component, or null when
	 * components record different precisions (each mapped component still
	 * carries its own). Legacy-only agreements report 2.
	 */
	componentPrecision: number | null;
}>;

export type PayrollCalculationInputResult =
	| Readonly<{
			kind: 'ready';
			input: PayrollCalculationInput;
			evidence: PayrollCalculationEvidenceSummary;
	  }>
	| Readonly<{
			kind: 'blocked';
			reasons: readonly PayrollCalculationBlocker[];
			evidence: PayrollCalculationEvidenceSummary;
	  }>;

// ── calendar day helpers (pure date arithmetic, no timezone) ──────────

function daysInMonth(year: number, month: number): number {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return (
		[31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
	);
}

function isValidDay(value: unknown): value is string {
	if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	return (
		month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
	);
}

function monthBounds(month: string): { start: string; end: string } {
	const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
	if (!match) {
		throw new Error(`Invalid payroll month "${month}" — expected YYYY-MM`);
	}
	const year = Number(match[1]);
	const monthNumber = Number(match[2]);
	return {
		start: `${month}-01`,
		end: `${month}-${String(daysInMonth(year, monthNumber)).padStart(2, '0')}`,
	};
}

function toUtcDay(day: string): number {
	return Date.UTC(
		Number(day.slice(0, 4)),
		Number(day.slice(5, 7)) - 1,
		Number(day.slice(8, 10))
	);
}

function formatUtcDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

function enumerateDays(start: string, end: string): string[] {
	const days: string[] = [];
	for (let time = toUtcDay(start); time <= toUtcDay(end); time += 86_400_000) {
		days.push(formatUtcDay(time));
	}
	return days;
}

function plainDecimal(value: Decimal): string {
	let text = value.toFixed();
	if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
	return text === '-0' ? '0' : text;
}

function parseDecimal(value: unknown): Decimal | null {
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) return null;
	try {
		return R(value);
	} catch {
		return null;
	}
}

// ── settings ──────────────────────────────────────────────────────────

function validateSettings(
	settings: PayrollSettingsEvidence | undefined,
	reasons: PayrollCalculationBlocker[]
): PayrollSettingsEvidence | null {
	if (settings === undefined) {
		reasons.push({
			code: 'payroll_settings_missing',
			message:
				'Frappe payroll settings are not recorded: supply payrollBasedOn, includeHolidaysInTotalWorkingDays, considerMarkedAttendanceOnHolidays, considerUnmarkedAttendanceAs, dailyWagesFractionForHalfDay, and the rounding method explicitly.',
		});
		return null;
	}
	const raw = settings as Record<string, unknown>;
	let valid = true;
	const invalid = (field: string, message: string) => {
		valid = false;
		reasons.push({ code: 'payroll_settings_invalid', message, field });
	};
	if (raw.payrollBasedOn !== 'Leave' && raw.payrollBasedOn !== 'Attendance') {
		invalid(
			'payrollBasedOn',
			'Payroll settings payrollBasedOn must be Leave or Attendance.'
		);
	}
	if (typeof raw.includeHolidaysInTotalWorkingDays !== 'boolean') {
		invalid(
			'includeHolidaysInTotalWorkingDays',
			'Payroll settings includeHolidaysInTotalWorkingDays must be recorded as true or false.'
		);
	}
	if (typeof raw.considerMarkedAttendanceOnHolidays !== 'boolean') {
		invalid(
			'considerMarkedAttendanceOnHolidays',
			'Payroll settings considerMarkedAttendanceOnHolidays must be recorded as true or false.'
		);
	}
	if (
		raw.considerUnmarkedAttendanceAs !== 'Present' &&
		raw.considerUnmarkedAttendanceAs !== 'Absent'
	) {
		invalid(
			'considerUnmarkedAttendanceAs',
			'Payroll settings considerUnmarkedAttendanceAs must be Present or Absent.'
		);
	}
	const fraction = parseDecimal(raw.dailyWagesFractionForHalfDay);
	if (fraction === null || fraction.lt(0) || fraction.gt(1)) {
		invalid(
			'dailyWagesFractionForHalfDay',
			'Payroll settings dailyWagesFractionForHalfDay must be a decimal string between 0 and 1.'
		);
	}
	if (
		raw.rounding !== 'bankers-legacy' &&
		raw.rounding !== 'bankers' &&
		raw.rounding !== 'commercial'
	) {
		invalid(
			'rounding',
			'The Frappe rounding method must be recorded explicitly as bankers-legacy, bankers, or commercial.'
		);
	}
	return valid ? settings : null;
}

// ── employment window ─────────────────────────────────────────────────

type EmploymentWindow = Readonly<{
	joiningDate: string | null;
	hireDate: string | null;
	exitDate: string | null;
	employmentStart: string | null;
	employmentStartSource: 'joining_date' | 'hire_date' | null;
	actualStartDate: string | null;
	actualEndDate: string | null;
}>;

function resolveEmployment(
	employment: EmploymentEvidence,
	periodStart: string,
	periodEnd: string,
	reasons: PayrollCalculationBlocker[]
): EmploymentWindow {
	const base: EmploymentWindow = {
		joiningDate: null,
		hireDate: null,
		exitDate: null,
		employmentStart: null,
		employmentStartSource: null,
		actualStartDate: null,
		actualEndDate: null,
	};
	if (employment.state === 'unavailable') {
		reasons.push({
			code: 'employment_evidence_unavailable',
			message: 'Employment dates could not be read for this Employee.',
		});
		return base;
	}
	if (employment.state === 'not_found') {
		reasons.push({
			code: 'employee_not_found',
			message: 'The Employee record was not found for payroll calculation.',
		});
		return base;
	}
	const { joiningDate, hireDate, exitDate } = employment;
	let invalid = false;
	for (const [field, value] of [
		['joiningDate', joiningDate],
		['hireDate', hireDate],
		['exitDate', exitDate],
	] as const) {
		if (value !== null && !isValidDay(value)) {
			invalid = true;
			reasons.push({
				code: 'employment_dates_invalid',
				message: `Employment date ${field} "${String(value)}" is not a valid calendar date.`,
				field,
			});
		}
	}
	// Accent roster rule, preserved explicitly: joining_date wins and
	// hire_date is only the fallback for a missing joining date. A present
	// but invalid joining date never falls back.
	const employmentStart = joiningDate ?? hireDate;
	const employmentStartSource =
		joiningDate !== null
			? 'joining_date'
			: hireDate !== null
				? 'hire_date'
				: null;
	const resolved: EmploymentWindow = {
		...base,
		joiningDate,
		hireDate,
		exitDate,
		employmentStart,
		employmentStartSource,
	};
	if (invalid) return resolved;
	if (
		employmentStart !== null &&
		exitDate !== null &&
		employmentStart > exitDate
	) {
		reasons.push({
			code: 'employment_dates_invalid',
			message: 'Employment start date is after the exit date.',
		});
		return resolved;
	}
	if (
		(employmentStart !== null && employmentStart > periodEnd) ||
		(exitDate !== null && exitDate < periodStart)
	) {
		reasons.push({
			code: 'employment_outside_period',
			message: `Employment (${employmentStart ?? '?'} to ${exitDate ?? '?'}) does not overlap ${periodStart} to ${periodEnd}.`,
		});
		return resolved;
	}
	// Frappe actual_start_date / actual_end_date: clamp only a boundary that
	// falls strictly inside the period.
	return {
		...resolved,
		actualStartDate:
			employmentStart !== null && employmentStart > periodStart
				? employmentStart
				: periodStart,
		actualEndDate:
			exitDate !== null && exitDate < periodEnd ? exitDate : periodEnd,
	};
}

// ── calendar evidence ─────────────────────────────────────────────────

type CalendarSets = Readonly<{
	fullInPeriod: Set<string>;
	halfInPeriod: Set<string>;
}>;

function validateCalendar(
	calendar: CalendarEvidence,
	periodStart: string,
	periodEnd: string,
	reasons: PayrollCalculationBlocker[]
): CalendarSets | null {
	if (calendar.state === 'unavailable') {
		reasons.push({
			code: 'calendar_evidence_unavailable',
			message: 'Holiday calendar evidence could not be read for this period.',
		});
		return null;
	}
	let valid = true;
	const collect = (entries: readonly HolidayEvidenceEntry[], label: string) => {
		const seen = new Set<string>();
		for (const entry of entries) {
			if (!isValidDay(entry.date)) {
				valid = false;
				reasons.push({
					code: 'calendar_evidence_invalid',
					message: `${label} holiday "${String(entry.date)}" is not a valid calendar date.`,
					date: typeof entry.date === 'string' ? entry.date : undefined,
				});
				continue;
			}
			if (entry.date < periodStart || entry.date > periodEnd) {
				valid = false;
				reasons.push({
					code: 'calendar_evidence_invalid',
					message: `${label} holiday ${entry.date} is outside the payroll period.`,
					date: entry.date,
				});
			}
			if (typeof entry.source !== 'string' || entry.source.trim() === '') {
				valid = false;
				reasons.push({
					code: 'calendar_evidence_invalid',
					message: `${label} holiday ${entry.date} has no recorded source.`,
					date: entry.date,
				});
			}
			if (seen.has(entry.date)) {
				valid = false;
				reasons.push({
					code: 'calendar_evidence_invalid',
					message: `Duplicate ${label} holiday date ${entry.date}.`,
					date: entry.date,
				});
			}
			seen.add(entry.date);
		}
		return seen;
	};
	const fullInPeriod = collect(calendar.fullDayHolidays, 'Full-day');
	const halfInPeriod = collect(calendar.halfDayHolidays, 'Half-day');
	for (const date of halfInPeriod) {
		if (fullInPeriod.has(date)) {
			valid = false;
			reasons.push({
				code: 'calendar_evidence_invalid',
				message: `Holiday ${date} is recorded as both a full-day and a half-day holiday.`,
				date,
			});
		}
	}
	return valid ? { fullInPeriod, halfInPeriod } : null;
}

// ── payment days (Leave-based) ────────────────────────────────────────

function leavePaymentDays(
	leave: PayrollCalculationEvidenceInput['leaveDays'],
	settings: PayrollSettingsEvidence,
	calendar: CalendarSets,
	periodDays: readonly string[],
	actualStart: string,
	actualEnd: string,
	reasons: PayrollCalculationBlocker[]
): Readonly<{ paymentDays: string; leaveWithoutPayDays: string }> | null {
	if (leave === undefined) {
		reasons.push({
			code: 'leave_evidence_missing',
			message: 'Leave evidence was not supplied for Leave-based payment days.',
		});
		return null;
	}
	if (leave.state === 'unavailable') {
		reasons.push({
			code: 'leave_evidence_unavailable',
			message: 'Leave evidence could not be read for this period.',
		});
		return null;
	}
	const dailyFraction = R(settings.dailyWagesFractionForHalfDay);
	const { fullInPeriod, halfInPeriod } = calendar;
	const includeHolidays = settings.includeHolidaysInTotalWorkingDays;
	// Frappe working_days_list: period days minus full holidays when holidays
	// are excluded from total working days; half-day holidays stay in the list.
	const workingList = new Set(
		includeHolidays
			? periodDays
			: periodDays.filter((day) => !fullInPeriod.has(day))
	);
	let valid = true;
	let lwp = R(0);
	const seenLeaveDates = new Set<string>();
	for (const record of leave.days) {
		const where = record.date;
		// A leave record outside the period is malformed evidence, not a zero:
		// refuse it instead of silently dropping the day. Records after the
		// relieving date, and on full holidays excluded from the working list,
		// are outside Frappe's loop and count nothing.
		if (
			!isValidDay(record.date) ||
			record.date < periodDays[0]! ||
			record.date > periodDays[periodDays.length - 1]!
		) {
			valid = false;
			reasons.push({
				code: 'leave_evidence_invalid',
				message: `Leave record on ${String(record.date)} is not a valid date in the payroll period.`,
				date: typeof record.date === 'string' ? record.date : undefined,
			});
			continue;
		}
		// One leave record per day: duplicates would charge the same day twice
		// (or split it inventively), so fail closed in every skip branch below.
		if (seenLeaveDates.has(record.date)) {
			valid = false;
			reasons.push({
				code: 'leave_evidence_invalid',
				message: `Duplicate leave record for ${record.date}.`,
				date: record.date,
			});
			continue;
		}
		seenLeaveDates.add(record.date);
		if (record.date > actualEnd) continue;
		if (!workingList.has(record.date)) continue;
		if (typeof record.source !== 'string' || record.source.trim() === '') {
			valid = false;
			reasons.push({
				code: 'leave_evidence_invalid',
				message: `Leave record on ${where} has no recorded source.`,
				date: where,
			});
		}
		if (record.kind !== 'lwp' && record.kind !== 'ppl') {
			valid = false;
			reasons.push({
				code: 'leave_evidence_invalid',
				message: `Leave record on ${where} has an unsupported kind "${String(record.kind)}".`,
				date: where,
			});
			continue;
		}
		if (
			typeof record.halfDay !== 'boolean' ||
			typeof record.includeHoliday !== 'boolean'
		) {
			valid = false;
			reasons.push({
				code: 'leave_evidence_invalid',
				message: `Leave record on ${where} must record halfDay and includeHoliday explicitly.`,
				date: where,
			});
			continue;
		}
		let equivalent = record.halfDay ? sub(R(1), dailyFraction) : R(1);
		if (record.kind === 'ppl') {
			const fraction = parseDecimal(record.fractionOfDailySalaryPerLeave);
			if (fraction === null || fraction.lt(0) || fraction.gt(1)) {
				valid = false;
				reasons.push({
					code: 'leave_evidence_invalid',
					message: `Partially paid leave on ${where} must record fractionOfDailySalaryPerLeave as a decimal string between 0 and 1.`,
					date: where,
				});
				continue;
			}
			equivalent = mul(equivalent, sub(R(1), fraction));
		}
		if (!record.includeHoliday && fullInPeriod.has(record.date)) continue;
		if (!record.includeHoliday && halfInPeriod.has(record.date)) {
			equivalent = mul(equivalent, R('0.5'));
		}
		lwp = add(lwp, equivalent);
	}
	if (!valid) return null;
	const actualDays = enumerateDays(actualStart, actualEnd);
	const fullInActual = actualDays.filter((day) => fullInPeriod.has(day)).length;
	const halfInActual = includeHolidays
		? 0
		: actualDays.filter((day) => halfInPeriod.has(day)).length;
	const base = sub(
		R(actualDays.length),
		includeHolidays
			? R(0)
			: add(R(fullInActual), mul(R(halfInActual), R('0.5')))
	);
	const payment = base.gt(lwp) ? sub(base, lwp) : R(0);
	return {
		paymentDays: plainDecimal(payment),
		leaveWithoutPayDays: plainDecimal(lwp),
	};
}

// ── payment days (Attendance-based) ───────────────────────────────────

function attendancePaymentDays(
	attendance: PayrollCalculationEvidenceInput['attendanceDays'],
	settings: PayrollSettingsEvidence,
	calendar: CalendarSets,
	periodDays: readonly string[],
	actualStart: string,
	actualEnd: string,
	totalWorkingDaysValue: Decimal,
	reasons: PayrollCalculationBlocker[]
): Readonly<{
	paymentDays: string;
	leaveWithoutPayDays: string;
	absentDays: string;
}> | null {
	if (attendance === undefined) {
		reasons.push({
			code: 'attendance_evidence_missing',
			message:
				'Attendance evidence was not supplied for Attendance-based payment days.',
		});
		return null;
	}
	if (attendance.state === 'unavailable') {
		reasons.push({
			code: 'attendance_evidence_unavailable',
			message: 'Attendance evidence could not be read for this period.',
		});
		return null;
	}
	const periodStart = periodDays[0]!;
	const periodEnd = periodDays[periodDays.length - 1]!;
	const dailyFraction = R(settings.dailyWagesFractionForHalfDay);
	const includeHolidays = settings.includeHolidaysInTotalWorkingDays;
	const considerMarked =
		includeHolidays && settings.considerMarkedAttendanceOnHolidays;
	const { fullInPeriod } = calendar;
	const halfInPeriod = includeHolidays
		? new Set<string>()
		: calendar.halfInPeriod;

	let valid = true;
	const seenDates = new Set<string>();
	for (const record of attendance.days) {
		if (
			!isValidDay(record.date) ||
			record.date < periodStart ||
			record.date > periodEnd
		) {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Attendance record on ${String(record.date)} is not a valid date in the payroll period.`,
				date: typeof record.date === 'string' ? record.date : undefined,
			});
			continue;
		}
		if (seenDates.has(record.date)) {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Duplicate attendance record for ${record.date}.`,
				date: record.date,
			});
		}
		seenDates.add(record.date);
		if (typeof record.source !== 'string' || record.source.trim() === '') {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Attendance record on ${record.date} has no recorded source.`,
				date: record.date,
			});
		}
		if (
			record.status !== 'Present' &&
			record.status !== 'Absent' &&
			record.status !== 'Half Day' &&
			record.status !== 'On Leave'
		) {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Attendance record on ${record.date} has an unsupported status "${String(record.status)}".`,
				date: record.date,
			});
		}
		if (
			record.status === 'Half Day' &&
			record.halfDayStatus !== 'Present' &&
			record.halfDayStatus !== 'Absent'
		) {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Half-day attendance on ${record.date} must record which half was worked.`,
				date: record.date,
			});
		}
		if (
			record.leaveKind !== undefined &&
			record.leaveKind !== null &&
			record.leaveKind !== 'lwp' &&
			record.leaveKind !== 'ppl' &&
			record.leaveKind !== 'paid'
		) {
			valid = false;
			reasons.push({
				code: 'attendance_evidence_invalid',
				message: `Attendance record on ${record.date} has an unsupported leave kind.`,
				date: record.date,
			});
		}
		if (record.leaveKind === 'lwp' || record.leaveKind === 'ppl') {
			if (typeof record.includeHoliday !== 'boolean') {
				valid = false;
				reasons.push({
					code: 'attendance_evidence_invalid',
					message: `Leave attendance on ${record.date} must record includeHoliday explicitly.`,
					date: record.date,
				});
			}
			if (record.leaveKind === 'ppl') {
				const fraction = parseDecimal(record.fractionOfDailySalaryPerLeave);
				if (fraction === null || fraction.lt(0) || fraction.gt(1)) {
					valid = false;
					reasons.push({
						code: 'attendance_evidence_invalid',
						message: `Partially paid leave on ${record.date} must record fractionOfDailySalaryPerLeave as a decimal string between 0 and 1.`,
						date: record.date,
					});
				}
			}
		}
	}
	if (!valid) return null;

	let lwp = R(0);
	let absent = R(0);
	for (const record of attendance.days) {
		// Frappe reads attendance from the period start to the actual end.
		if (record.date > actualEnd) continue;
		const leaveKind = record.leaveKind ?? null;
		if (
			(record.status === 'Half Day' || record.status === 'On Leave') &&
			leaveKind === 'paid'
		) {
			continue;
		}
		if (!considerMarked && fullInPeriod.has(record.date)) {
			if (record.status === 'Absent' || record.status === 'Half Day') continue;
			if (
				(leaveKind === 'lwp' || leaveKind === 'ppl') &&
				record.includeHoliday === false
			) {
				continue;
			}
		}
		const dayFraction = halfInPeriod.has(record.date) ? R('0.5') : R(1);
		if (
			record.status === 'Half Day' &&
			(leaveKind === 'lwp' || leaveKind === 'ppl')
		) {
			let equivalent = sub(R(1), dailyFraction);
			if (leaveKind === 'ppl') {
				equivalent = mul(
					equivalent,
					sub(R(1), R(record.fractionOfDailySalaryPerLeave!))
				);
			}
			lwp = add(lwp, equivalent);
		} else if (
			record.status === 'On Leave' &&
			(leaveKind === 'lwp' || leaveKind === 'ppl')
		) {
			let equivalent = R(1);
			if (leaveKind === 'ppl') {
				equivalent = mul(
					equivalent,
					sub(R(1), R(record.fractionOfDailySalaryPerLeave!))
				);
			}
			lwp = add(lwp, mul(equivalent, dayFraction));
		} else if (record.status === 'Absent') {
			absent = add(absent, dayFraction);
		}
	}

	const halfAbsentCount = attendance.days.filter(
		(record) =>
			record.date >= actualStart &&
			record.date <= actualEnd &&
			record.status === 'Half Day' &&
			record.halfDayStatus === 'Absent' &&
			(considerMarked || !fullInPeriod.has(record.date))
	).length;
	const halfAbsentDays = mul(R(halfAbsentCount), dailyFraction);

	let unmarkedDays = R(0);
	if (settings.considerUnmarkedAttendanceAs === 'Absent') {
		let outsideDays = R(0);
		for (const day of periodDays) {
			if (day >= actualStart && day <= actualEnd) continue;
			if (includeHolidays) outsideDays = add(outsideDays, R(1));
			else if (halfInPeriod.has(day)) outsideDays = add(outsideDays, R('0.5'));
			else if (!fullInPeriod.has(day)) outsideDays = add(outsideDays, R(1));
		}
		const inActual = attendance.days.filter(
			(record) => record.date >= actualStart && record.date <= actualEnd
		);
		const markedCount = inActual.filter(
			(record) => !fullInPeriod.has(record.date)
		).length;
		const halfMarkedCount = inActual.filter((record) =>
			halfInPeriod.has(record.date)
		).length;
		const markedDays = sub(R(markedCount), mul(R(halfMarkedCount), R('0.5')));
		const fullInActual = periodDays.filter(
			(day) => day >= actualStart && day <= actualEnd && fullInPeriod.has(day)
		).length;
		unmarkedDays = sub(
			sub(sub(totalWorkingDaysValue, outsideDays), markedDays),
			includeHolidays ? R(fullInActual) : R(0)
		);
		if (unmarkedDays.lt(0)) {
			reasons.push({
				code: 'attendance_evidence_invalid',
				message:
					'Marked attendance days exceed total working days, so unmarked days cannot be derived.',
			});
			return null;
		}
	}

	const actualDayList = enumerateDays(actualStart, actualEnd);
	const fullInActual = actualDayList.filter((day) =>
		fullInPeriod.has(day)
	).length;
	const halfInActual = actualDayList.filter((day) =>
		halfInPeriod.has(day)
	).length;
	const base = sub(
		R(actualDayList.length),
		includeHolidays
			? R(0)
			: add(R(fullInActual), mul(R(halfInActual), R('0.5')))
	);
	let payment = R(0);
	if (base.gt(lwp)) {
		payment = sub(
			sub(sub(base, lwp), absent),
			add(unmarkedDays, halfAbsentDays)
		);
	}
	if (payment.lt(0)) {
		reasons.push({
			code: 'payment_days_invalid',
			message: 'Attendance deductions exceed payment days for this period.',
		});
		return null;
	}
	return {
		paymentDays: plainDecimal(payment),
		leaveWithoutPayDays: plainDecimal(lwp),
		absentDays: plainDecimal(add(add(absent, unmarkedDays), halfAbsentDays)),
	};
}

// ── submitted Payable Hours mapping ───────────────────────────────────

function mapSubmittedTimesheet(submitted: TimesheetSubmission): {
	evidence: PayrollCalculationEvidenceSummary['submittedTimesheet'];
	hours: SubmittedPayableHours;
} {
	if (submitted.kind === 'submitted') {
		const hours: SubmittedPayableHours = {
			state: 'submitted',
			hours: submitted.submission.payable_hours,
		};
		return {
			hours,
			evidence: {
				state: 'submitted',
				submittedPayableHours: hours,
				submissionId: submitted.submission.id,
				revision: submitted.submission.revision,
				payableHours: submitted.submission.payable_hours,
				submittedAtMs: submitted.submission.submitted_at_ms,
			},
		};
	}
	const hours: SubmittedPayableHours =
		submitted.kind === 'missing'
			? { state: 'missing' }
			: { state: 'unavailable' };
	return {
		hours,
		evidence: {
			state: submitted.kind,
			submittedPayableHours: hours,
			submissionId: null,
			revision: null,
			payableHours: null,
			submittedAtMs: null,
		},
	};
}

// ── agreement mapping ─────────────────────────────────────────────────

type AgreementMapping = Readonly<{
	evidence: PayrollCalculationEvidenceSummary['agreement'];
	pay: PayrollCalculationInput['pay'] | null;
	components: PayrollCalculationInput['components'];
}>;

function mapAgreement(
	agreement: PayrollAgreementResolution,
	submitted: TimesheetSubmission,
	reasons: PayrollCalculationBlocker[]
): AgreementMapping {
	const emptyEvidence: PayrollCalculationEvidenceSummary['agreement'] = {
		kind: agreement.kind,
		agreementId: null,
		agreementIds: [],
		version: null,
		legacyProfileId: null,
		effectiveFrom: null,
		effectiveTo: null,
		payBasis: null,
		payStream: null,
		hourlyWage: null,
		hourlyWageComponentCode: null,
		reviewedBy: null,
		reviewedAt: null,
	};
	if (agreement.kind === 'missing') {
		reasons.push({ code: 'agreement_missing', message: agreement.message });
		return { evidence: emptyEvidence, pay: null, components: {} };
	}
	if (agreement.kind === 'unreviewed') {
		reasons.push({
			code: 'agreement_unreviewed',
			message: agreement.message,
			agreementId: agreement.agreementId,
		});
		return {
			evidence: { ...emptyEvidence, agreementId: agreement.agreementId },
			pay: null,
			components: {},
		};
	}
	if (agreement.kind === 'ambiguous') {
		reasons.push({
			code: 'agreement_ambiguous',
			message: agreement.message,
			agreementIds: agreement.agreementIds,
		});
		return {
			evidence: { ...emptyEvidence, agreementIds: agreement.agreementIds },
			pay: null,
			components: {},
		};
	}
	if (agreement.kind === 'unavailable') {
		reasons.push({ code: 'agreement_unavailable', message: agreement.message });
		return { evidence: emptyEvidence, pay: null, components: {} };
	}

	const row = agreement.agreement;
	const { terms } = row;
	// Runtime defense for evidence predating the selection: a reviewed
	// resolution typed with complete terms should always carry a code, but a
	// directly supplied legacy object may not. Preserve what was recorded.
	const storedHourlyWageComponentCode: unknown =
		terms.payBasis === 'hourly'
			? (terms as { hourlyWageComponentCode?: unknown }).hourlyWageComponentCode
			: null;
	const evidence: PayrollCalculationEvidenceSummary['agreement'] = {
		kind: 'reviewed',
		agreementId: row.id,
		agreementIds: [],
		version: row.version,
		legacyProfileId: row.legacyProfileId,
		effectiveFrom: row.effectiveFrom,
		effectiveTo: row.effectiveTo,
		payBasis: terms.payBasis,
		payStream: terms.payStream,
		hourlyWage: terms.payBasis === 'hourly' ? terms.hourlyWage : null,
		hourlyWageComponentCode:
			typeof storedHourlyWageComponentCode === 'string' &&
			storedHourlyWageComponentCode !== ''
				? storedHourlyWageComponentCode
				: null,
		reviewedBy: row.reviewedBy,
		reviewedAt: row.reviewedAt,
	};

	const earnings: PayrollComponent[] = [];
	const deductions: PayrollComponent[] = [];
	const employerContributions: PayrollComponent[] = [];
	const seen = new Set<string>();
	for (const component of terms.components) {
		const { code } = component;
		if (!COMPONENT_CODE_PATTERN.test(code)) {
			reasons.push({
				code: 'component_code_invalid',
				message: `Component code "${code}" is not a valid calculation code.`,
				componentCode: code,
			});
			continue;
		}
		if (RESERVED_CODES.has(code)) {
			reasons.push({
				code: 'component_code_reserved',
				message: `Component code ${code} is reserved for a slip field and cannot be an agreement component.`,
				componentCode: code,
			});
			continue;
		}
		if (seen.has(code)) {
			reasons.push({
				code: 'component_code_duplicate',
				message: `Component code ${code} appears more than once in the reviewed agreement.`,
				componentCode: code,
			});
			continue;
		}
		seen.add(code);
		// Explicit-rules components must state precision and every flag; the
		// calculator contract defines no default for either, so a directly
		// supplied resolution that omits one blocks instead of inventing it.
		// A purely legacy component keeps today's derived mapping below.
		const explicit = hasExplicitPayrollComponentRules(component);
		let precision = PAYROLL_COMPONENT_PRECISION;
		let statistical = false;
		let excludeFromTotal = false;
		let removeIfZero = false;
		let roundToInteger = false;
		if (explicit) {
			let explicitValid = true;
			if (component.precision === undefined) {
				explicitValid = false;
				reasons.push({
					code: 'component_precision_missing',
					message: `Component ${code} records calculation rules without a precision. Record precision from 0 to 6 before pricing.`,
					componentCode: code,
					field: 'precision',
				});
			} else if (
				!Number.isInteger(component.precision) ||
				component.precision < 0 ||
				component.precision > 6
			) {
				explicitValid = false;
				reasons.push({
					code: 'component_precision_invalid',
					message: `Component ${code} precision must be a whole number from 0 to 6.`,
					componentCode: code,
					field: 'precision',
				});
			} else {
				precision = component.precision;
			}
			for (const field of PAYROLL_COMPONENT_BOOLEAN_FIELDS) {
				if (component[field] === undefined) {
					explicitValid = false;
					reasons.push({
						code: 'component_flag_missing',
						message: `Component ${code} records calculation rules without ${field}. Record every flag explicitly before pricing.`,
						componentCode: code,
						field,
					});
				}
			}
			if (!explicitValid) continue;
			statistical = component.statistical ?? false;
			excludeFromTotal = component.excludeFromTotal ?? false;
			removeIfZero = component.removeIfZero ?? false;
			roundToInteger = component.roundToInteger ?? false;
		}
		const amountKind = component.amountKind ?? 'fixed';
		const knownReferences = [
			...terms.components.map(({ code: referenced }) => referenced),
			...(typeof storedHourlyWageComponentCode === 'string'
				? [storedHourlyWageComponentCode]
				: []),
		];
		let amount: PayrollComponent['amount'];
		if (amountKind === 'formula') {
			if (component.amount !== undefined) {
				reasons.push({
					code: 'component_amount_invalid',
					message: `Component ${code} records both a formula and a fixed amount. Record only the formula.`,
					componentCode: code,
					field: 'amount',
				});
				continue;
			}
			if (
				typeof component.formula !== 'string' ||
				component.formula.trim() === ''
			) {
				reasons.push({
					code: 'component_formula_missing',
					message: `Component ${code} is a formula component without a formula. Record the formula before pricing.`,
					componentCode: code,
					field: 'formula',
				});
				continue;
			}
			try {
				validatePayrollComponentExpression({
					code,
					expression: component.formula,
					mode: 'formula',
					references: knownReferences,
				});
			} catch (error) {
				reasons.push({
					code: 'component_formula_invalid',
					message:
						error instanceof Error
							? error.message
							: `The formula for component ${code} is not supported.`,
					componentCode: code,
					field: 'formula',
				});
				continue;
			}
			amount = { kind: 'formula', expression: component.formula };
		} else {
			if (component.formula !== undefined) {
				reasons.push({
					code: 'component_formula_invalid',
					message: `Component ${code} is a fixed component that records a formula. Record either the amount or the formula.`,
					componentCode: code,
					field: 'formula',
				});
				continue;
			}
			if (component.amount === undefined) {
				reasons.push({
					code: 'component_amount_missing',
					message: `Component ${code} is a fixed component without an amount. Record the amount before pricing.`,
					componentCode: code,
					field: 'amount',
				});
				continue;
			}
			if (!AGREEMENT_AMOUNT_PATTERN.test(component.amount)) {
				reasons.push({
					code: 'component_amount_invalid',
					message: `Component ${code} amount "${component.amount}" is not a recorded agreement amount.`,
					componentCode: code,
				});
				continue;
			}
			amount = { kind: 'fixed', value: component.amount };
		}
		if (component.condition !== undefined) {
			if (component.condition.trim() === '') {
				reasons.push({
					code: 'component_condition_invalid',
					message: `Component ${code} records an empty condition. Record a condition or leave it out.`,
					componentCode: code,
					field: 'condition',
				});
				continue;
			}
			try {
				validatePayrollComponentExpression({
					code,
					expression: component.condition,
					mode: 'condition',
					references: knownReferences,
				});
			} catch (error) {
				reasons.push({
					code: 'component_condition_invalid',
					message:
						error instanceof Error
							? error.message
							: `The condition for component ${code} is not supported.`,
					componentCode: code,
					field: 'condition',
				});
				continue;
			}
		}
		const mapped: PayrollComponent = {
			code,
			amount,
			dependsOnPaymentDays: component.proration === 'payment_days',
			excludeFromTotal,
			statistical,
			removeIfZero,
			roundToInteger,
			precision,
			...(component.condition !== undefined
				? { condition: component.condition }
				: {}),
			...(component.variableBasedOnTaxableSalary !== undefined
				? {
						variableBasedOnTaxableSalary:
							component.variableBasedOnTaxableSalary,
					}
				: {}),
		};
		if (component.kind === 'earning') earnings.push(mapped);
		else if (component.kind === 'deduction') deductions.push(mapped);
		else if (component.kind === 'employer_contribution')
			employerContributions.push(mapped);
		else {
			reasons.push({
				code: 'component_kind_invalid',
				message: `Component ${code} has an unsupported kind "${String(component.kind)}".`,
				componentCode: code,
			});
		}
	}

	if (terms.payBasis === 'monthly') {
		if (earnings.length === 0) {
			reasons.push({
				code: 'monthly_earning_missing',
				message:
					'A monthly agreement must record at least one earning component.',
			});
		}
		return {
			evidence,
			pay: { kind: 'monthly' },
			components: { earnings, deductions, employerContributions },
		};
	}

	// Hourly: the reviewed agreement names the earning component its Agreed
	// Hourly Wage prices. That selection synthesizes one hourly-kind earning
	// (fixed, never payment-days prorated: submitted Payable Hours already
	// price the period) after the stored fixed components, in stored order.
	// Pre-feature terms without the selection stay blocked as unresolved;
	// inventing a component code would invent pay terms.
	if (!AGREEMENT_AMOUNT_PATTERN.test(terms.hourlyWage)) {
		reasons.push({
			code: 'hourly_wage_invalid',
			message: `Agreed Hourly Wage "${terms.hourlyWage}" is not a recorded agreement amount.`,
			field: 'hourlyWage',
		});
	}
	if (
		typeof storedHourlyWageComponentCode !== 'string' ||
		storedHourlyWageComponentCode.trim() === ''
	) {
		reasons.push({
			code: 'hourly_component_unresolved',
			message:
				'The reviewed agreement records an Agreed Hourly Wage but does not record which earning component is priced from submitted Payable Hours. Record the hourly wage component before hourly pricing.',
			field: 'hourlyWageComponentCode',
		});
	} else if (
		!COMPONENT_CODE_PATTERN.test(storedHourlyWageComponentCode) ||
		RESERVED_CODES.has(storedHourlyWageComponentCode)
	) {
		reasons.push({
			code: 'hourly_component_invalid',
			message: `Hourly wage component code "${storedHourlyWageComponentCode}" is not a valid earning component code.`,
			componentCode: storedHourlyWageComponentCode,
			field: 'hourlyWageComponentCode',
		});
	} else if (
		terms.components.some(({ code }) => code === storedHourlyWageComponentCode)
	) {
		reasons.push({
			code: 'hourly_component_invalid',
			message: `Hourly wage component code ${storedHourlyWageComponentCode} duplicates a fixed component in the reviewed agreement.`,
			componentCode: storedHourlyWageComponentCode,
			field: 'hourlyWageComponentCode',
		});
	} else {
		earnings.push({
			code: storedHourlyWageComponentCode,
			amount: { kind: 'hourly' },
			dependsOnPaymentDays: false,
			excludeFromTotal: false,
			statistical: false,
			removeIfZero: false,
			roundToInteger: false,
			precision: PAYROLL_COMPONENT_PRECISION,
		});
	}
	if (submitted.kind === 'missing') {
		reasons.push({
			code: 'submitted_timesheet_missing',
			message:
				'Hourly pay needs a submitted Timesheet: no submission exists for this period.',
		});
	} else if (submitted.kind === 'unavailable') {
		reasons.push({
			code: 'submitted_timesheet_unavailable',
			message:
				'Hourly pay needs a submitted Timesheet: the submitted Payable Hours read failed or did not verify.',
		});
	}
	return {
		evidence,
		pay: {
			kind: 'hourly',
			agreedHourlyWage: terms.hourlyWage,
			submittedPayableHours: mapSubmittedTimesheet(submitted).hours,
		},
		components: { earnings, deductions, employerContributions },
	};
}

// ── builder ───────────────────────────────────────────────────────────

export function buildPayrollCalculationInput(
	input: PayrollCalculationEvidenceInput
): PayrollCalculationInputResult {
	const { start: periodStart, end: periodEnd } = monthBounds(input.month);
	const reasons: PayrollCalculationBlocker[] = [];

	const settings = validateSettings(input.settings, reasons);
	const employment = resolveEmployment(
		input.employment,
		periodStart,
		periodEnd,
		reasons
	);
	const calendar = validateCalendar(
		input.calendar,
		periodStart,
		periodEnd,
		reasons
	);
	const submitted = mapSubmittedTimesheet(input.submittedTimesheet);
	const agreement = mapAgreement(
		input.agreement,
		input.submittedTimesheet,
		reasons
	);

	const periodDayList = enumerateDays(periodStart, periodEnd);
	let paymentDays: string | null = null;
	let totalWorkingDays: string | null = null;
	let leaveWithoutPayDays: string | null = null;
	let absentDays: string | null = null;

	if (
		settings !== null &&
		employment.actualStartDate !== null &&
		employment.actualEndDate !== null &&
		calendar !== null
	) {
		const includeHolidays = settings.includeHolidaysInTotalWorkingDays;
		const fullCount = periodDayList.filter((day) =>
			calendar.fullInPeriod.has(day)
		).length;
		const halfCount = includeHolidays
			? 0
			: periodDayList.filter((day) => calendar.halfInPeriod.has(day)).length;
		const total = sub(
			R(periodDayList.length),
			includeHolidays ? R(0) : add(R(fullCount), mul(R(halfCount), R('0.5')))
		);
		if (total.lt(0)) {
			reasons.push({
				code: 'payment_days_invalid',
				message: 'There are more holidays than working days this month.',
			});
		} else {
			totalWorkingDays = plainDecimal(total);
			if (settings.payrollBasedOn === 'Leave') {
				const leaveResult = leavePaymentDays(
					input.leaveDays,
					settings,
					calendar,
					periodDayList,
					employment.actualStartDate,
					employment.actualEndDate,
					reasons
				);
				if (leaveResult !== null) {
					paymentDays = leaveResult.paymentDays;
					leaveWithoutPayDays = leaveResult.leaveWithoutPayDays;
				}
			} else {
				const attendanceResult = attendancePaymentDays(
					input.attendanceDays,
					settings,
					calendar,
					periodDayList,
					employment.actualStartDate,
					employment.actualEndDate,
					total,
					reasons
				);
				if (attendanceResult !== null) {
					paymentDays = attendanceResult.paymentDays;
					leaveWithoutPayDays = attendanceResult.leaveWithoutPayDays;
					absentDays = attendanceResult.absentDays;
				}
			}
		}
	}

	const mappedPrecisions = [
		...(agreement.components.earnings ?? []),
		...(agreement.components.deductions ?? []),
		...(agreement.components.employerContributions ?? []),
	].map(({ precision }) => precision);
	const firstPrecision = mappedPrecisions[0];
	const sharedComponentPrecision =
		firstPrecision !== undefined &&
		mappedPrecisions.every((precision) => precision === firstPrecision)
			? firstPrecision
			: null;

	const evidenceSummary: PayrollCalculationEvidenceSummary = {
		employeeId: input.employeeId,
		month: input.month,
		periodStart,
		periodEnd,
		agreement: agreement.evidence,
		submittedTimesheet: submitted.evidence,
		employment,
		calendar: {
			fullDayHolidays:
				input.calendar.state === 'read' ? input.calendar.fullDayHolidays : [],
			halfDayHolidays:
				input.calendar.state === 'read' ? input.calendar.halfDayHolidays : [],
		},
		settings: settings ?? input.settings ?? null,
		// The pure builder only receives settings values; persisted provenance
		// is attached by the reader when it read the row.
		calculationSettings: null,
		paymentDays,
		totalWorkingDays,
		leaveWithoutPayDays,
		absentDays,
		componentPrecision: sharedComponentPrecision,
	};

	if (
		reasons.length > 0 ||
		agreement.pay === null ||
		paymentDays === null ||
		totalWorkingDays === null ||
		settings === null
	) {
		return { kind: 'blocked', reasons, evidence: evidenceSummary };
	}
	return {
		kind: 'ready',
		input: {
			pay: agreement.pay,
			paymentDays,
			totalWorkingDays,
			// Supply the resolved unpaid-leave amount only when the calendar
			// calculation actually derived it; never substitute 0 for missing
			// or ambiguous evidence (a blocked result carries no input).
			...(leaveWithoutPayDays !== null
				? { leaveWithoutPay: leaveWithoutPayDays }
				: {}),
			rounding: settings.rounding,
			components: agreement.components,
		},
		evidence: evidenceSummary,
	};
}

// ── Accent evidence reader ────────────────────────────────────────────
// Reads the stored Accent evidence on the caller's connection and hands it
// to the pure builder above. Each source fails independently into an
// `unavailable` evidence state; nothing falls back to the legacy working-day
// or attendance helpers, whose error-swallowing defaults (26 working days,
// assumed-present days) are not Frappe payment-day semantics.

const storedDate = z.union([z.string(), z.date()]);
const employmentRowsSchema = z.array(
	z.object({
		joining_date: storedDate.nullable(),
		hire_date: storedDate.nullable(),
		exit_date: storedDate.nullable(),
	})
);
const holidayRowsSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		date: storedDate,
		is_optional: z.union([z.number(), z.string(), z.boolean()]),
	})
);
const attendanceRowsSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		attendance_date: storedDate,
		status: z.string(),
		leave_days: z.union([z.string(), z.number()]).nullable(),
		sandwich_original_status: z.string().nullable(),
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

async function readEmploymentEvidence(
	connection: PoolConnection,
	employeeId: number
): Promise<EmploymentEvidence> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT joining_date, hire_date, exit_date
			FROM employees
			WHERE id = ${employeeId} AND isDelete = 0
			LIMIT 1
		`);
		const [row] = employmentRowsSchema.parse(rows);
		if (!row) return { state: 'not_found' };
		return {
			state: 'read',
			joiningDate: storedDayText(row.joining_date),
			hireDate: storedDayText(row.hire_date),
			exitDate: storedDayText(row.exit_date),
		};
	} catch (error) {
		console.error(
			'Payroll calculation employment read failed',
			{ employeeId },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return { state: 'unavailable' };
	}
}

function weeklyOffSource(day: string): string | null {
	const weekday = new Date(toUtcDay(day)).getUTCDay();
	if (weekday === 0) return 'accent_weekly_off:sunday';
	if (weekday === 6) {
		const ordinal = Math.ceil(Number(day.slice(8, 10)) / 7);
		if (ordinal === 2 || ordinal === 4) {
			return 'accent_weekly_off:second_or_fourth_saturday';
		}
	}
	return null;
}

async function readCalendarEvidence(
	connection: PoolConnection,
	periodStart: string,
	periodEnd: string
): Promise<CalendarEvidence> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT id, date, is_optional
			FROM holiday_master
			WHERE is_active = 1
			  AND date >= ${periodStart} AND date <= ${periodEnd}
			ORDER BY date ASC, id ASC
		`);
		const holidays = holidayRowsSchema.parse(rows);
		const sourcesByDate = new Map<string, string[]>();
		const addSource = (date: string, source: string) => {
			const sources = sourcesByDate.get(date) ?? [];
			if (!sources.includes(source)) sources.push(source);
			sourcesByDate.set(date, sources);
		};
		for (const holiday of holidays) {
			// Accent optional holidays are working days (ADR-0005), so only
			// non-optional official holidays enter the Frappe holiday list.
			const optional =
				holiday.is_optional === 1 ||
				holiday.is_optional === '1' ||
				holiday.is_optional === true;
			if (optional) continue;
			const date = storedDayText(holiday.date);
			if (date !== null) addSource(date, `holiday_master:${holiday.id}`);
		}
		// Accent weekly offs (every Sunday plus the 2nd and 4th Saturdays) are
		// Accent's non-working calendar days. They enter the evidence as
		// full-day holidays with their rule preserved as the source; this is
		// an Accent-to-Frappe holiday-list mapping, not proof that a Frappe
		// site configured the same list. Accent has no half-day holiday
		// record, so the half-day set is empty in this model.
		for (const day of enumerateDays(periodStart, periodEnd)) {
			const source = weeklyOffSource(day);
			if (source !== null) addSource(day, source);
		}
		return {
			state: 'read',
			fullDayHolidays: [...sourcesByDate.entries()]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([date, sources]) => ({ date, source: sources.join('+') })),
			halfDayHolidays: [],
		};
	} catch (error) {
		console.error(
			'Payroll calculation calendar read failed',
			{ periodStart, periodEnd },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return { state: 'unavailable' };
	}
}

type StoredAttendanceRow = z.infer<typeof attendanceRowsSchema>[number];

// Statuses this reader can map without guessing. Notably absent: `ML` and
// `L` are leave codes whose paid/unpaid treatment depends on the configured
// leave type, which this reader does not join, so they fail closed below.
const KNOWN_ATTENDANCE_STATUSES = new Set([
	'P',
	'A',
	'HD',
	'OT',
	'WO',
	'H',
	'PL',
	'CL',
	'SL',
	'EL',
	'LWP',
	'UL',
]);
const LEAVE_FRACTION_STATUSES = new Set([
	'PL',
	'CL',
	'SL',
	'EL',
	'LWP',
	'UL',
	'HD',
]);

function canonicalLeaveDays(
	value: string | number | null
): string | null | undefined {
	if (value === null || value === '') return null;
	const text = typeof value === 'number' ? String(value) : value.trim();
	const parsed = parseDecimal(text);
	return parsed === null ? undefined : plainDecimal(parsed);
}

function mapAttendanceRows(rows: readonly StoredAttendanceRow[]):
	| Readonly<{
			leaveDays: Extract<
				NonNullable<PayrollCalculationEvidenceInput['leaveDays']>,
				{ state: 'read' }
			>;
			attendanceDays: Extract<
				NonNullable<PayrollCalculationEvidenceInput['attendanceDays']>,
				{ state: 'read' }
			>;
	  }>
	| Readonly<{
			leaveDays: { state: 'unavailable' };
			attendanceDays: { state: 'unavailable' };
	  }> {
	const unavailable = {
		leaveDays: { state: 'unavailable' } as const,
		attendanceDays: { state: 'unavailable' } as const,
	};
	const leaveDays: LeaveDayEvidence[] = [];
	const attendanceDays: AttendanceDayEvidence[] = [];
	const seenDates = new Set<string>();
	for (const row of rows) {
		const date = storedDayText(row.attendance_date);
		if (date === null || !isValidDay(date)) return unavailable;
		// One attendance row per Employee per day: duplicates cannot be merged
		// without guessing which row (or which split) the day represents.
		if (seenDates.has(date)) return unavailable;
		seenDates.add(date);
		const status = row.status.trim().toUpperCase();
		if (!KNOWN_ATTENDANCE_STATUSES.has(status)) return unavailable;
		const source = `employee_attendance:${row.id}`;
		const includeHoliday = row.sandwich_original_status !== null;
		let fraction: string | null | undefined = null;
		if (LEAVE_FRACTION_STATUSES.has(status)) {
			fraction = canonicalLeaveDays(row.leave_days);
			if (fraction === undefined) return unavailable;
			if (fraction !== null && fraction !== '0.5' && fraction !== '1')
				return unavailable;
			if (status === 'HD' && fraction === '1') return unavailable;
		}
		// Fail closed on half-day evidence the mapping cannot prove:
		// - `HD` with null `leave_days`: authored unpaid half days carry an
		//   explicit 0.5 fraction, while legacy classification charges a null
		//   `HD` 0.5 somewhere. The row alone does not prove which half was
		//   worked or whether that half is paid, so never guess it present.
		// - Paid leave (`PL`/`CL`/`SL`/`EL`) at 0.5: Accent counts that as
		//   half paid leave plus half present, but the row does not record the
		//   worked half Frappe attendance requires, including on holidays.
		//   Mapping it as a full paid day would silently lose the fraction.
		if (status === 'HD' && fraction === null) return unavailable;
		if (
			(status === 'PL' ||
				status === 'CL' ||
				status === 'SL' ||
				status === 'EL') &&
			fraction === '0.5'
		) {
			return unavailable;
		}
		if (status === 'LWP' || status === 'UL') {
			leaveDays.push({
				date,
				kind: 'lwp',
				halfDay: fraction === '0.5',
				includeHoliday,
				source,
			});
			attendanceDays.push({
				date,
				status: 'On Leave',
				leaveKind: 'lwp',
				includeHoliday,
				source,
			});
		} else if (status === 'HD') {
			const unpaidHalf = fraction === '0.5';
			if (unpaidHalf) {
				leaveDays.push({
					date,
					kind: 'lwp',
					halfDay: true,
					includeHoliday,
					source,
				});
			}
			attendanceDays.push({
				date,
				status: 'Half Day',
				halfDayStatus: unpaidHalf ? 'Absent' : 'Present',
				...(unpaidHalf ? { leaveKind: 'lwp' as const, includeHoliday } : {}),
				source,
			});
		} else if (
			status === 'PL' ||
			status === 'CL' ||
			status === 'SL' ||
			status === 'EL'
		) {
			attendanceDays.push({
				date,
				status: 'On Leave',
				leaveKind: 'paid',
				source,
			});
		} else if (status === 'A') {
			attendanceDays.push({ date, status: 'Absent', source });
		} else {
			attendanceDays.push({ date, status: 'Present', source });
		}
	}
	return {
		leaveDays: { state: 'read', days: leaveDays },
		attendanceDays: { state: 'read', days: attendanceDays },
	};
}

async function readLeaveAndAttendanceEvidence(
	connection: PoolConnection,
	employeeId: number,
	periodStart: string,
	periodEnd: string
): Promise<{
	leaveDays: PayrollCalculationEvidenceInput['leaveDays'];
	attendanceDays: PayrollCalculationEvidenceInput['attendanceDays'];
}> {
	try {
		const [rows] = await drizzle({ client: connection }).execute(sql`
			SELECT id, attendance_date, status, leave_days, sandwich_original_status
			FROM employee_attendance
			WHERE employee_id = ${employeeId}
			  AND attendance_date >= ${periodStart} AND attendance_date <= ${periodEnd}
			ORDER BY attendance_date ASC, id ASC
		`);
		return mapAttendanceRows(attendanceRowsSchema.parse(rows));
	} catch (error) {
		console.error(
			'Payroll calculation attendance read failed',
			{ employeeId, periodStart, periodEnd },
			error instanceof Error ? error.name : 'Unknown error'
		);
		return {
			leaveDays: { state: 'unavailable' },
			attendanceDays: { state: 'unavailable' },
		};
	}
}

/**
 * Reads every Accent evidence source for one Employee and month on the
 * caller's connection and normalizes it through
 * `buildPayrollCalculationInput`. The agreement anchor is the payroll-period
 * start or a valid employment start inside the period, whichever is later,
 * matching Frappe's `from_date <= actual_start_date` assignment selection.
 * When the caller supplies no settings, the persisted effective-dated row
 * covering the period start supplies them (`calculation-settings.ts`); a
 * missing, ambiguous, invalid, or unavailable row blocks with its own named
 * reason instead of any default.
 */
export async function readPayrollCalculationInput(
	connection: PoolConnection,
	input: Readonly<{
		employeeId: number;
		month: string;
		settings?: PayrollSettingsEvidence;
	}>
): Promise<PayrollCalculationInputResult> {
	const { start: periodStart, end: periodEnd } = monthBounds(input.month);
	const employment = await readEmploymentEvidence(connection, input.employeeId);
	// Agreement resolution itself never throws for a read failure; an invalid
	// stored start simply leaves the anchor at the period start and the pure
	// builder blocks on the employment dates.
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
	let agreement: PayrollAgreementResolution;
	try {
		agreement = await resolvePayrollAgreement(connection, {
			employeeId: input.employeeId,
			asOf: anchor,
		});
	} catch {
		agreement = {
			kind: 'unavailable',
			message: 'Payroll agreements could not be read.',
		};
	}
	let submittedTimesheet: TimesheetSubmission;
	try {
		submittedTimesheet = await readSubmittedTimesheet(
			{ employeeId: input.employeeId, month: input.month },
			connection
		);
	} catch {
		submittedTimesheet = { kind: 'unavailable' };
	}
	const calendar = await readCalendarEvidence(
		connection,
		periodStart,
		periodEnd
	);
	const { leaveDays, attendanceDays } = await readLeaveAndAttendanceEvidence(
		connection,
		input.employeeId,
		periodStart,
		periodEnd
	);

	// Explicit caller settings win and skip the persisted read (the pure
	// builder still validates them). Otherwise the effective-dated persisted
	// row covering the period start is the settings evidence, and its
	// resolution kind names the blocker when it cannot supply values.
	let settings = input.settings;
	let settingsProvenance: PayrollCalculationSettingsProvenance | null = null;
	let settingsBlocker: PayrollCalculationBlocker | null = null;
	if (settings === undefined) {
		const resolution = await readPayrollCalculationSettings(connection, {
			asOf: periodStart,
		});
		switch (resolution.kind) {
			case 'found':
				settings = resolution.settings;
				settingsProvenance = resolution.provenance;
				break;
			case 'missing':
				break;
			case 'ambiguous':
				settingsBlocker = {
					code: 'payroll_settings_ambiguous',
					message: resolution.message,
					settingsIds: resolution.settingsIds,
				};
				break;
			case 'unavailable':
				settingsBlocker = {
					code: 'payroll_settings_unavailable',
					message: resolution.message,
				};
				break;
			case 'invalid':
				if (resolution.candidate !== null) {
					// Let the pure builder name each malformed field.
					settings = resolution.candidate;
					settingsProvenance = resolution.provenance;
				} else {
					settingsBlocker = {
						code: 'payroll_settings_invalid',
						message: resolution.message,
						field: resolution.fields[0],
					};
				}
				break;
		}
	}

	const result = buildPayrollCalculationInput({
		employeeId: input.employeeId,
		month: input.month,
		agreement,
		submittedTimesheet,
		employment,
		calendar,
		settings,
		leaveDays,
		attendanceDays,
	});
	const evidence = {
		...result.evidence,
		calculationSettings: settingsProvenance,
	};
	if (result.kind === 'ready') {
		return { kind: 'ready', input: result.input, evidence };
	}
	return {
		kind: 'blocked',
		// With no settings supplied, the builder's sole settings reason is
		// `payroll_settings_missing`; swap in the persisted resolution's own
		// blocker so missing/ambiguous/unavailable/invalid stay distinct.
		reasons:
			settingsBlocker === null
				? result.reasons
				: result.reasons.map((reason) =>
						reason.code === 'payroll_settings_missing'
							? settingsBlocker
							: reason
					),
		evidence,
	};
}
