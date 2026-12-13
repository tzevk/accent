/**
 * Server loader for the monthly earnings preview (issue #508).
 *
 * `loadMonthlyPayrollPreview` composes the two existing Accent sources so
 * the pure core in `./calculate` prices exactly what HR already sees:
 *
 * - the dated Salary Profile for the month, selected by the shared Payroll
 *   Run roster loader (`loadPayrollRunRoster`) at the month's anchor date;
 * - the classified Timesheet Report days for the employee/month
 *   (`loadPayrollTime`, #505): work-calendar day types, authored attendance
 *   status and leave fraction, with project/overtime minutes carried as
 *   information only.
 *
 * Earning components come from the profile explicitly: the manual-override
 * earning heads (`basic`, `da`, `hra`, `conveyance`, `call_allowance`,
 * `other_allowances`) in payroll order when override mode stored them, or
 * otherwise the single agreed Monthly earnings amount. Stored override
 * heads are historical snapshots unless `is_manual_override` is on, the
 * same rule the legacy calculator uses; bonus and incentive stay out of
 * this preview (they are not recurring monthly earnings).
 *
 * Generation (#510) consumes `MonthlyPayrollPreview` from this loader or
 * from the pure core with already-loaded inputs.
 */

import { dbConnect } from '@/utils/database';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import { R, toNumber } from '@/lib/money';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { loadPayrollTime, type PayrollTimeDay } from '@/server/payroll-time';
import {
	calculateMonthlyPreview,
	type MonthlyEarningComponentInput,
	type MonthlyPayrollPreview,
	type MonthlyPreviewDay,
} from './calculate';

export * from './calculate';

export class MonthlyPreviewError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'MonthlyPreviewError';
		this.status = status;
		this.code = code;
	}
}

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
	{ code: 'other_allowances', label: 'Other allowances', field: 'other_allowances' },
];

function explicitAmount(value: unknown): number | null {
	if (value === undefined || value === null || String(value).trim() === '') {
		return null;
	}
	try {
		const amount = R(value as string | number);
		return amount.isFinite() && !amount.isNegative() ? toNumber(amount) : null;
	} catch {
		return null;
	}
}

function overrideMode(profile: Record<string, unknown>): boolean {
	const value = profile.is_manual_override;
	return value === true || value === 1 || value === '1';
}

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
	if (overrideMode(profile)) {
		const components = EARNING_HEADS.flatMap((head) => {
			const amount = explicitAmount(profile[head.field]);
			return amount === null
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
	const monthlyEarnings = explicitAmount(profile.monthly_earnings);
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

function normalizeMonthKey(month: string): string | null {
	if (!/^\d{4}-\d{2}(-\d{2})?$/.test(month)) return null;
	if (month.length === 10 && month.slice(8) !== '01') return null;
	const monthNumber = Number(month.slice(5, 7));
	return monthNumber >= 1 && monthNumber <= 12 ? month.slice(0, 7) : null;
}

function previewDays(classified: PayrollTimeDay[]): MonthlyPreviewDay[] {
	return classified.map((day) => ({
		date: day.date,
		day_type: day.day_type,
		attendance_status: day.attendance_status,
		leave_days: day.leave_days,
		project_minutes: day.evidence.projects.reduce(
			(sum, project) => sum + project.minutes,
			0
		),
		overtime_minutes: day.overtime_minutes,
	}));
}

/**
 * Load one employee's monthly earnings preview for a month (`YYYY-MM` or
 * `YYYY-MM-01`). Throws `MonthlyPreviewError` for invalid input or an
 * employee outside the month's roster; agreement/attendance problems are
 * returned as preview blockers, never thrown, so one blocked employee
 * never hides the rest of the month.
 */
export async function loadMonthlyPayrollPreview(
	employeeId: number,
	month: string
): Promise<MonthlyPayrollPreview> {
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		throw new MonthlyPreviewError(
			400,
			'invalid_input',
			'employee_id must be a positive integer'
		);
	}
	const monthKey = normalizeMonthKey(month);
	if (monthKey === null) {
		throw new MonthlyPreviewError(
			400,
			'invalid_month',
			'month must be a YYYY-MM month'
		);
	}

	const db = await dbConnect();
	try {
		const roster = await loadPayrollRunRoster(db, `${monthKey}-01`, {
			employeeIds: [employeeId],
		});
		const member = roster.members.find(
			(candidate) => candidate.employee_id === employeeId
		);
		if (!member) {
			throw new MonthlyPreviewError(
				404,
				'employee_not_in_month_roster',
				'Employee is not in this month’s Payroll Run roster'
			);
		}

		const time = await loadPayrollTime(employeeId, monthKey);
		const profile = member.salary_profile;
		const preview = calculateMonthlyPreview({
			month: monthKey,
			employmentStart: member.employment_start,
			employmentEnd: member.employment_end,
			employmentInvalid:
				time.employment.invalid ||
				member.issue === 'employment_dates_invalid' ||
				member.issue === 'employment_dates_missing',
			payTerms: payTermsOf(profile),
			components: monthlyEarningComponentsOf(profile),
			days: previewDays(time.days),
		});

		if (member.salary_issue === 'salary_profile_ambiguous') {
			preview.blockers.unshift({
				code: 'salary_profile_ambiguous',
				message:
					'More than one dated Salary Profile covers this month, so no agreement can be chosen',
				action:
					'Resolve the overlapping Salary Profiles for the covering date, then reload the preview.',
			});
			preview.status = 'blocked';
			preview.monthly_earnings_prorated = null;
			for (const component of preview.components) {
				component.prorated_amount = null;
			}
		}
		return preview;
	} finally {
		try {
			db.release();
		} catch {
			// Releasing a pooled connection must never mask the result.
		}
	}
}
