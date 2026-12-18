/**
 * Reusable payroll-time loader: one employee, one month, day minutes with
 * sources, evidence, HR confirmations, and blockers.
 *
 * Day inputs come from the Timesheet Report itself (`fetchTimesheetData`:
 * `buildDays` attendance matrix plus Effective Daily Entries project rows),
 * so payroll review and the printed timesheet can never disagree about a
 * day's status or logged time. The loader adds the employment window, the
 * stored HR confirmations, and the pure classifier in `classify.ts`.
 *
 * Callers pricing payroll should read `totals.payable_minutes` — it is
 * `null` while any day still needs review, never a partial sum and never a
 * silent zero for missing time.
 */

import { query as poolQuery } from '@/utils/database';
import {
	fetchTimesheetData,
	monthBounds,
	type TimesheetData,
} from '@/app/reports/timesheet-report/data-source';
import { resolveEmploymentDates } from '@/lib/payroll-run-roster';
import {
	loadSalaryProfileResolution,
	type SalaryDirectoryDb,
} from '@/lib/salary-profile-directory';
import {
	normalizeSalaryMonth,
	salaryPeriodBounds,
} from '@/lib/salary-profile-timeline';
import { payTermsOf, type SalaryPayTerms } from '@/lib/salary-pay-terms';
import {
	calculateMonthlyPreview,
	monthlyEarningComponentsOf,
	proratedBasicPlusDaForOvertime,
} from '@/server/payroll-monthly/calculate';
import {
	classifyPayrollTime,
	type PayrollTimeClassification,
	type PayrollTimeConfirmation,
	type PayrollTimeProjectEvidence,
} from './classify';
import {
	basicPlusDaOf,
	buildOvertimePreview,
	type PayrollOvertimeAgreementInfo,
	type PayrollOvertimeBlocker,
	type PayrollOvertimePreview,
} from './overtime';
import {
	clearPayrollTimeConfirmation,
	confirmationMinutes,
	PayrollTimeError,
	readPayrollTimeConfirmations,
	selectConfirmationTargets,
	writePayrollTimeConfirmation,
	type ConfirmPayrollTimeInput,
	type PayrollTimeExecutor,
} from './reviews';

export { PayrollTimeError };
export type { PayrollTimeExecutor };
export * from './classify';
export * from './overtime';
export type { ConfirmPayrollTimeInput };

export interface PayrollTimeReview extends PayrollTimeClassification {
	employee: {
		id: number;
		employee_id: string;
		name: string;
	};
}

export interface PayrollEmploymentRow {
	status: string | null;
	joining_date: string | null;
	hire_date: string | null;
	exit_date: string | null;
}

type DbRow = Record<string, unknown>;

function rowText(row: DbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value);
}

const EMPLOYMENT_SQL = `SELECT status,
       DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date,
       DATE_FORMAT(hire_date, '%Y-%m-%d') AS hire_date,
       DATE_FORMAT(exit_date, '%Y-%m-%d') AS exit_date
FROM employees
WHERE id = ? AND isDelete = 0`;

async function readEmploymentRow(
	executor: PayrollTimeExecutor | null | undefined,
	employeeId: number
): Promise<PayrollEmploymentRow | null> {
	const [rows] = executor
		? await executor.query(EMPLOYMENT_SQL, [employeeId])
		: await poolQuery(EMPLOYMENT_SQL, [employeeId]);
	const first = (rows as DbRow[])[0];
	if (!first) return null;
	return {
		status: rowText(first, 'status'),
		joining_date: rowText(first, 'joining_date'),
		hire_date: rowText(first, 'hire_date'),
		exit_date: rowText(first, 'exit_date'),
	};
}

/**
 * Compose one classified month from already-fetched inputs. Exported for
 * tests and for callers that already hold a Timesheet Report payload; the
 * loader below is the normal entry point.
 */
export function buildPayrollTimeReview(input: {
	timesheet: TimesheetData;
	employment: PayrollEmploymentRow;
	confirmationsByDate: Record<string, PayrollTimeConfirmation>;
}): PayrollTimeReview {
	const bounds = monthBounds(input.timesheet.month);
	if (!bounds || !input.timesheet.employee) {
		throw new PayrollTimeError(404, 'employee_not_found', 'Employee not found');
	}
	const resolved = resolveEmploymentDates(
		input.employment,
		bounds.start,
		bounds.end
	);

	const projectMinutesByDate: Record<string, number> = {};
	const projectEvidenceByDate: Record<string, PayrollTimeProjectEvidence[]> =
		{};
	for (const project of input.timesheet.projects) {
		for (const [date, hours] of Object.entries(project.days)) {
			if (!Number.isFinite(hours) || hours <= 0) continue;
			const minutes = Math.round(hours * 60);
			if (minutes <= 0) continue;
			projectMinutesByDate[date] = (projectMinutesByDate[date] ?? 0) + minutes;
			(projectEvidenceByDate[date] ??= []).push({
				project_code: project.project_code,
				project_name: project.project_name,
				activity_name: project.activity_name,
				minutes,
			});
		}
	}
	for (const evidence of Object.values(projectEvidenceByDate)) {
		evidence.sort(
			(a, b) =>
				a.project_code.localeCompare(b.project_code) ||
				a.activity_name.localeCompare(b.activity_name)
		);
	}

	const classification = classifyPayrollTime({
		month: input.timesheet.month,
		days: input.timesheet.days,
		projectMinutesByDate,
		projectEvidenceByDate,
		employmentStart: resolved.start,
		employmentEnd: resolved.end,
		employmentInvalid: resolved.issue === 'employment_dates_invalid',
		confirmationsByDate: input.confirmationsByDate,
		// Payroll prices overtime as every minute above eight hours
		// (#507/#509): the review classifies at the same fixed 480-minute
		// split regardless of the configurable Timesheet standard day.
		standardMinutesPerDay: 480,
	});

	return {
		...classification,
		employee: {
			id: input.timesheet.employee.id,
			employee_id: input.timesheet.employee.employee_id,
			name: input.timesheet.employee.name,
		},
	};
}

/**
 * Load one employee/month of payroll time. `executor` (a caller transaction)
 * is used for the employment and confirmation reads; the Timesheet Report
 * inputs always come from `fetchTimesheetData`'s own reads, so review and
 * timesheet agree by construction.
 */
export async function loadPayrollTime(
	employeeId: number,
	month: string,
	executor?: PayrollTimeExecutor
): Promise<PayrollTimeReview> {
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		throw new PayrollTimeError(
			400,
			'invalid_input',
			'employee_id must be a positive integer'
		);
	}
	if (!monthBounds(month)) {
		throw new PayrollTimeError(
			400,
			'invalid_month',
			'month must be a YYYY-MM month'
		);
	}

	const timesheet = await fetchTimesheetData(employeeId, month);
	if (!timesheet.employee) {
		throw new PayrollTimeError(404, 'employee_not_found', 'Employee not found');
	}

	// Sequential: a caller transaction is one connection and cannot run
	// these reads in parallel.
	const employment = await readEmploymentRow(executor, employeeId);
	const confirmationsByDate = await readPayrollTimeConfirmations(
		executor,
		employeeId,
		month
	);
	if (!employment) {
		throw new PayrollTimeError(404, 'employee_not_found', 'Employee not found');
	}

	return buildPayrollTimeReview({
		timesheet,
		employment,
		confirmationsByDate,
	});
}

/**
 * Confirm fallback minutes or genuine zeros for one employee/month, then
 * return the refreshed review. `date` confirms one day; omitting it
 * confirms every day currently eligible for the outcome. Writes go through
 * the caller's executor (the route's transaction).
 */
export async function confirmPayrollTime(
	executor: PayrollTimeExecutor,
	input: ConfirmPayrollTimeInput
): Promise<PayrollTimeReview> {
	const current = await loadPayrollTime(
		input.employeeId,
		input.month,
		executor
	);
	const targets = selectConfirmationTargets(
		current.days,
		input.outcome,
		input.date
	);
	const dayByDate = new Map(current.days.map((day) => [day.date, day]));

	for (const target of targets) {
		const classified = dayByDate.get(target.date);
		if (!classified) continue;
		await writePayrollTimeConfirmation(executor, {
			employeeId: input.employeeId,
			month: input.month,
			date: target.date,
			outcome: input.outcome,
			minutes: confirmationMinutes(classified.candidate_minutes, input.outcome),
			inputFingerprint: classified.input_fingerprint,
			actorUserId: input.actorUserId,
			note: input.note ?? null,
		});
	}

	return loadPayrollTime(input.employeeId, input.month, executor);
}

/** Clear one day's confirmation and return the refreshed review. */
export async function clearPayrollTime(
	executor: PayrollTimeExecutor,
	input: { employeeId: number; month: string; date: string }
): Promise<PayrollTimeReview> {
	await clearPayrollTimeConfirmation(
		executor,
		input.employeeId,
		input.month,
		input.date
	);
	return loadPayrollTime(input.employeeId, input.month, executor);
}

interface OvertimeAgreementResolution {
	profile: Record<string, unknown> | null;
	payTerms: SalaryPayTerms;
	basicPlusDa: number | null;
	agreement: PayrollOvertimeAgreementInfo | null;
	agreementBlocker: PayrollOvertimeBlocker | null;
}

/**
 * Resolve the explicit Pay Basis terms of the one Salary Profile covering
 * the month, through the shared requested-period resolver: a future-only
 * agreement never stands in for the month, and competing agreements are
 * ambiguous rather than guessed. No agreement means no agreed terms, so
 * the preview names that gap instead of inventing rates from CTC.
 */
async function resolveOvertimeAgreement(
	executor: PayrollTimeExecutor | undefined,
	employeeId: number,
	month: string
): Promise<OvertimeAgreementResolution> {
	const bounds = salaryPeriodBounds(month);
	const db: SalaryDirectoryDb = {
		execute: (sql, params) =>
			executor
				? executor.query(sql, params ? [...params] : undefined)
				: poolQuery(sql, params ? [...params] : []),
	};
	const resolution = await loadSalaryProfileResolution(db, employeeId, {
		period: {
			kind: 'month',
			date: null,
			month: normalizeSalaryMonth(month),
			start: bounds.start,
			end: bounds.end,
		},
	});
	if (resolution?.state === 'selected' && resolution.pay_terms) {
		return {
			profile: resolution.profile,
			payTerms: resolution.pay_terms,
			basicPlusDa: basicPlusDaOf(resolution.profile),
			agreement: {
				state: 'selected',
				source: resolution.source,
				agreement_id: resolution.agreement_id,
				effective_from: resolution.effective_from,
				effective_to: resolution.effective_to,
				conflict_ids: resolution.conflict_ids,
			},
			agreementBlocker: null,
		};
	}
	const ambiguous = resolution?.state === 'ambiguous';
	const conflictIds = resolution?.conflict_ids ?? [];
	return {
		profile: null,
		payTerms: payTermsOf(null),
		basicPlusDa: null,
		agreement: {
			state: ambiguous ? 'ambiguous' : 'unavailable',
			source: resolution?.source ?? null,
			agreement_id: resolution?.agreement_id ?? null,
			effective_from: resolution?.effective_from ?? null,
			effective_to: resolution?.effective_to ?? null,
			conflict_ids: conflictIds,
		},
		agreementBlocker: ambiguous
			? {
					code: 'salary_agreement_ambiguous',
					date: null,
					message: `More than one Salary Profile covers ${month} for this employee (${conflictIds
						.map((id) => `#${id}`)
						.join(', ')})`,
					action: 'Resolve the conflicting Salary Profiles for this month',
				}
			: {
					code: 'salary_agreement_missing',
					date: null,
					message: `No Salary Profile covers ${month} for this employee`,
					action: 'Record a Salary Profile covering this month',
				},
	};
}

/**
 * Load the daily overtime preview for one employee/month: the classified
 * payroll time from `loadPayrollTime`, split at the fixed 480 minutes and
 * priced from the covering agreement's explicit terms. The hourly
 * earnings preview (#509) extends this same preview's days and totals
 * (decimal hours, combined `totals.total_amount`) rather than loading
 * time twice, and generation (#510) reuses those totals.
 * This is a read-only preview; it writes nothing and never reprices a
 * recorded Payroll Slip.
 */
export async function loadOvertimePreview(
	employeeId: number,
	month: string,
	executor?: PayrollTimeExecutor
): Promise<PayrollOvertimePreview> {
	const review = await loadPayrollTime(employeeId, month, executor);
	// Sequential: a caller transaction is one connection.
	const { profile, payTerms, basicPlusDa, agreement, agreementBlocker } =
		await resolveOvertimeAgreement(executor, employeeId, review.month);
	let overtimeBasicPlusDa = basicPlusDa;
	if (profile !== null && payTerms.pay_basis === 'monthly') {
		const preview = calculateMonthlyPreview({
			month: review.month,
			employmentStart: review.employment.start,
			employmentEnd: review.employment.end,
			employmentInvalid: review.employment.invalid,
			payTerms,
			components: monthlyEarningComponentsOf(profile),
			days: review.days.map((day) => ({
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
		overtimeBasicPlusDa = proratedBasicPlusDaForOvertime(preview, basicPlusDa);
	}
	return buildOvertimePreview({
		month: review.month,
		employee: review.employee,
		days: review.days,
		payTerms,
		basic_plus_da: overtimeBasicPlusDa,
		agreement,
		agreementBlocker,
		timeBlockers: review.blockers
			.filter((blocker) => blocker.date === null)
			.map((blocker) => ({
				code: blocker.code,
				date: null,
				message: blocker.message,
				action: 'Correct the employment dates on the Employee record',
			})),
	});
}
