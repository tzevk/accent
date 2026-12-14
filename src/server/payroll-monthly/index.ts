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
 *
 * Office Contract monthly pay (#518) is the one exception to payment-days
 * pricing: a `contract` Salary Type on the monthly Pay Basis pays the
 * agreed Monthly earnings prorated by the inclusive calendar days covered
 * by the employment and agreement bounds in the month, never by payable
 * attendance, and attendance/calendar blockers neither block nor reduce
 * it. The canonical pure calendar calculation lives in
 * `@/server/payroll-drafts/calculate` (`applyOfficeCalendarPreview`, the
 * same helper draft generation prices from); this loader only selects it
 * via `isOfficeContractPay`, merges its blockers, enforces the preview
 * convention that a blocked preview prices nothing, and adds the explicit
 * `coverage` payload described on `MonthlyPayrollPreviewWithCoverage`.
 * Like the draft loader, classified time is not loaded at all for this
 * basis (an empty day list prices coverage), so an unavailable time
 * source can neither fail nor block calendar pay. Ordinary monthly and
 * hourly previews are unchanged.
 */

import { dbConnect } from '@/utils/database';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import { flagEnabled, moneyOrNull } from '@/lib/money';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { loadPayrollTime, type PayrollTimeDay } from '@/server/payroll-time';
import {
	applyOfficeCalendarPreview,
	isOfficeContractPay,
} from '@/server/payroll-drafts/calculate';
import {
	calculateMonthlyPreview,
	type MonthlyEarningComponentInput,
	type MonthlyPayrollPreview,
	type MonthlyPreviewDay,
} from './calculate';

/**
 * Explicit calendar-coverage evidence for an office Contract monthly
 * preview (#518). Present only on that basis; `null` on every ordinary
 * monthly and hourly preview, whose amounts stay payment-days priced.
 *
 * Consumers (the Attendance & Salary Calculation UI) MUST branch on
 * `preview.coverage.basis === 'calendar_days'` — the recommended explicit
 * path — and explain each amount as
 * `full amount × covered_days ÷ days_in_month`. When coverage is present
 * the amount is never `payable_days ÷ total_working_days`, so the UI must
 * not reuse the payable/working-days labels or the component's
 * `depends_on_payment_days` explanation for it. `cover_start`/`cover_end`
 * are the inclusive covered window, null when nothing is covered.
 */
export interface MonthlyPayrollPreviewCoverage {
	basis: 'calendar_days';
	covered_days: number;
	days_in_month: number;
	cover_start: string | null;
	cover_end: string | null;
}

/** The preview payload this loader returns: the pure-core shape plus coverage. */
export type MonthlyPayrollPreviewWithCoverage = MonthlyPayrollPreview & {
	coverage: MonthlyPayrollPreviewCoverage | null;
};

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

/** A profile date field as `YYYY-MM-DD` (DB rows may carry `Date`s), or null. */
function dateTextOf(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = String(value).trim();
	return text === '' ? null : text.slice(0, 10);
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
): Promise<MonthlyPayrollPreviewWithCoverage> {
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

		const profile = member.salary_profile;
		const payTerms = payTermsOf(profile);
		// Office Contract monthly (#518) is calendar-only (same predicate
		// and empty-day pricing as the draft loader): classified time is
		// never loaded for it, so an unavailable/broken time source cannot
		// fail or block the preview. Every other basis loads time as before.
		const calendarOnly = isOfficeContractPay({
			salaryType: member.salary_type,
			profile,
			payBasis: payTerms.pay_basis,
		});
		const time = calendarOnly
			? null
			: await loadPayrollTime(employeeId, monthKey);
		let preview = calculateMonthlyPreview({
			month: monthKey,
			employmentStart: member.employment_start,
			employmentEnd: member.employment_end,
			employmentInvalid:
				time !== null
					? time.employment.invalid ||
						member.issue === 'employment_dates_invalid' ||
						member.issue === 'employment_dates_missing'
					: member.issue === 'employment_dates_invalid' ||
						member.issue === 'employment_dates_missing',
			payTerms,
			components: monthlyEarningComponentsOf(profile),
			days: time !== null ? previewDays(time.days) : [],
		});

		// Reprice by covered calendar days through the canonical drafts
		// helper — never by payable attendance. The helper filters the
		// attendance/calendar blockers drafts ignore (including the
		// empty-calendar ones from the skipped time load) and adds its
		// agreement blockers; the loader merges them and keeps the preview
		// rule that a blocked preview prices nothing.
		let coverage: MonthlyPayrollPreviewCoverage | null = null;
		if (calendarOnly) {
			const office = applyOfficeCalendarPreview({
				month: monthKey,
				preview,
				employmentStart: member.employment_start,
				employmentEnd: member.employment_end,
				agreementStart: dateTextOf(profile?.effective_from),
				agreementEnd: dateTextOf(profile?.effective_to),
			});
			preview = office.preview;
			preview.blockers = [...preview.blockers, ...office.blockers];
			preview.status = preview.blockers.length === 0 ? 'ready' : 'blocked';
			if (preview.status === 'blocked') {
				preview.monthly_earnings_prorated = null;
				for (const component of preview.components) {
					component.prorated_amount = null;
				}
			}
			coverage = {
				basis: 'calendar_days',
				covered_days: office.coveredDays,
				days_in_month: office.daysInMonth,
				cover_start: office.coveredDays > 0 ? office.coverStart : null,
				cover_end: office.coveredDays > 0 ? office.coverEnd : null,
			};
		}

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
		return { ...preview, coverage };
	} finally {
		try {
			db.release();
		} catch {
			// Releasing a pooled connection must never mask the result.
		}
	}
}
