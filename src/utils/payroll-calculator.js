/**
 * Payroll Calculator Utility
 * ---------------------------
 * Uses frozen PAYROLL_CONFIG to calculate all salary components
 * Integrates with core payroll tables:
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
	monthlyProration,
	normalizeSalaryProfile,
} from './payroll-calculation';
import { sumLoggedHoursForMonth } from '@/lib/logged-hours';
import { resolveLoggedHoursEmployeeId } from '@/lib/logged-hours-source';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { pricedFromOf } from '@/lib/payroll-slip-provenance';
import {
	loadLatestTimesheetSubmission,
	loadMonthTimesheetSubmissions,
} from '@/server/timesheet-submission/store';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	hasPendingAdditionalSalaries,
	syncDraftAdditionalSalaries,
} from '@/server/payroll-corrections/apply';
import {
	lockSalaryEmployees,
	recordSalaryAgreementUse,
} from '@/lib/salary-profile-store';
import {
	withPayrollRunWriteLock,
	reviewPayrollRoster,
	salaryIssueOf,
	salaryIssueLabel,
	SALARY_ISSUE,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	generateActivatedMonthlyPayroll,
	generateActivatedPayrollBatch,
	generateActivatedPayrollSlip,
	payrollGenerationPeriodStart,
	resolvePayrollGenerationActivation,
} from '@/server/payroll/generation-wiring';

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
 * The month's confirmed unpaid leave as dated working-day fractions: an
 * Unpaid Leave / Leave Without Pay Record by its application fraction (a
 * legacy full-day row is 1), and a Half Day by its authored unpaid fraction —
 * a legacy Half Day with no authored fraction keeps its half day. Ordinary
 * attendance, a missing punch and a failed read contribute nothing: payroll
 * never invents an absence.
 * @param {Array<object>} records
 * @returns {Array<{date: string, days: number}>}
 */
function unpaidLeaveOf(records) {
	const evidence = [];
	for (const record of records || []) {
		const rawDate = record?.attendance_date;
		const date =
			rawDate instanceof Date
				? rawDate.toISOString().slice(0, 10)
				: String(rawDate ?? '').slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
		const leaveDays = applicationLeaveDays(record);
		const status = String(record.status || '').toUpperCase();
		let days = 0;
		if (status === 'UL' || status === 'LWP') days = leaveDays ?? 1;
		else if (status === 'HD')
			days = leaveDays && leaveDays > 0 ? leaveDays : 0.5;
		if (days > 0) evidence.push({ date, days });
	}
	return evidence;
}

/** The employment-window proration of one monthly member's attendance. */
function attendanceWithProration(member, month, attendance) {
	if (!attendance) return attendance;
	const proration = monthlyProration({
		month,
		holidayDates: (attendance.holidayList || []).map((holiday) => holiday.date),
		employmentStart: member?.employment_start ?? null,
		employmentEnd: member?.employment_end ?? null,
		unpaidLeave: attendance.unpaidLeave || [],
	});
	return proration ? { ...attendance, proration } : attendance;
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
        leave_days,
        attendance_date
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
			// Dated confirmed unpaid fractions for the Agreed Monthly Gross
			// proration; ordinary presence and missing punches are not evidence.
			unpaidLeave: unpaidLeaveOf(records),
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
	}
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
 * Salary readiness is distinct from employment dates: no covering agreement,
 * competing covering agreements, a missing CTC and an invalid CTC are four
 * different refusals. An explicit zero CTC is resolved, never treated as
 * missing.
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

	if (
		salaryIssue === SALARY_ISSUE.MISSING_CTC ||
		salaryIssue === SALARY_ISSUE.INVALID_CTC
	) {
		const missing = salaryIssue === SALARY_ISSUE.MISSING_CTC;
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: ${salaryIssueLabel(salaryIssue)}. ${
				missing
					? 'Enter an explicit monthly CTC (zero is valid).'
					: 'Correct the invalid monthly CTC.'
			}`,
			{
				status: 422,
				code: missing ? 'payroll_ctc_missing' : 'payroll_ctc_invalid',
				reviewReason: salaryIssue,
				employeeId,
			}
		);
	}

	if (salaryIssue === SALARY_ISSUE.AGREED_AMOUNT_MISSING) {
		const hourly = payTermsOf(member.salary_profile).pay_basis === 'hourly';
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the ${
				hourly ? 'hourly' : 'monthly'
			} agreement has no ${
				hourly ? 'Agreed Hourly Wage' : 'Agreed Monthly Gross'
			}. Enter the agreed amount before generating payroll.`,
			{
				status: 422,
				code: 'payroll_agreed_amount_missing',
				reviewReason: salaryIssue,
				employeeId,
			}
		);
	}

	if (salaryIssue === SALARY_ISSUE.AGREED_TERMS_UNREVIEWED) {
		return new PayrollGenerationError(
			`${who} cannot be paid for ${month}: the Salary Profile has no reviewed Pay Basis and agreed amount. Record the agreed terms before generating payroll at or after the cutover month.`,
			{
				status: 422,
				code: 'payroll_agreed_terms_unreviewed',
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

	return null;
}

/**
 * A currently payrolled Timesheet version must never price a second Payroll
 * Slip. The stored row means a submitted slip already recorded those hours;
 * `payroll_slips.timesheet_submission_id` and the one-slip-per-month unique key
 * are the duplicate guards, and this is the named refusal when they disagree.
 */
function payrolledTimesheetRefusal(
	member,
	profile,
	submission,
	employeeId,
	month
) {
	if (submission?.status !== 'payrolled') return null;
	if (payTermsOf(profile || member?.salary_profile).pay_basis !== 'hourly') {
		return null;
	}
	const who = member?.name
		? `${member.name} (${member.employee_code})`
		: `Employee ${employeeId}`;
	const slip =
		submission.payroll_slip_id !== null &&
		submission.payroll_slip_id !== undefined
			? ` to Payroll Slip #${submission.payroll_slip_id}`
			: '';
	return new PayrollGenerationError(
		`${who} cannot be paid for ${month}: Timesheet version ${submission.version} is already payrolled${slip}. A Timesheet backs only one Payroll Slip.`,
		{
			status: 422,
			code: 'payroll_timesheet_payrolled',
			employeeId: Number(employeeId),
		}
	);
}

/**
 * Calculate complete payroll breakdown for an employee.
 * Links the Salary Profile with the month's attendance calendar and the
 * hours logged in Project Activity Assignments: Gross is the CTC apportioned
 * over the month's payable hours and paid at the hours actually logged.
 *
 * The profile is the one the shared monthly roster selected at
 * max(month start, employment start); callers inside a transaction pass their
 * connection (and may pass the already-loaded roster) so reads see the roster
 * that will be frozen. No profile argument means the roster is loaded here.
 * @param {number} employeeId - Employee ID
 * @param {Date|string} month - Payroll month (YYYY-MM-01 format)
 * @param {object} options - Optional settings
 * @param {object} options.db - Existing connection (owned by the caller)
 * @param {object} options.roster - Already-loaded PayrollRunRoster
 * @param {object} options.salaryProfile - Roster-selected profile
 * @param {boolean} options.include_bonus - Whether to include bonus (default: false)
 * @param {number} options.loggedHours - Override the month's logged hours (preview/tests)
 * @returns {Promise<object>} Complete payroll breakdown, or null without a profile
 */
export async function calculateEmployeePayroll(
	employeeId,
	month,
	options = {}
) {
	const includeBonus =
		options.include_bonus === true || options.includeBonus === true;
	const ownsConnection = !options.db;
	const db = options.db || (await dbConnect());

	try {
		let profile = options.salaryProfile ?? null;
		let member = options.member ?? null;
		if (!profile) {
			const roster = options.roster || (await loadPayrollRunRoster(db, month));
			member = findRosterMember(roster, employeeId);
			profile = member && !member.issue ? member.salary_profile : null;
		} else if (!member && options.roster) {
			member = findRosterMember(options.roster, employeeId);
		}

		if (!profile) return null;

		const terms = payTermsOf(profile);
		const hourly = terms.pay_basis === 'hourly';
		const [payrollSchedule, attendance, loggedHours, submission] =
			await Promise.all([
				options.payrollSchedule ||
					options.schedule ||
					getEffectivePayrollSchedule(month, db),
				options.attendance || getEmployeeAttendance(employeeId, month, db),
				// An hourly wage never reads live logged hours; the submitted
				// Timesheet is the only hours evidence (ADR-0039).
				hourly
					? 0
					: options.loggedHours !== undefined
						? options.loggedHours
						: getEmployeeLoggedHours(employeeId, month, db),
				hourly
					? options.timesheetSubmission !== undefined
						? options.timesheetSubmission
						: loadLatestTimesheetSubmission(
								employeeId,
								// The submission business month is `YYYY-MM`; a payroll
								// month is the first day and must not fail the read.
								String(month).slice(0, 7),
								{ db }
							)
					: null,
			]);

		const refusal = payrolledTimesheetRefusal(
			member,
			profile,
			submission,
			employeeId,
			month
		);
		if (refusal) throw refusal;

		const snapshot = attendanceWithProration(member, month, {
			...attendance,
			loggedHours: Number(loggedHours) || 0,
			timesheet: submission,
		});

		return computePayroll(
			employeeId,
			month,
			profile,
			undefined,
			snapshot,
			includeBonus,
			payrollSchedule,
			options.overrides || options.manualOverrides || {}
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
	// The agreed Pay Basis the slip was priced from and its proration evidence
	// (#490, ADR-0039). NULL means the legacy CTC × Logged Hours formula.
	'pay_basis',
	'agreed_monthly_gross',
	'agreed_hourly_wage',
	'month_working_days',
	'employment_working_days',
	'unpaid_leave_days',
	'paid_working_days',
	// The submitted Timesheet version an hourly slip priced (#492). The id and
	// version are the stale-detection contract #493 compares; `payable_hours`
	// keeps the 4dp figure exactly as submitted, never a 2dp display value.
	'payable_hours',
	'timesheet_submission_id',
	'timesheet_submission_version',
	// The sources this draft was priced from (#493). A JSON snapshot of the
	// selected agreement, Timesheet version, employment window, and the
	// attendance/proration evidence used, so a later pay-relevant source change
	// can flag only this Employee's draft as stale. NULL on slips generated
	// before provenance was recorded.
	'priced_from',
];

const SLIP_PLACEHOLDER = `(${SLIP_INSERT_COLUMNS.map(() => '?').join(', ')})`;

const INSERT_SLIP_SQL = `INSERT INTO payroll_slips (
  ${SLIP_INSERT_COLUMNS.join(', ')}
) VALUES ${SLIP_PLACEHOLDER}`;

function payrollToParams(payroll, member = null) {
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
		n(payroll.attendance?.standard_working_days) || 26,
		n(payroll.attendance?.days_present) || 0,
		n(payroll.attendance?.days_absent) || 0,
		n(payroll.attendance?.days_leave) || 0,
		n(payroll.attendance?.payable_days) || 26,
		n(payroll.attendance?.lop_days) || 0,
		n(payroll.lop_deduction) || 0,
		n(payroll.attendance?.overtime_hours) || 0,
		n(payroll.full_month?.gross) || 0,
		n(payroll.pl_total) || 21,
		n(payroll.pl_used) || 0,
		n(payroll.pl_balance) || 21,
		payroll.payment_status || 'pending',
		payroll.remarks || null,
		n(member?.profile_id),
		member?.profile_source ?? null,
		member?.salary_type ?? null,
		n(payroll.pay_basis),
		n(payroll.agreed_monthly_gross),
		n(payroll.agreed_hourly_wage),
		n(payroll.proration?.month_working_days),
		n(payroll.proration?.employment_working_days),
		n(payroll.proration?.unpaid_leave_days),
		n(payroll.proration?.paid_working_days),
		n(payroll.payable_hours),
		n(payroll.timesheet_submission_id),
		n(payroll.timesheet_submission_version),
		JSON.stringify(pricedFromOf(payroll, member)),
	];
}

/**
 * The columns a recalculation writes over an existing draft slip (#493).
 *
 * Derived from SLIP_INSERT_COLUMNS so a new pricing column can never be added
 * to generation and forgotten by recalculation. Month, Employee, payment state
 * and remarks are the row's identity and lifecycle, not its price: a
 * recalculation updates this slip in place and never inserts a second one.
 */
const SLIP_PRICING_COLUMNS = SLIP_INSERT_COLUMNS.filter(
	(column) =>
		!['month', 'employee_id', 'payment_status', 'remarks'].includes(column)
);

export function buildSlipPricingUpdate(payroll, member = null) {
	const all = payrollToParams(payroll, member);
	const byColumn = new Map(
		SLIP_INSERT_COLUMNS.map((column, index) => [column, all[index]])
	);
	return {
		columns: SLIP_PRICING_COLUMNS,
		params: SLIP_PRICING_COLUMNS.map((column) => byColumn.get(column)),
	};
}

/**
 * The month's creation result lists, partitioned by the same readiness review
 * the run panel and Finalize use, so Generate cannot name different people
 * (stories 34–35). `created` and `failed` are supplied by the writer; these
 * are the already-existing and excluded halves.
 */
function creationPartition(roster, existingEmployeeIds) {
	const review = reviewPayrollRoster(
		roster,
		[...existingEmployeeIds].map((employee_id) => ({ employee_id }))
	);
	const summarize = (person) => ({
		employee_id: person.employee_id,
		employee_code: person.employee_code,
		name: person.name,
		reason: person.reason,
		reason_label: person.reason_label,
		detail: person.detail,
		fix: person.fix,
	});
	return {
		already_existing: review.people
			.filter((person) => person.has_slip)
			.map(summarize),
		excluded: review.people
			.filter(
				(person) =>
					!person.has_slip &&
					person.state === 'excluded' &&
					person.reason !== 'missing_slip'
			)
			.map(summarize),
	};
}

/** One created Payroll Slip as the creation result names it. */
function createdEntry(payroll, member) {
	return {
		employee_id: payroll.employee_id,
		employee_code: member?.employee_code ?? null,
		name: member?.name ?? null,
		gross: payroll.gross,
		net_pay: payroll.net_pay,
	};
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

/**
 * The current Timesheet submission per hourly Employee, read once for a batch
 * on the caller's connection. Non-hourly members never read it: the legacy and
 * monthly formulas do not consume submitted work (ADR-0039).
 */
async function loadHourlyTimesheetSubmissions(
	db,
	month,
	memberMap,
	employeeIds
) {
	const wanted = new Set(
		employeeIds
			.filter(
				(employeeId) =>
					payTermsOf(memberMap.get(Number(employeeId))?.salary_profile)
						.pay_basis === 'hourly'
			)
			.map(Number)
	);
	if (wanted.size === 0) return new Map();
	// The submission business month is `YYYY-MM`; a payroll month is the first
	// day and must not silently read as no submissions.
	const rows = await loadMonthTimesheetSubmissions(String(month).slice(0, 7), {
		db,
	});
	const current = new Map();
	for (const row of rows) {
		if (wanted.has(Number(row.employee_id))) {
			current.set(Number(row.employee_id), row);
		}
	}
	return current;
}

async function syncSlipAdditionalSalaries(db, payroll, slipId, month, member) {
	const params = payrollToParams(payroll, member);
	const slip = { id: Number(slipId) };
	SLIP_INSERT_COLUMNS.forEach((column, index) => {
		slip[column] = params[index];
	});
	const sync = await syncDraftAdditionalSalaries(db, {
		slipId: Number(slipId),
		employeeId: Number(payroll.employee_id),
		month,
		slip,
	});
	Object.assign(payroll, sync.totals);
	return sync;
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
 * @param {number} employeeId - Employee ID
 * @param {Date|string} month - Payroll month (YYYY-MM-01 format)
 * @param {object} options - Existing connection / bonus options; `payrollRunId`
 *   and `actorId` are recorded on the durable use evidence
 * @returns {Promise<object>} Generated payroll slip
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

	// Activation gate (#501): PAYROLL_FRAPPE_START_MONTH (strict YYYY-MM)
	// names the first open period on the new calculator; at/after it a
	// covering validated settings row is also required. Either resolves
	// in the wiring on this same transaction — no caller company or
	// Payroll Period override is forwarded (stored selection evidence
	// only). Unset/pre-start keeps the legacy path below exactly as
	// before; malformed activation or invalid active settings evidence
	// is a named fail-closed blocker there, never a legacy fallback.
	const activation = await resolvePayrollGenerationActivation(
		db,
		payrollGenerationPeriodStart(month)
	);
	if (activation.kind !== 'missing') {
		const result = await generateActivatedPayrollSlip(db, requestedId, month, {
			activation,
			actorId: options.actorId ?? null,
		});
		if (result.kind === 'created') {
			return {
				id: result.slipId,
				employee_id: requestedId,
				month: result.month,
				created_at: new Date(),
			};
		}
		if (result.kind === 'already_exists') {
			throw new Error(
				`Payroll slip already exists for employee ${requestedId} for month ${month}`
			);
		}
		if (result.kind === 'not_candidate') {
			throw new PayrollGenerationError(
				`Employee ${requestedId} is not on the ${month} payroll roster, so no Payroll Slip can be generated.`,
				{
					status: 422,
					code: 'payroll_member_not_found',
					employeeId: requestedId,
				}
			);
		}
		const first = result.blocked[0];
		throw new PayrollGenerationError(
			first?.message ??
				`Payroll cannot be generated for employee ${requestedId}.`,
			{
				status: 422,
				code: first?.code ?? 'payroll_generation_blocked',
				reviewReason: first?.stage ?? null,
				employeeId: requestedId,
			}
		);
	}

	// The run row lock is held; take the Employee lock before reading terms.
	const roster = await loadLockedEmployeeRoster(db, month, [requestedId]);
	const member = findRosterMember(roster, requestedId);
	const refusal = payrollGenerationRefusal(member, requestedId, month);
	if (refusal) throw refusal;

	// An existing slip is never repriced and never re-used by a later generate.
	// Report the same conflict the insert's unique key would, without reading
	// the agreement terms a second time.
	const [existingSlips] = await db.execute(
		`SELECT id FROM payroll_slips WHERE month = ? AND employee_id = ? LIMIT 1`,
		[roster.month, requestedId]
	);
	if (existingSlips.length > 0) {
		throw new Error(
			`Payroll slip already exists for employee ${requestedId} for month ${month}`
		);
	}

	const payroll = await calculateEmployeePayroll(requestedId, roster.month, {
		...options,
		db,
		roster,
		salaryProfile: member.salary_profile,
	});

	if (!payroll) {
		throw new PayrollGenerationError(
			`No active salary profile found for employee ${requestedId}. Please set up salary structure first.`,
			{
				status: 400,
				code: 'payroll_profile_missing',
				employeeId: requestedId,
			}
		);
	}

	try {
		const [result] = await db.execute(
			INSERT_SLIP_SQL,
			payrollToParams(payroll, member)
		);

		// Same transaction: a failure here rolls the slip back with the use row.
		await syncSlipAdditionalSalaries(
			db,
			payroll,
			result.insertId,
			roster.month,
			member
		);
		await recordGenerationUse(db, member, roster.month, options);

		return {
			...payroll,
			id: result.insertId,
			created_at: new Date(),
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

// ═══════════════════════════════════════════════════════════════════
// BATCH HELPERS — fetch data for many employees in one DB round-trip
// ═══════════════════════════════════════════════════════════════════

/**
 * Fetch attendance records for a list of employee IDs for a given month
 * in a single query. Returns Map<employee_id, attendanceSummary>.
 * Integrates with holiday_master for accurate working days calculation.
 */
export async function batchGetAttendance(db, employeeIds, month) {
	// Get actual working days from holiday_master
	const workingDaysInfo = await getWorkingDaysForMonth(month, db);
	const standardWorkingDays = workingDaysInfo.workingDays;

	const defaultSummary = () => ({
		standardWorkingDays,
		daysPresent: standardWorkingDays,
		daysAbsent: 0,
		daysLeave: 0,
		weeklyOff: workingDaysInfo.sundays,
		holidays: workingDaysInfo.holidaysNotOnSunday,
		halfDays: 0,
		totalOvertimeHours: 0,
		hasAttendanceData: false,
		unpaidLeave: [],
		payableDays: standardWorkingDays,
		lopDays: 0,
		holidayList: workingDaysInfo.holidayList,
	});

	if (employeeIds.length === 0) return new Map();

	const placeholders = employeeIds.map(() => '?').join(',');
	const monthPrefix = month.substring(0, 7);

	const [records] = await db.execute(
		`SELECT employee_id, status, overtime_hours, is_weekly_off, leave_days,
            attendance_date
     FROM employee_attendance
     WHERE employee_id IN (${placeholders})
       AND DATE_FORMAT(attendance_date, '%Y-%m') = ?`,
		[...employeeIds, monthPrefix]
	);

	// Group by employee
	const grouped = new Map();
	for (const r of records) {
		if (!grouped.has(r.employee_id)) grouped.set(r.employee_id, []);
		grouped.get(r.employee_id).push(r);
	}

	const resultMap = new Map();

	for (const empId of employeeIds) {
		const empRecords = grouped.get(empId);
		if (!empRecords || empRecords.length === 0) {
			resultMap.set(empId, defaultSummary());
			continue;
		}

		const counts = createAttendanceCounts();
		for (const record of empRecords) addAttendanceRecord(counts, record);

		resultMap.set(empId, {
			standardWorkingDays,
			daysPresent: counts.daysPresent,
			daysAbsent: counts.daysAbsent,
			daysLeave: counts.daysLeave,
			weeklyOff: counts.weeklyOff + workingDaysInfo.sundays,
			holidays: counts.holidays + workingDaysInfo.holidaysNotOnSunday,
			halfDays: counts.halfDays,
			totalOvertimeHours: counts.totalOvertimeHours,
			hasAttendanceData: true,
			unpaidLeave: unpaidLeaveOf(empRecords),
			// Payable days = standard working days - explicit absences - half day
			// deductions. An application-backed unpaid HD already contributed its
			// fraction to daysAbsent, so only a legacy HD is deducted again here.
			payableDays:
				standardWorkingDays - counts.daysAbsent - counts.legacyHalfDays * 0.5,
			lopDays: counts.daysAbsent,
			holidayList: workingDaysInfo.holidayList,
		});
	}

	return resultMap;
}

/**
 * Logged project hours per employee for a payroll month. The effective
 * `daily_entries` projection includes legacy records and Work Period daily
 * attribution. The assignment's recorded employee id wins; otherwise ownership
 * comes from the linked account's `users.employee_id`. Display and login
 * identifiers never establish attribution. A month with no logged rows yields
 * 0 for that employee: hours alone decide pay.
 */
export async function batchGetLoggedHours(db, employeeIds, month) {
	const wanted = new Set(
		employeeIds.map((id) => Number(id)).filter((id) => Number.isFinite(id))
	);
	const totals = new Map();
	if (wanted.size === 0) return totals;

	const monthPrefix = String(month).substring(0, 7);
	const [assignments] = await db.execute(
		`SELECT uaa.employee_id, uaa.daily_entries,
            u.employee_id AS user_employee_id
     FROM logged_activity_assignments uaa
     LEFT JOIN users u ON u.id = uaa.user_id AND u.isDelete = 0
     WHERE uaa.status <> 'Cancelled'
       AND uaa.daily_entries IS NOT NULL AND uaa.daily_entries NOT IN ('', '[]')`
	);
	if (assignments.length === 0) return totals;

	for (const row of assignments) {
		const employeeId = resolveLoggedHoursEmployeeId(row);
		if (!employeeId || !wanted.has(employeeId)) continue;
		const hours = sumLoggedHoursForMonth([row.daily_entries], monthPrefix);
		if (hours > 0)
			totals.set(employeeId, (totals.get(employeeId) || 0) + hours);
	}

	for (const [employeeId, hours] of totals) {
		totals.set(employeeId, Math.round(hours * 100) / 100);
	}
	return totals;
}

/**
 * One employee's logged hours for a payroll month. Callers inside a
 * transaction pass their connection so the price reads the same snapshot.
 * The preview endpoint and single-slip generation price exactly what a
 * payroll run would.
 */
async function getEmployeeLoggedHours(employeeId, month, existingDb = null) {
	const db = existingDb || (await dbConnect());
	const ownsConnection = !existingDb;
	try {
		const totals = await batchGetLoggedHours(db, [employeeId], month);
		return totals.get(Number(employeeId)) || 0;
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
 * Compute payroll using the dependency-free calculation boundary. This is the
 * compatibility interface retained by existing server orchestration callers.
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
 * OPTIMIZED: uses batch DB queries + multi-row inserts.
 *
 * Membership comes only from `loadPayrollRunRoster`: an eligible employee is
 * one whose employment window covers a day of the month and who has a Salary
 * Profile selected at max(month start, employment start) — which is what lets
 * a mid-month joiner in and still prices an established employee from the
 * first-of-month agreement. Candidates needing employment-date review, a
 * missing/ambiguous agreement or an unpriceable CTC are not written here;
 * Finalize names them instead.
 *
 * The caller already holds the Payroll Run row lock. The loader establishes a
 * stable candidate population, locks those Employees ascending, and re-reads
 * their current terms `FOR UPDATE` before anything is priced. Each successful
 * slip insert records exact source-qualified agreement use on the same
 * connection; any failure rolls the whole batch back.
 *
 * @param {string} month - Payroll month (YYYY-MM-01 format)
 * @param {string|null} salaryType - Optional salary type filter
 * @param {boolean} includeBonus - Add the configured bonus
 * @param {number[]|null} bonusEmployeeIds - Limit the bonus to these employees
 * @param {object} options - `db`: caller's transaction connection;
 *   `payrollRunId`/`actorId` are recorded on the durable use evidence
 * @returns {Promise<object>} Summary of generation results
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
	// Activation gate (#501), as in generatePayrollSlip: the env start
	// month plus covering validated settings hands the whole run to the
	// Frappe-calculator wiring on this same transaction (its result adds
	// a `blocked` summary field and preserves every legacy summary
	// field — one pricing path per run, never mixed); unset/pre-start
	// keeps the legacy path below. No caller company/Payroll Period
	// override is forwarded. Bonus flags are legacy-only pricing inputs
	// and do not reach the activated calculator.
	const activation = await resolvePayrollGenerationActivation(
		db,
		payrollGenerationPeriodStart(month)
	);
	if (activation.kind !== 'missing') {
		return generateActivatedMonthlyPayroll(db, month, salaryType, {
			activation,
			actorId: options.actorId ?? null,
		});
	}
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

	// ── 1. Eligible roster members for this stream ──
	// Stream membership lives on the selected Salary Profile, not on
	// employees.employee_type, so both Payroll and Contract agreements are
	// covered unless the caller filters one. A salary readiness issue (no
	// agreement, competing agreements, missing/invalid CTC) is never priced as
	// zero and never silently becomes a generated slip.
	const employees = roster.members
		.filter(
			(member) =>
				!member.issue && member.salary_profile && salaryIssueOf(member) === null
		)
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
		.map((member) => ({
			employee_id: member.employee_id,
			name: member.name,
		}));

	if (employees.length === 0) {
		return {
			month: roster.month,
			total: 0,
			success: 0,
			failed: 0,
			skipped: 0,
			errors: [],
			created: [],
			...creationPartition(roster, []),
		};
	}

	const employeeIds = employees.map((e) => e.employee_id);
	const employeeNameMap = new Map(
		employees.map((e) => [e.employee_id, e.name])
	);
	const memberMap = new Map(
		roster.members.map((member) => [Number(member.employee_id), member])
	);

	// ── 2. Check for existing slips (skip duplicates in bulk) ──
	const phExisting = employeeIds.map(() => '?').join(',');
	const [existingSlips] = await db.execute(
		`SELECT employee_id FROM payroll_slips WHERE month = ? AND employee_id IN (${phExisting})`,
		[roster.month, ...employeeIds]
	);
	const existingSet = new Set(existingSlips.map((r) => r.employee_id));
	const newIds = employeeIds.filter((id) => !existingSet.has(id));

	const results = {
		month: roster.month,
		total: employees.length,
		success: 0,
		failed: 0,
		skipped: existingSet.size,
		errors: [],
	};

	if (newIds.length === 0) {
		return {
			...results,
			created: [],
			...creationPartition(roster, existingSet),
		};
	}

	// ── 3. Batch-fetch effective schedules, attendance, hours and the current
	// Timesheet submission of each hourly member ──
	const payrollSchedule = await getEffectivePayrollSchedule(roster.month, db);
	const attendanceMap = await batchGetAttendance(db, newIds, roster.month);
	const hoursMap = await batchGetLoggedHours(db, newIds, roster.month);
	const submissions = await loadHourlyTimesheetSubmissions(
		db,
		roster.month,
		memberMap,
		newIds
	);

	// ── 4. Compute all payrolls in memory and batch-insert ──
	const BATCH_SIZE = 50;
	const toInsert = [];

	for (const empId of newIds) {
		const member = memberMap.get(Number(empId));
		const profile = member?.salary_profile;
		if (!profile) {
			results.failed++;
			results.errors.push({
				employee_id: empId,
				name: employeeNameMap.get(empId),
				error: `No active salary profile found for employee ${empId}`,
			});
			continue;
		}

		const submission = submissions.get(Number(empId)) ?? null;
		const timesheetRefusal = payrolledTimesheetRefusal(
			member,
			profile,
			submission,
			empId,
			roster.month
		);
		if (timesheetRefusal) {
			results.failed++;
			results.errors.push({
				employee_id: empId,
				name: employeeNameMap.get(empId),
				employee_code: member.employee_code,
				reason: timesheetRefusal.code,
				error: timesheetRefusal.message,
			});
			continue;
		}

		const defaultAtt = {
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
			unpaidLeave: [],
			holidayList: [],
		};
		const attendance = attendanceWithProration(member, roster.month, {
			...(attendanceMap.get(empId) || defaultAtt),
			loggedHours: hoursMap.get(empId) || 0,
			timesheet: submission,
		});

		try {
			// If bonusEmployeeIds is provided, only include bonus for those specific employees
			const empIncludeBonus =
				includeBonus &&
				(bonusEmployeeIds === null || bonusEmployeeIds.includes(empId));
			const payroll = computePayroll(
				empId,
				roster.month,
				profile,
				undefined,
				attendance,
				empIncludeBonus,
				payrollSchedule
			);
			toInsert.push({ payroll, member });
		} catch (err) {
			results.failed++;
			results.errors.push({
				employee_id: empId,
				name: employeeNameMap.get(empId),
				error: err.message,
			});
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
					await db.execute(
						INSERT_SLIP_SQL,
						payrollToParams(entry.payroll, entry.member)
					);
					results.success++;
					inserted.push(entry);
				} catch (singleErr) {
					if (singleErr.code === 'ER_DUP_ENTRY') {
						results.skipped++;
					} else {
						results.failed++;
						results.errors.push({
							employee_id: entry.payroll.employee_id,
							name: employeeNameMap.get(entry.payroll.employee_id),
							error: singleErr.message,
						});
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
	if (
		inserted.length > 0 &&
		(await hasPendingAdditionalSalaries(
			db,
			inserted.map((entry) => entry.member.employee_id),
			roster.month
		))
	) {
		const ids = inserted.map((entry) => entry.member.employee_id);
		const [slipRows] = await db.execute(
			`SELECT id, employee_id FROM payroll_slips
			  WHERE month = ? AND employee_id IN (${ids.map(() => '?').join(',')})`,
			[roster.month, ...ids]
		);
		const idByEmployee = new Map(
			slipRows.map((row) => [Number(row.employee_id), Number(row.id)])
		);
		for (const entry of inserted) {
			const slipId = idByEmployee.get(Number(entry.member.employee_id));
			if (!slipId) {
				throw new Error(
					`Generated Payroll Slip for Employee ${entry.member.employee_id} could not be read back`
				);
			}
			await syncSlipAdditionalSalaries(
				db,
				entry.payroll,
				slipId,
				roster.month,
				entry.member
			);
		}
	}
	for (const entry of inserted) {
		await recordGenerationUse(db, entry.member, roster.month, options);
	}

	return {
		...results,
		created: inserted.map(({ payroll, member }) =>
			createdEntry(payroll, member)
		),
		...creationPartition(roster, existingSet),
	};
}

/**
 * Generate payroll slips for a list of specific employee IDs.
 * OPTIMIZED: batch-fetches data and inserts in bulk.
 *
 * Every requested id is checked against the shared monthly roster; an id that
 * is not eligible (or needs employment-date review, has a missing/ambiguous
 * agreement or an unpriceable CTC) is refused by name instead of being
 * written. This closes the single/batch path as a bypass around Generate's
 * roster.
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
 *   `payrollRunId`/`actorId` are recorded on the durable use evidence
 * @returns {Promise<object>} Summary { success, failed, skipped, errors }
 */
export async function generatePayrollSlipsBatch(
	employeeIds,
	month,
	includeBonus = false,
	bonusEmployeeIds = null,
	options = {}
) {
	if (!employeeIds || employeeIds.length === 0) {
		return {
			success: 0,
			failed: 0,
			skipped: 0,
			errors: [],
			created: [],
			already_existing: [],
			excluded: [],
		};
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
	// Activation gate (#501), as in generateMonthlyPayroll: the env start
	// month plus covering validated settings hands the batch to the
	// activated wiring on this transaction (stored selection evidence
	// only, no caller company/Payroll Period override); unset/pre-start
	// keeps the legacy batch below.
	const activation = await resolvePayrollGenerationActivation(
		db,
		payrollGenerationPeriodStart(month)
	);
	if (activation.kind !== 'missing') {
		return generateActivatedPayrollBatch(db, employeeIds, month, {
			activation,
			actorId: options.actorId ?? null,
		});
	}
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
		created: [],
		already_existing: [],
		excluded: [],
	};

	// Validate before reading the month's attendance/hours, so an ineligible
	// request cannot even be priced.
	const pendingIds = [];
	for (const employeeId of employeeIds) {
		const empId = Number(employeeId);
		if (Number.isInteger(empId) && empId > 0 && existingSet.has(empId)) {
			continue;
		}

		const member = memberMap.get(empId) || null;
		const refusal = payrollGenerationRefusal(
			member,
			Number.isInteger(empId) && empId > 0 ? empId : employeeId,
			rosterMonth
		);
		if (refusal) {
			results.failed++;
			results.errors.push({
				employee_id: Number.isInteger(empId) && empId > 0 ? empId : employeeId,
				name: member?.name,
				employee_code: member?.employee_code,
				reason: refusal.code,
				review_reason: refusal.reviewReason,
				error: refusal.message,
			});
			continue;
		}
		pendingIds.push(empId);
	}

	if (pendingIds.length === 0) {
		return {
			...results,
			...creationPartition(roster, existingSet),
		};
	}

	// The loader locked these Employees ascending; keep inserts and use
	// evidence in that same order.
	pendingIds.sort((left, right) => left - right);

	// Batch-fetch effective schedules, attendance, hours and the current
	// Timesheet submission of each hourly member from the same locked
	// transaction snapshot.
	const payrollSchedule = await getEffectivePayrollSchedule(rosterMonth, db);
	const attendanceMap = await batchGetAttendance(db, pendingIds, rosterMonth);
	const hoursMap = await batchGetLoggedHours(db, pendingIds, rosterMonth);
	const submissions = await loadHourlyTimesheetSubmissions(
		db,
		rosterMonth,
		memberMap,
		pendingIds
	);

	for (const empId of pendingIds) {
		const member = memberMap.get(empId);
		const profile = member?.salary_profile;
		if (!profile) {
			// Refused above; kept as a guard against a roster changing mid-flight.
			results.failed++;
			results.errors.push({
				employee_id: empId,
				error: `No active salary profile found for employee ${empId}`,
			});
			continue;
		}

		const submission = submissions.get(Number(empId)) ?? null;
		const timesheetRefusal = payrolledTimesheetRefusal(
			member,
			profile,
			submission,
			empId,
			rosterMonth
		);
		if (timesheetRefusal) {
			results.failed++;
			results.errors.push({
				employee_id: empId,
				name: member.name,
				employee_code: member.employee_code,
				reason: timesheetRefusal.code,
				error: timesheetRefusal.message,
			});
			continue;
		}

		const defaultAtt = {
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
		};
		const attendance = attendanceWithProration(member, rosterMonth, {
			...(attendanceMap.get(empId) || defaultAtt),
			loggedHours: hoursMap.get(empId) || 0,
			timesheet: submission,
		});

		let payroll;
		let slipId = null;
		try {
			// If bonusEmployeeIds is provided, only include bonus for those specific employees
			const empIncludeBonus =
				includeBonus &&
				(bonusEmployeeIds === null || bonusEmployeeIds.includes(empId));
			payroll = computePayroll(
				empId,
				rosterMonth,
				profile,
				undefined,
				attendance,
				empIncludeBonus,
				payrollSchedule
			);
			const [inserted] = await db.execute(
				INSERT_SLIP_SQL,
				payrollToParams(payroll, member)
			);
			slipId = inserted.insertId;
		} catch (err) {
			if (err.code === 'ER_DUP_ENTRY') results.skipped++;
			else {
				results.failed++;
				results.errors.push({ employee_id: empId, error: err.message });
			}
			continue;
		}

		// Same transaction as the insert: a failure here aborts the batch so
		// neither the slip nor its Additional Salary reservation is partial.
		await syncSlipAdditionalSalaries(db, payroll, slipId, rosterMonth, member);
		results.success++;
		results.created.push(createdEntry(payroll, member));
		await recordGenerationUse(db, member, rosterMonth, options);
	}

	return {
		...results,
		...creationPartition(roster, existingSet),
	};
}

const payrollCalculator = {
	getEffectivePayrollSchedule,
	getEmployeeAttendance,
	calculateEmployeePayroll,
	generatePayrollSlip,
	generatePayrollSlipsBatch,
	generateMonthlyPayroll,
	payrollGenerationRefusal,
};

export default payrollCalculator;
