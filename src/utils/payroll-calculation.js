import PAYROLL_CONFIG, {
	calculateESIC,
	calculatePF,
	calculateProfessionalTax,
} from './payroll-config';
import { R, add, div, mul, pctOf, roundR, sub, toNumber } from '@/lib/money';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { isWeeklyOff } from '@/utils/weekly-off';
import {
	SALARY_CTC_MAX,
	resolveSalaryCtc,
	validateDailyHours,
} from '@/lib/salary-ctc';

const hasValue = (value) =>
	value !== undefined && value !== null && value !== '';

const decimal = (value) => {
	if (!hasValue(value)) return R(0);
	try {
		const result = R(value);
		return result.isFinite() ? result : R(0);
	} catch {
		return R(0);
	}
};

const isPositive = (value) => hasValue(value) && decimal(value).gt(0);
const money = (value) => toNumber(roundR(decimal(value)));
/** Money with paise intact — the Agreed Monthly Gross is a DECIMAL(12,2). */
const money2 = (value) => toNumber(decimal(value).toDecimalPlaces(2));
const number = (value) => toNumber(decimal(value));

const firstValue = (source, keys) => {
	if (!source) return undefined;
	for (const key of keys) {
		if (hasValue(source[key])) return source[key];
	}
	return undefined;
};

const firstPositive = (source, keys) => {
	for (const key of keys) {
		if (isPositive(source?.[key])) return source[key];
	}
	return undefined;
};

const enabled = (value) =>
	value === true || value === 1 || value === '1' || value === 'true';

export const SALARY_OVERRIDE_FIELDS = [
	'basic',
	'da',
	'hra',
	'conveyance',
	'call_allowance',
	'incentive',
	'pf_employee',
	'esic_employee',
	'pt',
	'mlwf',
	'retention',
	'pf_employer',
	'esic_employer',
	'mlwf_employer',
	'bonus',
	'insurance',
	'tds_percentage',
];

export const hasSalaryOverrides = (overrides) =>
	SALARY_OVERRIDE_FIELDS.some(
		(key) =>
			overrides?.[key] !== undefined &&
			overrides?.[key] !== null &&
			overrides?.[key] !== ''
	);

export const getSalaryProfileOverrides = (profile = {}) => {
	if (!enabled(profile?.is_manual_override)) return {};

	return Object.fromEntries(
		SALARY_OVERRIDE_FIELDS.filter(
			(key) => profile[key] !== undefined && profile[key] !== null
		).map((key) => [key, profile[key]])
	);
};

const monthNumber = (month) => {
	const match = String(month || '').match(/^\d{4}-(\d{2})/);
	return match ? Number(match[1]) : 0;
};

const scheduleSource = (schedule) =>
	schedule?.components || schedule?.values || schedule || {};

const matchesSalarySlab = (entry, base) => {
	const min = hasValue(entry?.min_salary) ? decimal(entry.min_salary) : null;
	const max = hasValue(entry?.max_salary) ? decimal(entry.max_salary) : null;
	return (!min || decimal(base).gte(min)) && (!max || decimal(base).lte(max));
};

/**
 * Find one effective schedule component from either the server's keyed shape
 * or the raw payroll_schedules row shape.
 */
const findScheduleEntry = (schedule, keys, base = 0) => {
	const source = scheduleSource(schedule);

	if (Array.isArray(source)) {
		const entries = source.filter((entry) =>
			keys.includes(entry?.component_type)
		);
		return entries.find((entry) => matchesSalarySlab(entry, base)) || null;
	}

	for (const key of keys) {
		if (hasValue(source?.[key])) {
			const value = source[key];
			if (Array.isArray(value)) {
				return value.find((entry) => matchesSalarySlab(entry, base)) || null;
			}
			return value;
		}
	}

	if (source?.component_type && keys.includes(source.component_type)) {
		return matchesSalarySlab(source, base) ? source : null;
	}

	return null;
};

const scheduleComponent = (schedule, keys, base = 0) => {
	const entry = findScheduleEntry(schedule, keys, base);
	if (!hasValue(entry)) return null;

	if (typeof entry !== 'object') {
		return { amount: money(entry), percentage: null, valueType: 'fixed' };
	}

	const valueType = String(
		entry.value_type ||
			entry.valueType ||
			entry.type ||
			(hasValue(entry.percentage) ? 'percentage' : 'fixed')
	).toLowerCase();
	const isPercentage = valueType === 'percentage' || valueType === 'percent';
	const rawValue = isPercentage
		? firstValue(entry, ['percentage', 'value', 'rate'])
		: firstValue(entry, ['amount', 'value', 'fixed_amount', 'fixed', 'rate']);

	if (!hasValue(rawValue)) return null;

	return {
		amount: isPercentage
			? money(pctOf(decimal(base), number(rawValue), 0))
			: money(rawValue),
		percentage: isPercentage ? number(rawValue) : null,
		valueType: isPercentage ? 'percentage' : 'fixed',
	};
};

const valueFrom = (source, keys, fallback = null) => {
	const value = firstValue(source, keys);
	return hasValue(value) ? value : fallback;
};

const overrideValue = (overrides, keys) => {
	const source = overrides?.components || overrides || {};
	const value = firstValue(source, keys);
	if (!hasValue(value)) return null;
	if (typeof value === 'object') {
		const nestedValue = hasValue(value.amount) ? value.amount : value.value;
		return hasValue(nestedValue) ? nestedValue : null;
	}
	return value;
};

const integerValue = (value, fallback) => {
	if (!hasValue(value) || !Number.isFinite(Number(value))) return fallback;
	return Math.trunc(Number(value));
};

/**
 * LEGACY COMPAT (future migration): read-only fallback for rows that still
 * live in `salary_structures`. Canonical `employee_salary_profile` always
 * wins; do not extend this mapping. See docs/adr/0001.
 * CTC is intentionally not considered when selecting Gross. A missing legacy
 * gross stays absent instead of being recorded as a fabricated zero.
 * @param {object|null} canonicalProfile - An `employee_salary_profile` row,
 *   or null when none covers the month.
 * @param {object|null} legacyProfile - A `salary_structures` row, or null
 *   when none covers the month.
 */
export function normalizeSalaryProfile(
	canonicalProfile = null,
	legacyProfile = null
) {
	const canonical = canonicalProfile || {};
	const legacy = legacyProfile || {};
	const legacyValues = { ...legacy };

	if (!hasValue(legacyValues.gross_salary) && hasValue(legacy.gross)) {
		legacyValues.gross_salary = legacy.gross;
	}
	if (!hasValue(legacyValues.gross) && hasValue(legacy.gross_salary)) {
		legacyValues.gross = legacy.gross_salary;
	}
	if (!hasValue(legacyValues.basic_plus_da) && hasValue(legacy.basic_salary)) {
		// salary_structures.basic_salary is the historical combined Basic + DA.
		legacyValues.basic_plus_da = legacy.basic_salary;
	}
	if (!hasValue(legacyValues.salary_type) && hasValue(legacy.pay_type)) {
		legacyValues.salary_type = legacy.pay_type;
	}
	if (
		!hasValue(legacyValues.std_working_days) &&
		hasValue(legacy.standard_working_days)
	) {
		legacyValues.std_working_days = legacy.standard_working_days;
	}
	if (
		!hasValue(legacyValues.standard_working_days) &&
		hasValue(legacy.standard_working_days)
	) {
		legacyValues.standard_working_days = legacy.standard_working_days;
	}
	if (
		!hasValue(legacyValues.std_hours_per_day) &&
		hasValue(legacy.standard_hours_per_day)
	) {
		legacyValues.std_hours_per_day = legacy.standard_hours_per_day;
	}
	if (
		!hasValue(legacyValues.pf_wage_ceiling) &&
		hasValue(legacy.pf_wage_ceiling)
	) {
		legacyValues.pf_wage_ceiling = legacy.pf_wage_ceiling;
	}

	const result = { ...legacyValues };
	for (const [key, value] of Object.entries(canonical)) {
		if (hasValue(value)) result[key] = value;
	}

	const gross =
		firstPositive(canonical, ['gross_salary', 'gross']) ||
		firstPositive(legacy, ['gross_salary', 'gross']);
	if (hasValue(gross)) {
		result.gross_salary = gross;
		result.gross = result.gross_salary;
	}

	return result;
}

/** Normalise a DATE, DATE string or `{ date }` evidence row to YYYY-MM-DD. */
const dayKey = (value) => {
	if (value === undefined || value === null || value === '') return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
	return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
};

const evidenceDay = (entry) => {
	if (entry && typeof entry === 'object') {
		return dayKey(entry.date ?? entry.attendance_date);
	}
	return dayKey(entry);
};

/**
 * The HR working-day proration of one Agreed Monthly Gross (#490).
 *
 * A monthly agreement earns for the working days inside the employment window
 * (joining/exit dates inclusive) and loses only confirmed unpaid leave that
 * falls on those days, by its recorded full/half-day fraction. The month's
 * denominator is the HR working-day calendar (ADR-0004): every day except a
 * weekly off (`isWeeklyOff`: Sundays and the 2nd/4th Saturdays) and an active
 * non-optional `holiday_master` date. Missing punches are not evidence and
 * therefore never reduce the figure.
 *
 * Pure: fixed dates in, Decimal-free day fractions out.
 */
export function monthlyProration({
	month,
	holidayDates = [],
	employmentStart = null,
	employmentEnd = null,
	unpaidLeave = [],
} = {}) {
	const monthDay = dayKey(month);
	if (!monthDay) return null;
	const [year, monthNumber] = monthDay.slice(0, 7).split('-').map(Number);
	const totalDays = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const monthPrefix = `${monthDay.slice(0, 7)}-`;
	const dateOf = (day) => `${monthPrefix}${String(day).padStart(2, '0')}`;
	const holidays = new Set(
		(holidayDates || [])
			.map((entry) =>
				dayKey(entry && typeof entry === 'object' ? entry.date : entry)
			)
			.filter(Boolean)
	);
	const isWorkingDay = (day) => {
		const date = dateOf(day);
		return !isWeeklyOff(date) && !holidays.has(date);
	};

	const monthStart = dateOf(1);
	const monthEnd = dateOf(totalDays);
	const employmentFrom = dayKey(employmentStart);
	const employmentTo = dayKey(employmentEnd);
	const firstDay =
		employmentFrom && employmentFrom > monthStart ? employmentFrom : monthStart;
	const lastDay =
		employmentTo && employmentTo < monthEnd ? employmentTo : monthEnd;

	let monthWorkingDays = 0;
	let employmentWorkingDays = 0;
	for (let day = 1; day <= totalDays; day++) {
		if (!isWorkingDay(day)) continue;
		monthWorkingDays++;
		const date = dateOf(day);
		if (date >= firstDay && date <= lastDay) employmentWorkingDays++;
	}

	let unpaidLeaveDays = 0;
	for (const entry of unpaidLeave || []) {
		const date = evidenceDay(entry);
		if (!date || date < firstDay || date > lastDay) continue;
		if (date.slice(0, 7) !== monthDay.slice(0, 7)) continue;
		if (!isWorkingDay(Number(date.slice(8, 10)))) continue;
		const days = Number(entry?.days ?? entry?.leave_days);
		if (Number.isFinite(days) && days > 0) unpaidLeaveDays += days;
	}
	unpaidLeaveDays = Math.min(unpaidLeaveDays, employmentWorkingDays);

	return {
		month_working_days: monthWorkingDays,
		employment_working_days: employmentWorkingDays,
		unpaid_leave_days: money2(unpaidLeaveDays),
		paid_working_days: money2(
			Math.max(0, employmentWorkingDays - unpaidLeaveDays)
		),
	};
}

/**
 * Split an Agreed Monthly Gross into the slip's earning heads without adding
 * any of them a second time. Recurring `other_allowances` is allocated first,
 * bounded by the agreed figure, and the remainder is split with the existing
 * Basic+DA/HRA/Conveyance/Call percentages. The heads therefore sum to the
 * agreed figure whether or not the profile carries a recurring allowance.
 */
const monthlyAgreedBase = (gross, schedule, recurringAllowances = 0) => {
	const agreed = decimal(gross);
	const recurring = decimal(recurringAllowances);
	const otherAllowances = money2(
		recurring.lte(0) ? 0 : recurring.gt(agreed) ? agreed : recurring
	);
	const splitGross = decimal(sub(agreed, otherAllowances));
	if (splitGross.lte(0)) {
		return {
			basic: 0,
			da: 0,
			hra: 0,
			conveyance: 0,
			call_allowance: 0,
			other_allowances: otherAllowances,
		};
	}
	const scheduledDA = scheduleComponent(
		schedule,
		['da', 'da_amount'],
		splitGross
	);
	const da = money2(Math.min(decimal(scheduledDA?.amount ?? 0), splitGross));
	const basicPlusDa = money2(
		pctOf(splitGross, PAYROLL_CONFIG.BASIC_DA_PERCENT, 2)
	);
	const basic = money2(Math.max(0, sub(basicPlusDa, da).toNumber()));
	const scheduledHra = scheduleComponent(
		schedule,
		['hra', 'hra_percent'],
		splitGross
	);
	const hra = money2(
		scheduledHra?.amount ?? pctOf(splitGross, PAYROLL_CONFIG.HRA_PERCENT, 2)
	);
	const scheduledConveyance = scheduleComponent(
		schedule,
		['conveyance', 'conveyance_percent'],
		splitGross
	);
	const conveyance = money2(
		scheduledConveyance?.amount ??
			pctOf(splitGross, PAYROLL_CONFIG.CONVEYANCE_PERCENT, 2)
	);
	const scheduledCallAllowance = scheduleComponent(
		schedule,
		['call_allowance', 'call_allowance_percent'],
		splitGross
	);
	const callAllowance = money2(
		scheduledCallAllowance?.amount ??
			pctOf(splitGross, PAYROLL_CONFIG.CALL_ALLOWANCE_PERCENT, 2)
	);
	const rounding = money2(
		Math.max(
			0,
			sub(splitGross, add(basic, da, hra, conveyance, callAllowance)).toNumber()
		)
	);
	return {
		basic,
		da,
		hra,
		conveyance,
		call_allowance: callAllowance,
		other_allowances: money2(add(otherAllowances, rounding)),
	};
};

const normalizeInput = (
	input,
	payrollSchedule,
	attendance,
	month,
	overrides
) => {
	const isObjectInput =
		input &&
		typeof input === 'object' &&
		('salaryProfile' in input ||
			'salary_profile' in input ||
			'profile' in input ||
			'payrollSchedule' in input ||
			'effectivePayrollSchedule' in input ||
			'schedule' in input ||
			'attendance' in input ||
			'payrollMonth' in input);

	if (isObjectInput) {
		return {
			employeeId: input.employeeId ?? input.employee_id,
			month: input.month || input.payrollMonth || input.payroll_month,
			salaryProfile:
				input.salaryProfile || input.salary_profile || input.profile || {},
			payrollSchedule:
				input.payrollSchedule ||
				input.effectivePayrollSchedule ||
				input.effectiveSchedule ||
				input.schedule ||
				{},
			attendance:
				input.attendance ||
				input.attendanceSnapshot ||
				input.attendance_snapshot ||
				{},
			overrides: input.overrides || input.manualOverrides || {},
			includeBonus: input.includeBonus ?? input.include_bonus ?? false,
		};
	}

	return {
		employeeId: undefined,
		month,
		salaryProfile: input || {},
		payrollSchedule: payrollSchedule || {},
		attendance: attendance || {},
		overrides: overrides || {},
		includeBonus: false,
	};
};

/**
 * Pure payroll calculation boundary. It has no database or runtime-specific
 * dependencies, so the same function can be used by server orchestration and
 * a client Salary Profile preview.
 *
 * Object form:
 *   calculatePayroll({ employeeId, month, salaryProfile, payrollSchedule,
 *     attendance, overrides, includeBonus })
 * Positional form is retained for small server-side compatibility callers.
 */
export function calculatePayroll(
	input,
	payrollSchedule,
	attendance,
	month,
	overrides
) {
	const args = normalizeInput(
		input,
		payrollSchedule,
		attendance,
		month,
		overrides
	);
	const profile = args.salaryProfile || {};
	const schedule = args.payrollSchedule || {};
	const snapshot = args.attendance || {};
	const manual = args.overrides || {};
	const employeeId = args.employeeId;
	const payrollMonth = args.month;

	// Hours-based pay: the month's CTC apportioned over the month's payable
	// hours (the attendance calendar: working days × hours per day) gives the
	// hourly rate, and the month's earnings are the hours logged in Project
	// Activity Assignments at that rate. Without a logged-hours figure — the
	// Salary Profile preview has no timesheet — the full month is weighted.
	// See GLOSSARY.md (CTC, Logged Hours) and docs/adr/0010.
	//
	// An agreement with explicit monthly pay terms (#489) instead earns its
	// Agreed Monthly Gross for the eligible working days (#490, ADR-0039), and
	// an hourly agreement earns Agreed Hourly Wage × submitted Payable Hours
	// (#492). For both, the CTC is not consulted at all: it is neither
	// required nor a fallback.
	const terms = payTermsOf(profile);
	const monthlyTerms =
		terms.pay_basis === 'monthly' && terms.agreed_monthly_gross !== null;
	const hourlyTerms = terms.pay_basis === 'hourly';
	if (hourlyTerms && terms.agreed_hourly_wage === null) {
		throw new RangeError(
			'An hourly agreement has no agreed hourly wage to price. Enter the agreed wage before generating payroll.'
		);
	}
	const agreedTerms = monthlyTerms || hourlyTerms;
	let ctcUsed = R(0);
	if (!agreedTerms) {
		// Presence-based agreed CTC: canonical employer_cost wins even when it is
		// an explicit zero; the legacy gross fields are a disclosed fallback only
		// when canonical CTC is absent. Invalid stored values are rejected rather
		// than repriced from a different amount.
		const ctcResolution = resolveSalaryCtc(profile);
		if (ctcResolution.status === 'invalid') {
			throw new RangeError(
				`Invalid monthly CTC in ${ctcResolution.source}: expected a finite amount between 0 and ${SALARY_CTC_MAX} (${ctcResolution.reason}).`
			);
		}
		ctcUsed = ctcResolution.status === 'resolved' ? ctcResolution.amount : R(0);
	}
	const standardWorkingDays = number(
		valueFrom(
			snapshot,
			['standardWorkingDays', 'standard_working_days'],
			valueFrom(
				profile,
				['std_working_days', 'standard_working_days'],
				PAYROLL_CONFIG.STANDARD_WORKING_DAYS
			)
		)
	);
	const hoursValue = valueFrom(profile, [
		'std_hours_per_day',
		'standard_hours_per_day',
	]);
	const hoursValidation = hasValue(hoursValue)
		? validateDailyHours(hoursValue)
		: null;
	if (hoursValidation && !hoursValidation.valid) {
		throw new RangeError(
			`Invalid standard daily hours: expected a finite positive number (${hoursValidation.reason}).`
		);
	}
	const standardHoursPerDay = hoursValidation?.valid
		? toNumber(hoursValidation.hours)
		: PAYROLL_CONFIG.STANDARD_HOURS_PER_DAY;
	const basisHours = number(
		mul(R(standardWorkingDays), R(standardHoursPerDay)).toDecimalPlaces(2)
	);
	// Money math uses the unrounded rate (as the utilization report's CTC rate
	// does) so a fully logged month pays the CTC exactly; `hourly_rate` stores
	// the two-decimal display rate, since `money()` would round a rate to whole
	// rupees and print 144 for 144.2308.
	const rawRate = basisHours > 0 ? div(ctcUsed, R(basisHours)) : R(0);
	const hourlyRate = agreedTerms ? 0 : toNumber(rawRate.toDecimalPlaces(2));
	const loggedHoursInput = valueFrom(snapshot, ['loggedHours', 'logged_hours']);
	const loggedHours = hasValue(loggedHoursInput)
		? Math.max(0, number(loggedHoursInput))
		: basisHours;
	// The month's eligible fraction: working days inside the employment window
	// minus confirmed unpaid leave, over the month's HR working days. A preview
	// or a caller without the evidence keeps the full month, never a guess.
	const prorationInput = snapshot.proration || {};
	const monthWorkingDays = number(
		valueFrom(
			prorationInput,
			['month_working_days', 'monthWorkingDays'],
			standardWorkingDays
		)
	);
	const employmentWorkingDays = number(
		valueFrom(
			prorationInput,
			['employment_working_days', 'employmentWorkingDays'],
			monthWorkingDays
		)
	);
	const unpaidLeaveDays = number(
		valueFrom(prorationInput, ['unpaid_leave_days', 'unpaidLeaveDays'], 0)
	);
	const paidWorkingDays = number(
		valueFrom(
			prorationInput,
			['paid_working_days', 'paidWorkingDays'],
			Math.max(0, employmentWorkingDays - unpaidLeaveDays)
		)
	);
	const prorationFactor =
		monthWorkingDays > 0 ? div(R(paidWorkingDays), R(monthWorkingDays)) : R(1);
	const prorationSnapshot = {
		month_working_days: monthWorkingDays,
		employment_working_days: employmentWorkingDays,
		unpaid_leave_days: unpaidLeaveDays,
		paid_working_days: paidWorkingDays,
	};
	// Only a currently submitted Timesheet version prices an hourly wage. The
	// stored 4dp Payable Hours are used as-is: money is rounded once, after the
	// multiplication, never by rounding hours to 2dp first (#492, ADR-0039).
	const timesheet = snapshot.timesheet || null;
	const timesheetStatus = hasValue(timesheet?.status)
		? String(timesheet.status)
		: '';
	const payableHoursValue = valueFrom(timesheet, [
		'payable_hours',
		'payableHours',
	]);
	const submittedTimesheet =
		hourlyTerms &&
		timesheetStatus === 'submitted' &&
		hasValue(payableHoursValue);
	const payableHours = submittedTimesheet ? decimal(payableHoursValue) : R(0);
	const timesheetSubmissionId = submittedTimesheet
		? Number(valueFrom(timesheet, ['id', 'submission_id'])) || null
		: null;
	const timesheetSubmissionVersion = submittedTimesheet
		? Number(valueFrom(timesheet, ['version'])) || null
		: null;
	const fullGross = hourlyTerms
		? mul(decimal(terms.agreed_hourly_wage), payableHours).toDecimalPlaces(2)
		: monthlyTerms
			? mul(
					decimal(terms.agreed_monthly_gross),
					prorationFactor
				).toDecimalPlaces(2)
			: decimal(money(mul(rawRate, R(loggedHours))));
	// Recurring allowances are already inside an Agreed Monthly Gross; they are
	// allocated inside it once, never added on top (#486). An hourly wage owns
	// its whole earned amount, so no stored monthly allowance sits on top either.
	const fullOtherAllowances = hourlyTerms
		? R(0)
		: monthlyTerms
			? decimal(
					Math.min(
						decimal(valueFrom(profile, ['other_allowances'], 0)).toNumber(),
						decimal(fullGross).toNumber()
					)
				)
			: decimal(valueFrom(profile, ['other_allowances'], 0));

	const pfApplicable = enabled(profile.pf_applicable);
	const esicApplicable = enabled(profile.esic_applicable);
	const ptApplicable = enabled(profile.pt_applicable);
	const mlwfApplicable = enabled(profile.mlwf_applicable);
	const retentionApplicable = enabled(profile.retention_applicable);
	const bonusApplicable = enabled(profile.bonus_applicable);
	const monthlyBonus = enabled(profile.monthly_bonus);
	const incentiveApplicable = enabled(profile.incentive_applicable);
	const insuranceApplicable = enabled(profile.insurance_applicable);
	const salaryType = String(
		profile.salary_type || profile.pay_type || 'monthly'
	).toLowerCase();
	// Persisted component columns are exceptions only when the profile explicitly
	// opts into override mode. Otherwise they are historical snapshots and the
	// effective schedule remains the source of truth.
	const savedOverrides = enabled(profile.is_manual_override)
		? getSalaryProfileOverrides(profile)
		: profile.is_manual_override === undefined
			? profile // Legacy callers without the flag stored component values directly.
			: {};

	const scheduledDA = scheduleComponent(
		schedule,
		['da', 'da_amount'],
		fullGross
	);
	const scheduleDA = scheduledDA?.amount;
	const profileDA = valueFrom(savedOverrides, ['da']);
	const overriddenDA = overrideValue(manual, ['da', 'da_amount']);
	const da = money(
		overriddenDA ?? profileDA ?? scheduleDA ?? PAYROLL_CONFIG.DA_FIXED_AMOUNT
	);

	const overriddenBasic = overrideValue(manual, ['basic']);
	const overriddenBasicPlusDa = overrideValue(manual, [
		'basic_plus_da',
		'basic_da_total',
	]);
	const profileBasic = valueFrom(savedOverrides, ['basic']);
	const profileBasicPlusDa = valueFrom(savedOverrides, [
		'basic_plus_da',
		'basic_da_total',
	]);

	let basic;
	if (overriddenBasic !== null) {
		basic = money(overriddenBasic);
	} else if (hasValue(profileBasic)) {
		basic = money(profileBasic);
	} else {
		const basicPlusDa =
			overriddenBasicPlusDa ??
			profileBasicPlusDa ??
			money(pctOf(fullGross, PAYROLL_CONFIG.BASIC_DA_PERCENT, 0));
		basic = money(
			sub(decimal(basicPlusDa), decimal(da)).lt(0)
				? 0
				: sub(decimal(basicPlusDa), decimal(da))
		);
	}

	const salaryHead = (name, fallback, scheduled) =>
		money(
			overrideValue(manual, [name]) ??
				valueFrom(savedOverrides, [name]) ??
				scheduled?.amount ??
				fallback
		);
	const scheduledHra = scheduleComponent(
		schedule,
		['hra', 'hra_percent'],
		fullGross
	);
	const scheduledConveyance = scheduleComponent(
		schedule,
		['conveyance', 'conveyance_percent'],
		fullGross
	);
	const scheduledCallAllowance = scheduleComponent(
		schedule,
		['call_allowance', 'call_allowance_percent'],
		fullGross
	);
	const hra = salaryHead(
		'hra',
		pctOf(fullGross, PAYROLL_CONFIG.HRA_PERCENT, 0),
		scheduledHra
	);
	const conveyance = salaryHead(
		'conveyance',
		pctOf(fullGross, PAYROLL_CONFIG.CONVEYANCE_PERCENT, 0),
		scheduledConveyance
	);
	const callAllowance = salaryHead(
		'call_allowance',
		pctOf(fullGross, PAYROLL_CONFIG.CALL_ALLOWANCE_PERCENT, 0),
		scheduledCallAllowance
	);
	const otherAllowances = money(
		overrideValue(manual, ['other_allowances']) ?? fullOtherAllowances
	);
	// An Agreed Monthly Gross owns its earning split: the heads are carved out
	// of the agreed figure, never added on top of it.
	const base = agreedTerms
		? monthlyAgreedBase(fullGross, schedule, fullOtherAllowances)
		: {
				basic,
				da,
				hra,
				conveyance,
				call_allowance: callAllowance,
				other_allowances: otherAllowances,
			};
	const basicPlusDaTotal = agreedTerms
		? money2(add(base.basic, base.da))
		: money(add(base.basic, base.da));

	const bonusSchedule = scheduleComponent(
		schedule,
		['bonus'],
		basicPlusDaTotal
	);
	const overriddenBonus = overrideValue(manual, ['bonus']);
	const savedBonus = valueFrom(savedOverrides, ['bonus']);
	const bonusValue =
		overriddenBonus ?? savedBonus ?? bonusSchedule?.amount ?? 0;
	const bonus =
		monthlyBonus ||
		(args.includeBonus === true && bonusApplicable) ||
		overriddenBonus !== null ||
		savedBonus !== null
			? money(bonusValue)
			: 0;

	const incentiveSchedule = scheduleComponent(
		schedule,
		['incentive'],
		fullGross
	);
	const incentive = incentiveApplicable
		? money(
				overrideValue(manual, ['incentive']) ??
					valueFrom(savedOverrides, ['incentive']) ??
					incentiveSchedule?.amount ??
					0
			)
		: 0;

	const overtimeHours = number(
		valueFrom(snapshot, ['totalOvertimeHours', 'overtime_hours'], 0)
	);
	// No separate overtime premium: the logged hours already carry every hour
	// worked at the CTC hourly rate. Attendance OT stays a snapshot figure.
	const earningsTotal = add(
		base.basic,
		base.da,
		base.hra,
		base.conveyance,
		base.call_allowance,
		base.other_allowances,
		bonus,
		incentive
	);
	const totalEarnings = agreedTerms
		? money2(earningsTotal)
		: money(earningsTotal);

	const pf = calculatePF(
		toNumber(fullGross),
		pfApplicable,
		profile.pf_wage_ceiling || '15000'
	);
	const scheduledPfEmployee = scheduleComponent(
		schedule,
		['pf_employee', 'pf'],
		fullGross
	);
	const scheduledPfEmployer = scheduleComponent(
		schedule,
		['pf_employer'],
		fullGross
	);
	const pfEmployee = pfApplicable
		? money(
				overrideValue(manual, ['pf_employee']) ??
					valueFrom(savedOverrides, ['pf_employee']) ??
					scheduledPfEmployee?.amount ??
					pf.employeeContribution
			)
		: 0;
	const pfEmployer = pfApplicable
		? money(
				overrideValue(manual, ['pf_employer']) ??
					valueFrom(savedOverrides, ['pf_employer']) ??
					scheduledPfEmployer?.amount ??
					pf.employerTotal
			)
		: 0;
	const pfAdmin = pfApplicable
		? money(
				overrideValue(manual, ['pf_admin']) ??
					scheduleComponent(schedule, ['pf_admin'], fullGross)?.amount ??
					pf.pfAdmin
			)
		: 0;
	const edli = pfApplicable
		? money(
				overrideValue(manual, ['edli']) ??
					scheduleComponent(schedule, ['edli'], fullGross)?.amount ??
					pctOf(pf.wageBase, PAYROLL_CONFIG.EDLI_PERCENT, 0)
			)
		: 0;

	const esic = calculateESIC(toNumber(fullGross), esicApplicable);
	const scheduledEsicEmployee = scheduleComponent(
		schedule,
		['esic_employee', 'esic'],
		fullGross
	);
	const scheduledEsicEmployer = scheduleComponent(
		schedule,
		['esic_employer'],
		fullGross
	);
	const esicEmployee = esic.eligible
		? money(
				overrideValue(manual, ['esic_employee']) ??
					valueFrom(savedOverrides, ['esic_employee']) ??
					scheduledEsicEmployee?.amount ??
					esic.employeeContribution
			)
		: 0;
	const esicEmployer = esic.eligible
		? money(
				overrideValue(manual, ['esic_employer']) ??
					valueFrom(savedOverrides, ['esic_employer']) ??
					scheduledEsicEmployer?.amount ??
					esic.employerContribution
			)
		: 0;

	const scheduledPT = scheduleComponent(schedule, ['pt'], fullGross);
	const pt = ptApplicable
		? money(
				overrideValue(manual, ['pt']) ??
					valueFrom(savedOverrides, ['pt']) ??
					scheduledPT?.amount ??
					calculateProfessionalTax(toNumber(fullGross))
			)
		: 0;

	const mlwfMonth = monthNumber(payrollMonth);
	const isMLWFMonth = mlwfMonth === 6 || mlwfMonth === 12;
	const scheduledMLWF = scheduleComponent(
		schedule,
		['mlwf', 'mlwf_employee'],
		fullGross
	);
	const scheduledMLWFEmployer = scheduleComponent(
		schedule,
		['mlwf_employer'],
		fullGross
	);
	const mlwf =
		mlwfApplicable && isMLWFMonth
			? money(
					overrideValue(manual, ['mlwf']) ??
						valueFrom(savedOverrides, ['mlwf']) ??
						scheduledMLWF?.amount ??
						0
				)
			: 0;
	const mlwfEmployer =
		mlwfApplicable && isMLWFMonth
			? money(
					overrideValue(manual, ['mlwf_employer']) ??
						valueFrom(savedOverrides, ['mlwf_employer']) ??
						scheduledMLWFEmployer?.amount ??
						0
				)
			: 0;

	const scheduledRetention = scheduleComponent(
		schedule,
		['retention'],
		fullGross
	);
	const retention = retentionApplicable
		? money(
				overrideValue(manual, ['retention']) ??
					valueFrom(savedOverrides, ['retention']) ??
					scheduledRetention?.amount ??
					0
			)
		: 0;

	const scheduledInsurance = scheduleComponent(
		schedule,
		['insurance'],
		fullGross
	);
	const insurance = insuranceApplicable
		? money(
				overrideValue(manual, ['insurance']) ??
					valueFrom(savedOverrides, ['insurance']) ??
					scheduledInsurance?.amount ??
					0
			)
		: 0;

	const scheduledLWF = scheduleComponent(schedule, ['lwf'], fullGross);
	const lwf = money(
		overrideValue(manual, ['lwf']) ??
			valueFrom(savedOverrides, ['lwf']) ??
			scheduledLWF?.amount ??
			0
	);

	const tdsAmountOverride = overrideValue(manual, ['tds']);
	const tdsRateOverride = overrideValue(manual, ['tds_percentage', 'tds_rate']);
	const profileTdsRate = valueFrom(profile, ['tds_percentage', 'tds_rate']);
	const scheduledTDS = scheduleComponent(schedule, ['tds'], fullGross);
	let tdsRate = null;
	let tds;
	if (tdsAmountOverride !== null) {
		tds = money(tdsAmountOverride);
		tdsRate = tdsRateOverride !== null ? number(tdsRateOverride) : null;
	} else if (tdsRateOverride !== null) {
		tdsRate = number(tdsRateOverride);
		tds = money(pctOf(fullGross, tdsRate, 0));
	} else if (profileTdsRate !== null && hasValue(profileTdsRate)) {
		tdsRate = number(profileTdsRate);
		tds = money(pctOf(fullGross, tdsRate, 0));
	} else if (scheduledTDS) {
		tdsRate = scheduledTDS.percentage;
		tds = scheduledTDS.amount;
	} else if (salaryType === 'contract') {
		// Existing Contract UI behavior; monthly payroll has no invented default.
		tdsRate = 10;
		tds = money(pctOf(fullGross, tdsRate, 0));
	} else {
		tds = 0;
	}

	const loan = enabled(profile.loan_active)
		? money(
				overrideValue(manual, ['loan_recovery', 'loan']) ??
					valueFrom(profile, ['loan_amount_per_month'], 0)
			)
		: 0;
	const advance = enabled(profile.advance_active)
		? money(
				overrideValue(manual, ['advance_deduction', 'advance']) ??
					valueFrom(profile, ['advance_amount'], 0)
			)
		: 0;
	const otherDeductions = money(
		add(
			overrideValue(manual, ['other_deductions']) ??
				valueFrom(profile, ['other_deductions'], 0),
			loan,
			advance
		)
	);
	const lopDeduction = money(
		overrideValue(manual, ['lop_deduction']) ??
			valueFrom(profile, ['lop_deduction'], 0)
	);
	const totalDeductions = money(
		add(
			pfEmployee,
			esicEmployee,
			pt,
			mlwf,
			retention,
			lwf,
			tds,
			otherDeductions,
			lopDeduction
		)
	);
	const netPay = agreedTerms
		? money2(sub(totalEarnings, totalDeductions))
		: money(sub(totalEarnings, totalDeductions));

	const gratuity = money(
		pctOf(decimal(base.basic), PAYROLL_CONFIG.GRATUITY_PERCENT, 0)
	);
	// Employer contributions are genuine employer costs only. Bonus is
	// employee earnings — already inside totalEarnings — so including it here
	// charged the same bonus a second time into employer cost (issue #305).
	const totalEmployerContributions = money(
		add(
			pfEmployer,
			esicEmployer,
			mlwfEmployer,
			insurance,
			gratuity,
			pfAdmin,
			edli
		)
	);
	const employerCost = agreedTerms
		? money2(add(totalEarnings, totalEmployerContributions))
		: money(add(totalEarnings, totalEmployerContributions));

	const daysPresent = number(
		valueFrom(snapshot, ['daysPresent', 'days_present'], standardWorkingDays)
	);
	const daysAbsent = number(
		valueFrom(snapshot, ['daysAbsent', 'days_absent'], 0)
	);
	const daysLeave = number(valueFrom(snapshot, ['daysLeave', 'days_leave'], 0));
	const weeklyOff = number(valueFrom(snapshot, ['weeklyOff', 'weekly_off'], 0));
	const holidays = number(valueFrom(snapshot, ['holidays'], 0));
	const halfDays = number(valueFrom(snapshot, ['halfDays', 'half_days'], 0));
	const payableDays = number(
		valueFrom(snapshot, ['payableDays', 'payable_days'], standardWorkingDays)
	);
	const lopDays = number(valueFrom(snapshot, ['lopDays', 'lop_days'], 0));
	const attendanceDataFlag = valueFrom(snapshot, [
		'hasAttendanceData',
		'has_attendance_data',
	]);
	const hasAttendanceData = hasValue(attendanceDataFlag)
		? enabled(attendanceDataFlag)
		: false;
	const plTotal = integerValue(profile.pl_total, 21);
	const plUsed = integerValue(profile.pl_used, 0);
	const plBalance = integerValue(profile.pl_balance, plTotal - plUsed);

	return {
		month: payrollMonth,
		employee_id: employeeId,
		gross: toNumber(fullGross),
		pay_basis: terms.pay_basis,
		agreed_monthly_gross: terms.agreed_monthly_gross,
		agreed_hourly_wage: terms.agreed_hourly_wage,
		// The Timesheet version an hourly slip priced, kept for stale detection
		// (#493) and for the document to show the recorded work behind the hours.
		payable_hours: hourlyTerms ? payableHours.toFixed(4) : null,
		timesheet_submission_id: timesheetSubmissionId,
		timesheet_submission_version: timesheetSubmissionVersion,
		proration: monthlyTerms ? prorationSnapshot : null,
		ctc_used: toNumber(ctcUsed),
		basis_hours: agreedTerms ? 0 : basisHours,
		hourly_rate: hourlyRate,
		logged_hours: hourlyTerms ? 0 : loggedHours,
		da_used: agreedTerms
			? money2(scheduleDA ?? base.da)
			: money(scheduleDA ?? base.da),
		da: base.da,
		basic: base.basic,
		basic_plus_da: basicPlusDaTotal,
		basic_da_total: basicPlusDaTotal,
		hra: base.hra,
		conveyance: base.conveyance,
		call_allowance: base.call_allowance,
		other_allowances: base.other_allowances,
		bonus,
		incentive,
		ot_rate: 0,
		total_earnings: totalEarnings,
		pf_employee: pfEmployee,
		esic_employee: esicEmployee,
		pt,
		mlwf,
		retention,
		lwf,
		tds,
		tds_percentage: tdsRate,
		other_deductions: otherDeductions,
		loan_recovery: loan,
		advance_deduction: advance,
		total_deductions: totalDeductions,
		net_pay: netPay,
		pf_employer: pfEmployer,
		esic_employer: esicEmployer,
		mlwf_employer: mlwfEmployer,
		insurance,
		gratuity,
		pf_admin: pfAdmin,
		edli,
		total_employer_contributions: totalEmployerContributions,
		employer_cost: employerCost,
		attendance: {
			standard_working_days: standardWorkingDays,
			days_present: daysPresent,
			days_absent: daysAbsent,
			days_leave: daysLeave,
			weekly_off: weeklyOff,
			holidays,
			half_days: halfDays,
			payable_days: payableDays,
			lop_days: lopDays,
			overtime_hours: overtimeHours,
			has_attendance_data: hasAttendanceData,
			// The evidence a monthly proration consumed (#493): dated confirmed
			// unpaid fractions and the holiday dates behind the HR calendar.
			// Stored in the draft's provenance so a later source change can be
			// proven stale without re-deriving last month's inputs.
			unpaid_leave: (snapshot.unpaidLeave || [])
				.map((entry) => ({
					date: evidenceDay(entry),
					days: Number(entry?.days ?? entry?.leave_days) || 0,
				}))
				.filter((entry) => entry.date && entry.days > 0),
			holiday_dates: (snapshot.holidayList || [])
				.map((holiday) =>
					dayKey(
						holiday && typeof holiday === 'object' ? holiday.date : holiday
					)
				)
				.filter(Boolean)
				.sort(),
		},
		full_month: {
			// A fully logged month pays exactly the month's CTC; an agreed monthly
			// agreement pays exactly its Agreed Monthly Gross; an hourly agreement
			// has no full month beyond the hours the Timesheet submitted.
			gross: hourlyTerms
				? money2(fullGross)
				: monthlyTerms
					? money2(terms.agreed_monthly_gross)
					: money(mul(rawRate, R(basisHours))),
			other_allowances: fullOtherAllowances.toNumber(),
		},
		lop_deduction: lopDeduction,
		pl_total: plTotal,
		pl_used: plUsed,
		pl_balance: plBalance,
		payment_status: 'pending',
		remarks: null,
	};
}
