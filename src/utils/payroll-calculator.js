/**
 * Payroll Calculator Utility
 * ---------------------------
 * Generation (#510) prices drafts through `@/server/payroll-drafts` from
 * the explicit Pay Basis terms on the dated Salary Profile and the
 * classified payroll-time previews; CTC is never a pay fallback. The
 * legacy pure `calculatePayroll`/`computePayroll` boundary below remains
 * for Salary Profile previews and tests. Integrates with core tables:
 *  - payroll_schedules (Component Rates, incl. DA)
 *  - employee_salary_profile
 *  - payroll_slips
 *  - employee_attendance (for monthly calculations)
 *  - holiday_master (for official holidays)
 */

import PAYROLL_CONFIG from './payroll-config';
import { dbConnect } from './database';
import {
	calculatePayroll,
	normalizeSalaryProfile,
} from './payroll-calculation';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	PAY_TERMS_ISSUES,
	payTermsIssueOfTerms,
	payTermsOf,
} from '@/lib/salary-pay-terms';
import { loadPayrollDraftCalculation } from '@/server/payroll-drafts';
import {
	lockSalaryEmployees,
	recordSalaryAgreementUse,
} from '@/lib/salary-profile-store';
import {
	withPayrollRunWriteLock,
	salaryIssueOf,
	SALARY_ISSUE,
} from '@/app/api/payroll/_lib/payroll-run';

export { calculatePayroll, normalizeSalaryProfile };

const scheduleDate = (value) =>
	typeof value === 'string'
		? value.substring(0, 10)
		: value.toISOString().split('T')[0];

/**
 * @typedef {object} EffectivePayrollSchedule
 * @property {string} date
 * @property {Record<string, unknown>} components
 */

/**
 * Load the effective Component Rates (payroll_schedules) once per run.
 * All component rates — including DA — resolve from `payroll_schedules`
 * (Component Rates); there is no legacy DA-table fallback.
 * @param {Date|string} forDate - The month to price: a `YYYY-MM`/`YYYY-MM-DD`
 *   string or a Date, as `scheduleDate` accepts.
 * @param {object|null} existingDb - Caller's connection, passed through so a
 *   caller inside a transaction reads one snapshot.
 * @returns {Promise<EffectivePayrollSchedule>}
 */
export async function getEffectivePayrollSchedule(
	forDate = new Date(),
	existingDb = null
) {
	const date = scheduleDate(forDate);
	const db = existingDb || (await dbConnect());
	const ownsConnection = !existingDb;
	const components = {};

	try {
		try {
			const [rows] = await db.execute(
				`SELECT component_type, value_type, value, min_salary, max_salary, id
         FROM payroll_schedules
         WHERE is_active = 1
           AND effective_from <= ?
           AND (effective_to IS NULL OR effective_to >= ?)
         ORDER BY component_type, effective_from DESC, id DESC`,
				[date, date]
			);

			for (const row of rows) {
				if (row.component_type === 'pt') {
					if (!components.pt) components.pt = [];
					components.pt.push(row);
				} else if (!components[row.component_type]) {
					components[row.component_type] = row;
				}
			}
		} catch (error) {
			// Keep existing deployments working while the canonical table is absent.
			console.warn('Payroll schedule lookup skipped:', error.message);
		}

		if (!components.da) {
			components.da = {
				value_type: 'fixed',
				value: PAYROLL_CONFIG.DA_FIXED_AMOUNT,
			};
		}

		return { date, components };
	} finally {
		if (ownsConnection) {
			try {
				db.release();
			} catch (_) {
				/* ignore */
			}
		}
	}
}

/**
 * Get holidays from holiday_master for a given month
 * @param {string} month - Month in YYYY-MM format
 * @param {boolean} includeOptional - Whether to include optional holidays (default: false)
 * @param {object|null} existingDb - Caller's connection; when given, this call
 *   joins the caller's transaction instead of opening (and releasing) its own.
 * @returns {Promise<Array>} Array of holiday objects with date, name, type
 */
export async function getHolidaysForMonth(
	month,
	includeOptional = false,
	existingDb = null
) {
	const db = existingDb || (await dbConnect());
	const ownsConnection = !existingDb;

	try {
		const monthStr = month.substring(0, 7); // Extract YYYY-MM
		const [year, monthNum] = monthStr.split('-');

		// Get first and last day of month
		const firstDay = `${year}-${monthNum}-01`;
		const lastDay = new Date(parseInt(year), parseInt(monthNum), 0).getDate();
		const lastDayStr = `${year}-${monthNum}-${String(lastDay).padStart(2, '0')}`;

		let query = `
      SELECT id, name, date, type, is_optional
      FROM holiday_master 
      WHERE is_active = 1 
        AND date BETWEEN ? AND ?
    `;

		if (!includeOptional) {
			query += ` AND is_optional = 0`;
		}

		query += ` ORDER BY date ASC`;

		const [rows] = await db.execute(query, [firstDay, lastDayStr]);

		return rows.map((row) => ({
			id: row.id,
			name: row.name,
			date: row.date,
			type: row.type,
			is_optional: row.is_optional,
		}));
	} catch (error) {
		console.error('Error getting holidays for month:', error);
		return [];
	} finally {
		if (ownsConnection) {
			try {
				db.release();
			} catch (_) {
				/* ignore */
			}
		}
	}
}

/**
 * Calculate actual working days for a month (excluding Sundays and official holidays)
 * @param {string} month - Month in YYYY-MM format
 * @param {object|null} existingDb - Caller's connection, passed through to the
 *   holiday lookup so a caller inside a transaction reads one snapshot.
 * @returns {Promise<object>} Working days info
 */
export async function getWorkingDaysForMonth(month, existingDb = null) {
	const monthStr = month.substring(0, 7);
	const [year, monthNum] = monthStr.split('-');
	const totalDaysInMonth = new Date(
		parseInt(year),
		parseInt(monthNum),
		0
	).getDate();

	// Get official holidays from holiday_master
	const holidays = await getHolidaysForMonth(month, false, existingDb);
	const holidayDates = new Set(
		holidays.map((h) => {
			const d = new Date(h.date);
			return d.getDate();
		})
	);

	let sundays = 0;
	let weekdays = 0;
	let holidaysNotOnSunday = 0;

	for (let day = 1; day <= totalDaysInMonth; day++) {
		const date = new Date(parseInt(year), parseInt(monthNum) - 1, day);
		const isSunday = date.getDay() === 0;
		const isHoliday = holidayDates.has(day);

		if (isSunday) {
			sundays++;
		} else if (isHoliday) {
			holidaysNotOnSunday++;
		} else {
			weekdays++;
		}
	}

	const workingDays = totalDaysInMonth - sundays - holidaysNotOnSunday;

	return {
		totalDaysInMonth,
		sundays,
		holidays: holidays.length,
		holidaysNotOnSunday,
		workingDays,
		holidayList: holidays,
	};
}

/**
 * Get employee's total working hours from attendance for a given month
 * @param {number} employeeId - Employee ID
 * @param {string} month - Month in YYYY-MM format
 * @param {string} defaultInTime - Default in time (HH:MM format)
 * @param {string} defaultOutTime - Default out time (HH:MM format)
 * @returns {Promise<number>} Total working hours
 */
export async function getEmployeeMonthlyHours(
	employeeId,
	month,
	defaultInTime = '09:00',
	defaultOutTime = '17:30'
) {
	const db = await dbConnect();

	try {
		// Get attendance records with in/out times
		const [records] = await db.execute(
			`SELECT 
        status,
        in_time,
        out_time
       FROM employee_attendance 
       WHERE employee_id = ? 
         AND DATE_FORMAT(attendance_date, '%Y-%m') = ?
         AND status IN ('P', 'HD', 'OT')`,
			[employeeId, month.substring(0, 7)]
		);

		let totalHours = 0;

		// Helper to parse time string to decimal hours
		const timeToDecimal = (timeStr) => {
			if (!timeStr) return null;
			const timePart = timeStr.toString().substring(0, 5);
			const [hours, minutes] = timePart.split(':').map(Number);
			return hours + minutes / 60;
		};

		// Parse default times
		const defaultIn = timeToDecimal(defaultInTime);
		const defaultOut = timeToDecimal(defaultOutTime);
		const defaultDailyHours = defaultOut - defaultIn;

		records.forEach((record) => {
			const inTime = timeToDecimal(record.in_time) || defaultIn;
			const outTime = timeToDecimal(record.out_time) || defaultOut;

			let hours = outTime > inTime ? outTime - inTime : defaultDailyHours;

			// Half day = half hours
			if (record.status === 'HD') {
				hours = hours / 2;
			}

			totalHours += hours;
		});

		return totalHours;
	} catch (error) {
		console.error('Error getting employee monthly hours:', error);
		// Return default hours (160 for a month)
		return 160;
	} finally {
		try {
			db.release();
		} catch (_) {
			/* ignore */
		}
	}
}

/**
 * Leave fraction authored by a leave application on one Attendance Record.
 * `0.5` is a half day and `1` a full application leave; null covers ordinary
 * flags and historical rows, which keep the status's whole-day convention.
 * @param {object} record
 * @returns {number|null}
 */
function applicationLeaveDays(record) {
	const raw = record?.leave_days;
	if (raw === null || raw === undefined || raw === '') return null;
	const value = typeof raw === 'string' ? parseFloat(raw) : Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Empty per-month Attendance Record counters. */
function createAttendanceCounts() {
	return {
		daysPresent: 0,
		daysAbsent: 0,
		daysLeave: 0,
		weeklyOff: 0,
		holidays: 0,
		halfDays: 0,
		legacyHalfDays: 0,
		totalOvertimeHours: 0,
	};
}

/**
 * Add one Attendance Record to the month's counters for Payroll Slip evidence.
 * Paid leave is credited by its application fraction, so an approved half day
 * is half a leave day and half a present day. `HD` stays one half day; when an
 * application backs it, only its unpaid fraction joins LWP. A legacy HD (null
 * `leave_days`) keeps the original half-day deduction, so its unpaid half is
 * never counted twice.
 * @param {object} counts
 * @param {object} record
 */
function addAttendanceRecord(counts, record) {
	const leaveDays = applicationLeaveDays(record);
	switch (record.status) {
		case 'P': // Present
			counts.daysPresent++;
			break;
		case 'A': // Absent
			counts.daysAbsent++;
			break;
		case 'PL': // Paid Leave
		case 'CL': // Casual Leave
		case 'SL': // Sick Leave
		case 'EL': // Earned Leave
			counts.daysLeave += leaveDays ?? 1;
			counts.daysPresent += leaveDays ?? 1; // Paid leaves count as present
			break;
		case 'UL': // Unpaid Leave
		case 'LWP': // Leave Without Pay
			counts.daysAbsent += leaveDays ?? 1;
			break;
		case 'HD': // Half Day
			counts.halfDays++;
			counts.daysPresent += 0.5;
			// Only an authored leave fraction moves the unpaid half to LWP; a
			// null (or unusable) fraction keeps the legacy half-day deduction.
			if (leaveDays) counts.daysAbsent += leaveDays;
			else counts.legacyHalfDays++;
			break;
		case 'WO': // Weekly Off
			counts.weeklyOff++;
			break;
		case 'H': // Holiday (from attendance - may be additional company holidays)
			counts.holidays++;
			break;
	}
	if (record.is_weekly_off) counts.weeklyOff++;
	counts.totalOvertimeHours += parseFloat(record.overtime_hours || 0);
}

/**
 * Get employee's attendance summary for a given month
 * Integrates with holiday_master for official holidays
 * @param {number} employeeId - Employee ID
 * @param {string} month - Month in YYYY-MM format
 * @param {object|null} existingDb - Caller's connection, passed through so a
 *   caller inside a transaction reads one snapshot.
 * @returns {Promise<object>} Attendance summary
 */
export async function getEmployeeAttendance(
	employeeId,
	month,
	existingDb = null
) {
	const db = existingDb || (await dbConnect());
	const ownsConnection = !existingDb;

	try {
		// Get actual working days from holiday_master (excluding Sundays and official holidays)
		const workingDaysInfo = await getWorkingDaysForMonth(month, db);
		const standardWorkingDays = workingDaysInfo.workingDays;

		// Get attendance records for the month
		const [records] = await db.execute(
			`SELECT 
        status,
        overtime_hours,
        is_weekly_off,
        leave_days
       FROM employee_attendance 
       WHERE employee_id = ? 
         AND DATE_FORMAT(attendance_date, '%Y-%m') = ?`,
			[employeeId, month.substring(0, 7)] // Extract YYYY-MM from month
		);

		// Calculate attendance summary
		const counts = createAttendanceCounts();
		counts.holidays = workingDaysInfo.holidaysNotOnSunday; // Use holidays from holiday_master
		records.forEach((record) => addAttendanceRecord(counts, record));

		// If no attendance records found, assume full month present
		const hasAttendanceData = records.length > 0;
		const effectivePresentDays = hasAttendanceData
			? counts.daysPresent
			: standardWorkingDays;
		const lossOfPayDays = hasAttendanceData ? counts.daysAbsent : 0;

		// Payable days = standard working days - explicit absences (LWP/UL only) - half day deductions.
		// Days without attendance records are NOT treated as absences — only explicit
		// unpaid leave/absent entries reduce pay. This prevents salary reduction when
		// attendance hasn't been fully entered for the month. An application-backed
		// unpaid HD carries its fraction in daysAbsent above, so only a legacy HD
		// (null leave_days) is deducted again here.
		const payableDays =
			standardWorkingDays - lossOfPayDays - counts.legacyHalfDays * 0.5;

		return {
			standardWorkingDays,
			daysPresent: effectivePresentDays,
			daysAbsent: lossOfPayDays,
			daysLeave: counts.daysLeave,
			weeklyOff: counts.weeklyOff + workingDaysInfo.sundays,
			holidays: counts.holidays,
			halfDays: counts.halfDays,
			totalOvertimeHours: counts.totalOvertimeHours,
			hasAttendanceData,
			// Payable days = standard working days minus only explicit absences
			payableDays,
			// Loss of Pay days
			lopDays: lossOfPayDays,
			// Holiday list from holiday_master
			holidayList: workingDaysInfo.holidayList,
			// Working days breakdown
			workingDaysBreakdown: workingDaysInfo,
		};
	} catch (error) {
		console.error('Error getting employee attendance:', error);
		// Return default (full month) if error
		return {
			standardWorkingDays: PAYROLL_CONFIG.STANDARD_WORKING_DAYS || 26,
			daysPresent: PAYROLL_CONFIG.STANDARD_WORKING_DAYS || 26,
			daysAbsent: 0,
			daysLeave: 0,
			weeklyOff: 0,
			holidays: 0,
			halfDays: 0,
			totalOvertimeHours: 0,
			hasAttendanceData: false,
			payableDays: PAYROLL_CONFIG.STANDARD_WORKING_DAYS || 26,
			lopDays: 0,
			holidayList: [],
			workingDaysBreakdown: null,
		};
	} finally {
		if (ownsConnection) {
			try {
				db.release();
			} catch (_) {
				/* ignore */
			}
		}
	}
}

/** Human wording for a roster employment-date problem, shared by every refusal. */
const EMPLOYMENT_ISSUE_LABELS = {
	employment_dates_missing: 'employment dates are missing',
	employment_dates_invalid: 'employment dates are invalid',
	work_outside_employment: 'work is recorded outside their employment dates',
};

/** The roster's issue code as a sentence a route can return to an admin. */
export function employmentIssueLabel(issue) {
	return EMPLOYMENT_ISSUE_LABELS[issue] || String(issue || 'unknown issue');
}

/**
 * A refusal Generate can turn into a named client error instead of a generic
 * 500: the caller asked to pay someone the shared monthly roster does not
 * cover, or whose employment dates need review.
 */
export class PayrollGenerationError extends Error {
	constructor(message, options = {}) {
		super(message);
		this.name = 'PayrollGenerationError';
		this.status = options.status ?? 400;
		this.code = options.code ?? 'payroll_generation_refused';
		this.reviewReason = options.reviewReason ?? null;
		this.employeeId = options.employeeId ?? null;
		// Named draft blockers ({code,message,action}) when a calculation
		// seam refused this employee; null for plain eligibility refusals.
		this.blockers = options.blockers ?? null;
	}
}

/** One per-employee generation failure, the shape every write mode returns. */
function generationFailure({
	employee_id,
	employee_name,
	code,
	message,
	blockers = null,
}) {
	const failure = {
		employee_id,
		employee_name: employee_name ?? null,
		message,
		code,
		reason: code,
	};
	if (blockers) failure.blockers = blockers;
	return failure;
}

/** Push a failure plus its legacy `errors[]` mirror onto a results object. */
function recordFailure(results, failure) {
	results.failures.push(failure);
	results.errors.push({
		...failure,
		name: failure.employee_name,
		error: failure.message,
	});
	results.failed += 1;
}

/** `#511/#512/#515` seams may be a plain value or a per-employee function. */
function perEmployeeSeamValue(value, employeeId) {
	return typeof value === 'function' ? value(employeeId) : (value ?? null);
}

/** One roster member by employees.id, or null when they are not on it. */
function findRosterMember(roster, employeeId) {
	return (
		(roster?.members || []).find(
			(member) => Number(member.employee_id) === Number(employeeId)
		) || null
	);
}

/**
 * Why this employee cannot be paid from the month's roster, or null when they
 * can. Single, batch and preview generation all use this same check so none of
 * them can write a slip the shared eligibility rules exclude.
 *
 * Salary readiness is distinct from employment dates: no covering agreement
 * and competing covering agreements are different refusals. Pay is priced
 * only from the explicit Pay Basis terms on the covering agreement
 * (#504/#510): a missing or conflicting basis, or a missing basis amount,
 * refuses by name. CTC is never consulted here — an agreement with CTC but
 * no explicit terms blocks, and an explicit-terms agreement generates even
 * when its legacy CTC fields are empty. An explicit zero amount is
 * recorded terms, never treated as missing.
 */
export function payrollGenerationRefusal(member, employeeId, month) {
	const who = member?.name
		? `${member.name} (${member.employee_code})`
		: `Employee ${employeeId}`;

	if (!member) {
		return new PayrollGenerationError(
			`${who} is not on the ${month} payroll roster, so no Payroll Slip can be generated.`,
			{
				status: 422,
				code: 'payroll_member_not_found',
				employeeId,
			}
		);
	}

	if (member.issue) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: ${employmentIssueLabel(
				member.issue
			)}. Resolve the employment dates before generating or finalizing payroll.`,
			{
				status: 422,
				code: 'payroll_employment_review',
				reviewReason: member.issue,
				employeeId,
			}
		);
	}

	const salaryIssue = salaryIssueOf(member);
	if (salaryIssue === SALARY_ISSUE.MISSING_PROFILE) {
		return new PayrollGenerationError(
			`No active salary profile found for ${who}. Please set up salary structure first.`,
			{
				status: 400,
				code: 'payroll_profile_missing',
				employeeId,
			}
		);
	}

	if (salaryIssue === SALARY_ISSUE.AMBIGUOUS_PROFILE) {
		const ids = (member.salary_conflict_ids || []).join(', ');
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: overlapping Salary Profiles need review${
				ids ? ` (agreement ids ${ids})` : ''
			}. Resolve the competing agreements before generating payroll.`,
			{
				status: 422,
				code: 'payroll_salary_ambiguous',
				reviewReason: salaryIssue,
				employeeId,
			}
		);
	}

	if (!member.salary_profile) {
		return new PayrollGenerationError(
			`No active salary profile found for ${who}. Please set up salary structure first.`,
			{
				status: 400,
				code: 'payroll_profile_missing',
				employeeId,
			}
		);
	}

	// A slip's provenance and durable use need one exact agreement identity.
	// An eligible roster member always carries it; a hand-built roster that
	// does not is a programming error, not a pay gap to price as zero.
	if (!member.profile_id || !member.profile_source) {
		throw new Error(
			`${who} has no recorded Salary Profile provenance, so generation cannot record which agreement was used.`
		);
	}

	// The one pay-terms issue switch lives in `salary-pay-terms`; this
	// caller only maps its code to the generation refusal shape.
	const terms = payTermsOf(member.salary_profile);
	const issue = payTermsIssueOfTerms(terms);
	if (issue === PAY_TERMS_ISSUES.PAY_BASIS_CONFLICTING) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the Salary Profile records conflicting pay terms (${terms.conflicting_fields.join(', ')}). Correct the Salary Profile terms so only the chosen Pay Basis amount is recorded.`,
			{
				status: 422,
				code: 'pay_basis_conflicting',
				reviewReason: 'conflicting_pay_terms',
				employeeId,
			}
		);
	}
	if (issue === PAY_TERMS_ISSUES.PAY_BASIS_MISSING) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the dated Salary Profile has no explicit Pay Basis. Record Monthly earnings or Hourly wage on the Salary Profile; payroll never infers pay from CTC.`,
			{
				status: 422,
				code: 'pay_basis_missing',
				reviewReason: 'pay_basis_missing',
				employeeId,
			}
		);
	}
	if (issue === PAY_TERMS_ISSUES.MONTHLY_EARNINGS_MISSING) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the monthly Salary Profile has no explicit Monthly earnings amount. Enter the agreed Monthly earnings on the dated Salary Profile.`,
			{
				status: 422,
				code: 'monthly_earnings_missing',
				reviewReason: 'monthly_earnings_missing',
				employeeId,
			}
		);
	}
	if (issue === PAY_TERMS_ISSUES.HOURLY_WAGE_MISSING) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the hourly Salary Profile has no explicit Hourly wage amount. Enter the agreed Hourly wage on the dated Salary Profile.`,
			{
				status: 422,
				code: 'hourly_wage_missing',
				reviewReason: 'hourly_wage_missing',
				employeeId,
			}
		);
	}

	return null;
}

/**
 * Price one employee's payroll draft through the #510 calculation seam
 * (`loadPayrollDraftCalculation`): the roster-selected dated profile's
 * explicit terms combined with the classified payroll-time previews.
 *
 * The profile/member is the one the shared monthly roster selected at
 * max(month start, employment start); callers inside a transaction pass their
 * connection (and may pass the already-loaded roster/member) so reads see
 * the roster that will be frozen. Returns the draft result
 * (`{status, blockers, slip, calculation_snapshot}`), or null when the
 * roster does not cover the employee or no profile is selected — the
 * eligibility refusals belong to `payrollGenerationRefusal`.
 *
 * @param {number} employeeId - Employee ID
 * @param {string} month - Payroll month (YYYY-MM-01 format)
 * @param {object} options - `db`, `roster`, `member`, `salaryProfile`,
 *   `include_bonus`, plus the `statutory`/`incomeTax`/`adjustments` seams
 */
export async function calculateEmployeePayrollDraft(
	employeeId,
	month,
	options = {}
) {
	const includeBonus =
		options.include_bonus === true || options.includeBonus === true;
	const ownsConnection = !options.db;
	const db = options.db || (await dbConnect());

	try {
		let member = options.member ?? null;
		if (!member) {
			const roster = options.roster || (await loadPayrollRunRoster(db, month));
			member = findRosterMember(roster, employeeId);
		}
		const profile = options.salaryProfile ?? member?.salary_profile ?? null;
		if (!member || !profile || member.issue) return null;

		return await loadPayrollDraftCalculation(
			db,
			{ ...member, salary_profile: profile },
			month,
			{
				includeBonus,
				statutory: perEmployeeSeamValue(options.statutory, employeeId),
				incomeTax: perEmployeeSeamValue(options.incomeTax, employeeId),
				// Null when no seam value was supplied: the loader resolves
				// the traced pending adjustments from the database (#515).
				adjustments: perEmployeeSeamValue(options.adjustments, employeeId),
			}
		);
	} finally {
		if (ownsConnection) {
			try {
				db.release();
			} catch (_) {
				/* ignore */
			}
		}
	}
}

/**
 * Calculate the complete payroll breakdown for an employee: the priced
 * draft slip fields, or null without a roster profile. A draft blocked by
 * named terms/time/statutory evidence throws `PayrollGenerationError`
 * (`payroll_draft_blocked`) carrying every blocker, so preview and
 * generation refuse identically instead of pricing a partial month.
 */
export async function calculateEmployeePayroll(
	employeeId,
	month,
	options = {}
) {
	const draft = await calculateEmployeePayrollDraft(employeeId, month, options);
	if (!draft) return null;
	if (draft.status === 'blocked' || !draft.slip) {
		const first = draft.blockers[0] ?? null;
		throw new PayrollGenerationError(
			first?.message ??
				`Payroll for employee ${employeeId} cannot be generated for ${month}.`,
			{
				status: 422,
				code: 'payroll_draft_blocked',
				reviewReason: first?.code ?? null,
				employeeId: Number(employeeId),
				blockers: draft.blockers,
			}
		);
	}
	return draft.slip;
}

// Helper to convert undefined to null
const n = (val) => (val === undefined ? null : val);

/**
 * The payroll_slips columns a slip is written with, in `payrollToParams`
 * order. Both the single-row and the batch insert build from this one list,
 * so the two can never drift apart (the batch previously carried its own
 * shorter list, which silently failed every generated row back through the
 * one-by-one fallback).
 */
const SLIP_INSERT_COLUMNS = [
	'month',
	'employee_id',
	'gross',
	'ctc_used',
	'basis_hours',
	'hourly_rate',
	'logged_hours',
	'da_used',
	'da',
	'basic',
	'hra',
	'conveyance',
	'call_allowance',
	'other_allowances',
	'bonus',
	'incentive',
	'ot_rate',
	'total_earnings',
	'pf_employee',
	'esic_employee',
	'pt',
	'mlwf',
	'retention',
	'lwf',
	'tds',
	'other_deductions',
	'total_deductions',
	'net_pay',
	'pf_employer',
	'esic_employer',
	'mlwf_employer',
	'insurance',
	'gratuity',
	'pf_admin',
	'edli',
	'total_employer_contributions',
	'employer_cost',
	'standard_working_days',
	'days_present',
	'days_absent',
	'days_leave',
	'payable_days',
	'lop_days',
	'lop_deduction',
	'overtime_hours',
	'full_month_gross',
	'pl_total',
	'pl_used',
	'pl_balance',
	'payment_status',
	'remarks',
	// Exact source-qualified agreement the slip was priced from. Written by the
	// same transaction that records durable use, so a later salary correction
	// can never make a historical slip disagree with the agreement it used.
	'salary_profile_id',
	'salary_profile_source',
	'salary_type',
	// Signed sum of the traced adjustments priced into this slip (#515),
	// already inside gross/total_earnings above — never added again by
	// readers. 0 on slips generated before the column existed.
	'adjustment_amount',
	// Version-1 calculation snapshot (#510): terms, time evidence,
	// components and totals this slip was priced from. NULL on slips
	// generated before the column existed — never backfilled.
	'calculation_snapshot',
];

const SLIP_PLACEHOLDER = `(${SLIP_INSERT_COLUMNS.map(() => '?').join(', ')})`;

const INSERT_SLIP_SQL = `INSERT INTO payroll_slips (
  ${SLIP_INSERT_COLUMNS.join(', ')}
) VALUES ${SLIP_PLACEHOLDER}`;

export function payrollToParams(payroll, member = null) {
	return [
		payroll.month,
		payroll.employee_id,
		n(payroll.gross) || 0,
		n(payroll.ctc_used) || 0,
		n(payroll.basis_hours) || 0,
		n(payroll.hourly_rate) || 0,
		n(payroll.logged_hours) || 0,
		n(payroll.da_used) || 0,
		n(payroll.da) || 0,
		n(payroll.basic) || 0,
		n(payroll.hra) || 0,
		n(payroll.conveyance) || 0,
		n(payroll.call_allowance) || 0,
		n(payroll.other_allowances) || 0,
		n(payroll.bonus) || 0,
		n(payroll.incentive) || 0,
		n(payroll.ot_rate) || 0,
		n(payroll.total_earnings) || 0,
		n(payroll.pf_employee) || 0,
		n(payroll.esic_employee) || 0,
		n(payroll.pt) || 0,
		n(payroll.mlwf) || 0,
		n(payroll.retention) || 0,
		n(payroll.lwf) || 0,
		n(payroll.tds) || 0,
		n(payroll.other_deductions) || 0,
		n(payroll.total_deductions) || 0,
		n(payroll.net_pay) || 0,
		n(payroll.pf_employer) || 0,
		n(payroll.esic_employer) || 0,
		n(payroll.mlwf_employer) || 0,
		n(payroll.insurance) || 0,
		n(payroll.gratuity) || 0,
		n(payroll.pf_admin) || 0,
		n(payroll.edli) || 0,
		n(payroll.total_employer_contributions) || 0,
		n(payroll.employer_cost) || 0,
		n(payroll.attendance?.standard_working_days) ?? 26,
		n(payroll.attendance?.days_present) || 0,
		n(payroll.attendance?.days_absent) || 0,
		n(payroll.attendance?.days_leave) || 0,
		n(payroll.attendance?.payable_days) ?? 26,
		n(payroll.attendance?.lop_days) || 0,
		n(payroll.lop_deduction) || 0,
		n(payroll.attendance?.overtime_hours) || 0,
		n(payroll.full_month?.gross) || 0,
		n(payroll.pl_total) ?? 21,
		n(payroll.pl_used) || 0,
		n(payroll.pl_balance) ?? 21,
		payroll.payment_status || 'pending',
		payroll.remarks || null,
		n(member?.profile_id),
		member?.profile_source ?? null,
		member?.salary_type ?? null,
		n(payroll.adjustment_amount) || 0,
		payroll.calculation_snapshot
			? JSON.stringify(payroll.calculation_snapshot)
			: null,
	];
}

/**
 * Take the shared per-Employee mutex for a single/batch write, then re-read
 * the roster's current terms under those same locks.
 *
 * Callers already hold the Payroll Run row lock, so the lock order stays
 * `payroll_runs` -> `employees` ascending -> agreement/use rows. Ids are
 * deduped and sorted by the shared helper; the roster loader's own lock is
 * idempotent and preserves that order. Ids that do not exist at all are absent
 * from the locked scope and therefore from the roster (refused by membership);
 * soft-deleted ids stay in scope and fall out of the loader's `isDelete = 0`
 * membership.
 */
async function loadLockedEmployeeRoster(db, month, employeeIds) {
	const requested = [...new Set(employeeIds)].sort(
		(left, right) => left - right
	);
	const locked = await lockSalaryEmployees(db, requested);
	const scope = locked.locks
		.map((lock) => lock.employee_id)
		.sort((left, right) => left - right);
	return loadPayrollRunRoster(db, month, {
		employeeIds: scope,
		forUpdate: true,
	});
}

/** Traced adjustment ids priced into one draft slip (#515), ascending. */
function adjustmentIdsOf(payroll) {
	const items = payroll?.calculation_snapshot?.adjustments;
	if (!Array.isArray(items)) return [];
	return items
		.map((item) => Number(item?.adjustment_id))
		.filter((id) => Number.isInteger(id) && id > 0)
		.sort((left, right) => left - right);
}

/**
 * Mark the adjustments priced into one inserted slip as applied to it, on
 * the same connection and transaction as the insert (#515). The
 * `applied_slip_id IS NULL` guard keeps a retry from re-marking a row
 * another slip already consumed; a failure here rolls the slip back with
 * the marking. Untraced seam items carry no id and mark nothing.
 */
async function markAdjustmentsApplied(db, payroll, slipId) {
	const ids = adjustmentIdsOf(payroll);
	const targetId = Number(slipId);
	if (ids.length === 0 || !Number.isInteger(targetId) || targetId <= 0) {
		return;
	}
	const placeholders = ids.map(() => '?').join(', ');
	await db.execute(
		`UPDATE payroll_adjustments
		    SET applied_slip_id = ?, applied_at = CURRENT_TIMESTAMP
		  WHERE id IN (${placeholders}) AND applied_slip_id IS NULL`,
		[targetId, ...ids]
	);
}

/**
 * Record durable, source-qualified payroll use for one exact agreement/month.
 * Runs on the same connection as the slip insert, after the Employee lock, so
 * a failure removes the slip and the use evidence together. A duplicate is a
 * no-op; deletion of the slip never removes this row.
 */
async function recordGenerationUse(db, member, month, options = {}) {
	return recordSalaryAgreementUse(db, {
		employeeId: member.employee_id,
		agreementId: member.profile_id,
		agreementSource: member.profile_source,
		month,
		evidence: 'payroll_generation',
		evidenceContext:
			options.payrollRunId === undefined || options.payrollRunId === null
				? null
				: { payroll_run_id: options.payrollRunId },
		actorId: options.actorId ?? null,
	});
}

/**
 * Generate and save payroll slip for an employee.
 *
 * The employee must be on the shared monthly roster with a profile selected at
 * max(month start, employment start); a not-eligible or review-required
 * employee is refused with a named reason rather than written as a slip.
 * Callers inside a transaction pass `options.db` so the insert and the roster
 * read share the run row lock.
 *
 * Explicit regeneration (`options.regenerate`, #510) is the only overwrite:
 * the replacement draft is priced first, and only a ready draft deletes the
 * existing draft slip and inserts its replacement in the same transaction —
 * a blocked regeneration rolls back with the old slip intact. A paid slip
 * is never regenerated. Without `regenerate`, an existing slip still
 * conflicts exactly as before.
 * @param {number} employeeId - Employee ID
 * @param {Date} month - Payroll month (YYYY-MM-01 format)
 * @param {object} options - Existing connection / bonus options; `payrollRunId`
 *   and `actorId` are recorded on the durable use evidence; `regenerate`
 *   requests explicit replacement of an existing draft slip
 * @returns {Promise<object>} Generated payroll slip (`regenerated` flags a replacement)
 */
export async function generatePayrollSlip(employeeId, month, options = {}) {
	// Called without the route's transaction: own the month's write lock here so
	// a standalone call cannot write behind a finalized run or race Finalize.
	if (!options.db) {
		return withPayrollRunWriteLock(month, (db) =>
			generatePayrollSlip(employeeId, month, { ...options, db })
		);
	}

	const db = options.db;
	const requestedId = Number(employeeId);
	if (!Number.isInteger(requestedId) || requestedId <= 0) {
		throw new PayrollGenerationError(
			`Employee ${employeeId} is not on the ${month} payroll roster, so no Payroll Slip can be generated.`,
			{
				status: 422,
				code: 'payroll_member_not_found',
				employeeId,
			}
		);
	}

	// The run row lock is held; take the Employee lock before reading terms.
	const roster = await loadLockedEmployeeRoster(db, month, [requestedId]);
	const member = findRosterMember(roster, requestedId);
	const refusal = payrollGenerationRefusal(member, requestedId, month);
	if (refusal) throw refusal;

	// An existing slip is never repriced by an ordinary generate. Explicit
	// regeneration replaces it only after the new draft prices ready, and
	// never when the saved slip is paid.
	const regenerate = options.regenerate === true;
	const [existingSlips] = await db.execute(
		`SELECT id, payment_status FROM payroll_slips WHERE month = ? AND employee_id = ? LIMIT 1`,
		[roster.month, requestedId]
	);
	const existingSlip = existingSlips[0] || null;
	if (existingSlip && !regenerate) {
		throw new Error(
			`Payroll slip already exists for employee ${requestedId} for month ${month}`
		);
	}
	if (existingSlip && existingSlip.payment_status === 'paid') {
		throw new PayrollGenerationError(
			`Payroll slip for employee ${requestedId} for month ${month} is already paid, so it cannot be regenerated.`,
			{
				status: 422,
				code: 'payroll_slip_paid',
				employeeId: requestedId,
			}
		);
	}
	// Explicit regeneration re-prices the adjustments the old slip consumed:
	// detach them first (same transaction — a blocked regeneration rolls
	// the detach back with everything else) so the loader reads them as
	// pending again and the replacement slip carries each exactly once.
	if (existingSlip && regenerate) {
		await db.execute(
			`UPDATE payroll_adjustments
			    SET applied_slip_id = NULL, applied_at = NULL
			  WHERE applied_slip_id = ?`,
			[existingSlip.id]
		);
	}

	const draft = await calculateEmployeePayrollDraft(requestedId, roster.month, {
		...options,
		db,
		member,
		salaryProfile: member.salary_profile,
	});

	if (!draft) {
		throw new PayrollGenerationError(
			`No active salary profile found for employee ${requestedId}. Please set up salary structure first.`,
			{
				status: 400,
				code: 'payroll_profile_missing',
				employeeId: requestedId,
			}
		);
	}
	if (draft.status === 'blocked' || !draft.slip) {
		const first = draft.blockers[0] ?? null;
		throw new PayrollGenerationError(
			first?.message ??
				`Payroll for employee ${requestedId} cannot be generated for ${month}.`,
			{
				status: 422,
				code: 'payroll_draft_blocked',
				reviewReason: first?.code ?? null,
				employeeId: requestedId,
				blockers: draft.blockers,
			}
		);
	}
	const payroll = draft.slip;
	const regenerated = Boolean(existingSlip && regenerate);

	try {
		if (regenerated) {
			// Same transaction as the insert/use below: any later failure
			// rolls the deletion back with the old slip intact.
			await db.execute(`DELETE FROM payroll_slips WHERE id = ?`, [
				existingSlip.id,
			]);
		}
		const [result] = await db.execute(
			INSERT_SLIP_SQL,
			payrollToParams(payroll, member)
		);

		// Same transaction: consume the priced adjustments onto this slip,
		// so a failure here rolls the slip, marking and use row back together.
		await markAdjustmentsApplied(db, payroll, result.insertId);
		await recordGenerationUse(db, member, roster.month, options);

		return {
			...payroll,
			id: result.insertId,
			created_at: new Date(),
			regenerated,
		};
	} catch (error) {
		if (error.code === 'ER_DUP_ENTRY') {
			throw new Error(
				`Payroll slip already exists for employee ${requestedId} for month ${month}`
			);
		}

		throw error;
	}
}

/**
 * Compute payroll using the dependency-free calculation boundary. This is the
 * retained compatibility interface for Salary Profile previews and tests;
 * generation itself prices through the draft seam above (#510).
 */
export function computePayroll(
	employeeId,
	month,
	profile,
	daAmount,
	attendance,
	includeBonus = false,
	payrollSchedule = null,
	overrides = {}
) {
	let schedule = payrollSchedule || {};

	// Older callers pass DA as a positional argument. Preserve it without
	// replacing a schedule supplied by the new orchestration path.
	if (daAmount !== undefined && daAmount !== null) {
		if (schedule.components) {
			schedule = {
				...schedule,
				components: { ...schedule.components, da: daAmount },
			};
		} else {
			schedule = { ...schedule, da: daAmount };
		}
	}

	return calculatePayroll({
		employeeId,
		month,
		salaryProfile: profile,
		payrollSchedule: schedule,
		attendance,
		overrides,
		includeBonus,
	});
}

/**
 * Generate payroll slips for the shared monthly roster.
 *
 * Membership comes only from `loadPayrollRunRoster`: an employee whose
 * employment window covers a day of the month and who has a Salary Profile
 * selected at max(month start, employment start). Every in-scope member is
 * priced through the draft seam (#510) in ascending employee order; members
 * blocked by employment dates, agreement gaps, explicit pay terms, time
 * review or statutory evidence are named in `results.failures` while valid
 * colleagues still generate — never silently dropped, never priced from CTC.
 *
 * The caller already holds the Payroll Run row lock. The loader establishes a
 * stable candidate population, locks those Employees ascending, and re-reads
 * their current terms `FOR UPDATE` before anything is priced. Each successful
 * slip insert records exact source-qualified agreement use on the same
 * connection; a use-evidence failure rolls the whole batch back.
 *
 * @param {string} month - Payroll month (YYYY-MM-01 format)
 * @param {string|null} salaryType - Optional salary type filter
 * @param {boolean} includeBonus - Add the configured bonus
 * @param {number[]|null} bonusEmployeeIds - Limit the bonus to these employees
 * @param {object} options - `db`: caller's transaction connection;
 *   `payrollRunId`/`actorId` are recorded on the durable use evidence;
 *   `statutory`/`incomeTax`/`adjustmentsByEmployee` are the #511/#512/#515 seams
 * @returns {Promise<object>} Summary of generation results, with per-employee failures
 */
export async function generateMonthlyPayroll(
	month,
	salaryType = null,
	includeBonus = false,
	bonusEmployeeIds = null,
	options = {}
) {
	// Called without the route's transaction: own the month's write lock here so
	// a standalone call cannot write behind a finalized run or race Finalize.
	if (!options.db) {
		return withPayrollRunWriteLock(month, (db) =>
			generateMonthlyPayroll(
				month,
				salaryType,
				includeBonus,
				bonusEmployeeIds,
				{ ...options, db }
			)
		);
	}

	const db = options.db;
	const validSalaryTypes = [
		'monthly',
		'hourly',
		'daily',
		'contract',
		'lumpsum',
		'custom',
		'payroll',
	];
	const filterBySalaryType =
		salaryType && validSalaryTypes.includes(salaryType);
	const isPayrollFilter = salaryType === 'payroll';
	const isContractFilter = salaryType === 'contract';
	// The caller holds the Payroll Run row lock. Establish the candidate
	// population, lock those Employees ascending and re-read their current
	// terms before pricing anything.
	const roster = await loadPayrollRunRoster(db, month, { forUpdate: true });

	// ── 1. Roster members in scope for this stream ──
	// Stream membership lives on the selected Salary Profile, not on
	// employees.employee_type, so both Payroll and Contract agreements are
	// covered unless the caller filters one. Members the stream filter
	// excludes are out of scope; every other member is either priced, an
	// existing-slip skip, or a named failure — total always accounts for all.
	const scopedMembers = roster.members
		.filter((member) => {
			if (!filterBySalaryType) return true;
			const memberType = member.salary_type
				? String(member.salary_type).toLowerCase()
				: null;
			if (isContractFilter) return memberType === 'contract';
			if (isPayrollFilter) return memberType !== 'contract';
			return (
				memberType === salaryType ||
				(memberType === null && salaryType === 'monthly')
			);
		})
		.sort((left, right) => left.employee_id - right.employee_id);

	if (scopedMembers.length === 0) {
		return {
			month: roster.month,
			total: 0,
			success: 0,
			failed: 0,
			skipped: 0,
			errors: [],
			failures: [],
		};
	}

	const employeeIds = scopedMembers.map((member) => member.employee_id);
	const employeeNameMap = new Map(
		scopedMembers.map((member) => [member.employee_id, member.name])
	);

	// ── 2. Check for existing slips (skip duplicates in bulk) ──
	const phExisting = employeeIds.map(() => '?').join(',');
	const [existingSlips] = await db.execute(
		`SELECT employee_id FROM payroll_slips WHERE month = ? AND employee_id IN (${phExisting})`,
		[roster.month, ...employeeIds]
	);
	const existingSet = new Set(
		existingSlips.map((row) => Number(row.employee_id))
	);

	const results = {
		month: roster.month,
		total: scopedMembers.length,
		success: 0,
		failed: 0,
		skipped: existingSet.size,
		errors: [],
		failures: [],
	};

	// ── 3. Price every in-scope member through the draft seam ──
	const BATCH_SIZE = 50;
	const toInsert = [];

	for (const member of scopedMembers) {
		const empId = member.employee_id;
		if (existingSet.has(Number(empId))) continue;

		let refusal = null;
		try {
			refusal = payrollGenerationRefusal(member, empId, roster.month);
		} catch (err) {
			recordFailure(
				results,
				generationFailure({
					employee_id: empId,
					employee_name: member.name,
					code: 'payroll_provenance_missing',
					message: err.message,
				})
			);
			continue;
		}
		if (refusal) {
			recordFailure(
				results,
				generationFailure({
					employee_id: empId,
					employee_name: member.name,
					code: refusal.code,
					message: refusal.message,
				})
			);
			continue;
		}

		try {
			// If bonusEmployeeIds is provided, only include bonus for those specific employees
			const empIncludeBonus =
				includeBonus &&
				(bonusEmployeeIds === null || bonusEmployeeIds.includes(empId));
			const draft = await loadPayrollDraftCalculation(
				db,
				member,
				roster.month,
				{
					includeBonus: empIncludeBonus,
					statutory: perEmployeeSeamValue(options.statutory, empId),
					incomeTax: perEmployeeSeamValue(options.incomeTax, empId),
					adjustments:
						options.adjustmentsByEmployee?.[empId] ??
						perEmployeeSeamValue(options.adjustments, empId),
				}
			);
			if (draft.status === 'blocked' || !draft.slip) {
				const first = draft.blockers[0] ?? null;
				recordFailure(
					results,
					generationFailure({
						employee_id: empId,
						employee_name: member.name,
						code: first?.code ?? 'payroll_draft_blocked',
						message:
							first?.message ??
							`Payroll for employee ${empId} cannot be generated for ${roster.month}.`,
						blockers: draft.blockers,
					})
				);
				continue;
			}
			toInsert.push({ payroll: draft.slip, member });
		} catch (err) {
			recordFailure(
				results,
				generationFailure({
					employee_id: empId,
					employee_name: member.name,
					code: err.code ?? 'payroll_generation_failed',
					message: err.message,
				})
			);
		}
	}

	// Multi-row INSERT in batches of BATCH_SIZE
	const inserted = [];
	for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
		const batch = toInsert.slice(i, i + BATCH_SIZE);
		const singlePlaceholder = SLIP_PLACEHOLDER;
		const allPlaceholders = batch.map(() => singlePlaceholder).join(',');
		const allParams = batch.flatMap(({ payroll, member }) =>
			payrollToParams(payroll, member)
		);

		const batchSQL = `INSERT INTO payroll_slips (
        ${SLIP_INSERT_COLUMNS.join(', ')}
      ) VALUES ${allPlaceholders}`;

		try {
			await db.query(batchSQL, allParams);
			results.success += batch.length;
			inserted.push(...batch);
		} catch (batchErr) {
			// Fallback: insert one-by-one so partial success is recorded
			for (const entry of batch) {
				try {
					const [singleResult] = await db.execute(
						INSERT_SLIP_SQL,
						payrollToParams(entry.payroll, entry.member)
					);
					entry.slipId = singleResult?.insertId;
					results.success++;
					inserted.push(entry);
				} catch (singleErr) {
					if (singleErr.code === 'ER_DUP_ENTRY') {
						results.skipped++;
					} else {
						recordFailure(
							results,
							generationFailure({
								employee_id: entry.payroll.employee_id,
								employee_name:
									employeeNameMap.get(entry.payroll.employee_id) ?? null,
								code: singleErr.code ?? 'payroll_generation_failed',
								message: singleErr.message,
							})
						);
					}
				}
			}
		}
	}

	// Durable use for exactly the slips this transaction inserted, ascending
	// Employee id (the loader already holds those locks). A failed evidence
	// write throws, so the caller's transaction removes every new slip too.
	inserted.sort(
		(left, right) => left.member.employee_id - right.member.employee_id
	);

	// Consume the traced adjustments each inserted slip priced (#515), on
	// this same transaction. Multi-row inserts return no per-row id, so the
	// inserted slips' ids are read back by employee for the marking; a
	// one-by-one fallback already captured its id.
	const entriesNeedingMarking = inserted.filter(
		(entry) => adjustmentIdsOf(entry.payroll).length > 0
	);
	if (entriesNeedingMarking.length > 0) {
		const missingIds = entriesNeedingMarking.filter(
			(entry) => !(Number(entry.slipId) > 0)
		);
		if (missingIds.length > 0) {
			const phIds = missingIds.map(() => '?').join(', ');
			const [slipIdRows] = await db.execute(
				`SELECT id, employee_id FROM payroll_slips
				  WHERE month = ? AND employee_id IN (${phIds})`,
				[roster.month, ...missingIds.map((entry) => entry.payroll.employee_id)]
			);
			const slipIdByEmployee = new Map(
				(slipIdRows || []).map((row) => [
					Number(row.employee_id),
					Number(row.id),
				])
			);
			for (const entry of missingIds) {
				entry.slipId = slipIdByEmployee.get(Number(entry.payroll.employee_id));
			}
		}
		for (const entry of entriesNeedingMarking) {
			await markAdjustmentsApplied(db, entry.payroll, entry.slipId);
		}
	}

	for (const entry of inserted) {
		await recordGenerationUse(db, entry.member, roster.month, options);
	}

	return results;
}

/**
 * Generate payroll slips for a list of specific employee IDs.
 *
 * Every requested id is checked against the shared monthly roster; an id that
 * is not eligible (or needs employment-date review, has a missing/ambiguous
 * agreement, missing explicit pay terms, unreviewed time or unevidenced
 * statutory inputs) is refused by name in `results.failures` instead of being
 * written, while valid colleagues still generate. This closes the
 * single/batch path as a bypass around Generate's roster.
 *
 * The caller holds the Payroll Run row lock; this takes the shared Employee
 * locks for exactly the requested ids, re-reads their current terms
 * `FOR UPDATE`, and writes each slip together with its exact source-qualified
 * agreement provenance and durable generation use. An existing slip is skipped
 * without repricing; any use-evidence failure aborts the batch for rollback.
 *
 * @param {number[]} employeeIds - Array of employee IDs
 * @param {string} month - Payroll month (YYYY-MM-01 format)
 * @param {boolean} includeBonus - Add the configured bonus
 * @param {number[]|null} bonusEmployeeIds - Limit the bonus to these employees
 * @param {object} options - `db`: caller's transaction connection;
 *   `payrollRunId`/`actorId` are recorded on the durable use evidence;
 *   `statutory`/`incomeTax`/`adjustmentsByEmployee` are the #511/#512/#515 seams
 * @returns {Promise<object>} Summary { success, failed, skipped, errors, failures }
 */
export async function generatePayrollSlipsBatch(
	employeeIds,
	month,
	includeBonus = false,
	bonusEmployeeIds = null,
	options = {}
) {
	if (!employeeIds || employeeIds.length === 0) {
		return { success: 0, failed: 0, skipped: 0, errors: [], failures: [] };
	}

	// Called without the route's transaction: own the month's write lock here so
	// a standalone call cannot write behind a finalized run or race Finalize.
	if (!options.db) {
		return withPayrollRunWriteLock(month, (db) =>
			generatePayrollSlipsBatch(
				employeeIds,
				month,
				includeBonus,
				bonusEmployeeIds,
				{ ...options, db }
			)
		);
	}

	const db = options.db;
	const numericIds = [];
	const seenIds = new Set();
	for (const value of employeeIds) {
		const id = Number(value);
		if (Number.isInteger(id) && id > 0 && !seenIds.has(id)) {
			seenIds.add(id);
			numericIds.push(id);
		}
	}

	// The run row lock is held; take the sorted Employee locks before reading
	// agreement terms. Only the requested ids are read and priced.
	const roster =
		numericIds.length > 0
			? await loadLockedEmployeeRoster(db, month, numericIds)
			: null;
	const memberMap = new Map(
		(roster?.members || []).map((member) => [
			Number(member.employee_id),
			member,
		])
	);
	const rosterMonth = roster?.month ?? month;

	// Check existing. A recorded slip is skipped, never repriced or re-used.
	const existingSet = new Set();
	if (numericIds.length > 0) {
		const ph = numericIds.map(() => '?').join(',');
		const [existingSlips] = await db.execute(
			`SELECT employee_id FROM payroll_slips WHERE month = ? AND employee_id IN (${ph})`,
			[rosterMonth, ...numericIds]
		);
		for (const row of existingSlips) {
			existingSet.add(Number(row.employee_id));
		}
	}

	const results = {
		success: 0,
		failed: 0,
		skipped: existingSet.size,
		errors: [],
		failures: [],
	};

	// Validate eligibility before pricing any time, so an ineligible request
	// cannot even be priced. Valid requests are then priced ascending.
	const pendingIds = [];
	const seenRequested = new Set();
	for (const employeeId of employeeIds) {
		const empId = Number(employeeId);
		const failureId = Number.isInteger(empId) && empId > 0 ? empId : employeeId;
		if (Number.isInteger(empId) && empId > 0 && seenRequested.has(empId)) {
			continue;
		}
		if (Number.isInteger(empId) && empId > 0) seenRequested.add(empId);
		if (Number.isInteger(empId) && empId > 0 && existingSet.has(empId)) {
			continue;
		}

		const member = memberMap.get(empId) || null;
		let refusal = null;
		try {
			refusal = payrollGenerationRefusal(member, failureId, rosterMonth);
		} catch (err) {
			recordFailure(
				results,
				generationFailure({
					employee_id: failureId,
					employee_name: member?.name ?? null,
					code: 'payroll_provenance_missing',
					message: err.message,
				})
			);
			continue;
		}
		if (refusal) {
			recordFailure(
				results,
				generationFailure({
					employee_id: failureId,
					employee_name: member?.name ?? null,
					code: refusal.code,
					message: refusal.message,
				})
			);
			continue;
		}
		pendingIds.push(empId);
	}

	if (pendingIds.length === 0) {
		return results;
	}

	// The loader locked these Employees ascending; keep pricing, inserts and
	// use evidence in that same order.
	pendingIds.sort((left, right) => left - right);

	for (const empId of pendingIds) {
		const member = memberMap.get(empId);

		let payroll;
		let insertedSlipId = null;
		try {
			// If bonusEmployeeIds is provided, only include bonus for those specific employees
			const empIncludeBonus =
				includeBonus &&
				(bonusEmployeeIds === null || bonusEmployeeIds.includes(empId));
			const draft = await loadPayrollDraftCalculation(db, member, rosterMonth, {
				includeBonus: empIncludeBonus,
				statutory: perEmployeeSeamValue(options.statutory, empId),
				incomeTax: perEmployeeSeamValue(options.incomeTax, empId),
				adjustments:
					options.adjustmentsByEmployee?.[empId] ??
					perEmployeeSeamValue(options.adjustments, empId),
			});
			if (draft.status === 'blocked' || !draft.slip) {
				const first = draft.blockers[0] ?? null;
				recordFailure(
					results,
					generationFailure({
						employee_id: empId,
						employee_name: member?.name ?? null,
						code: first?.code ?? 'payroll_draft_blocked',
						message:
							first?.message ??
							`Payroll for employee ${empId} cannot be generated for ${rosterMonth}.`,
						blockers: draft.blockers,
					})
				);
				continue;
			}
			payroll = draft.slip;
			const [insertResult] = await db.execute(
				INSERT_SLIP_SQL,
				payrollToParams(payroll, member)
			);
			insertedSlipId = insertResult?.insertId;
		} catch (err) {
			if (err.code === 'ER_DUP_ENTRY') results.skipped++;
			else {
				recordFailure(
					results,
					generationFailure({
						employee_id: empId,
						employee_name: member?.name ?? null,
						code: err.code ?? 'payroll_generation_failed',
						message: err.message,
					})
				);
			}
			continue;
		}

		results.success++;
		// Same transaction as the insert: consume the priced adjustments and
		// record the use evidence; either failure must abort the batch (outside
		// the insert try above) so neither the slip nor a partial marking or
		// protection set is committed.
		await markAdjustmentsApplied(db, payroll, insertedSlipId);
		await recordGenerationUse(db, member, rosterMonth, options);
	}

	return results;
}

const payrollCalculator = {
	getEffectivePayrollSchedule,
	getEmployeeAttendance,
	calculateEmployeePayroll,
	calculateEmployeePayrollDraft,
	generatePayrollSlip,
	generatePayrollSlipsBatch,
	generateMonthlyPayroll,
	payrollGenerationRefusal,
};

export default payrollCalculator;
