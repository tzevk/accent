/**
 * Server loader for payroll draft generation (issue #510).
 *
 * `loadPayrollDraftCalculation` reads one roster member's classified payroll
 * time (#505) on the caller's transaction executor — the employment and
 * HR-confirmation reads share the generation transaction held by the route —
 * then prices the draft through the pure core in `./calculate` from the
 * member's locked Salary Profile. A time-load failure becomes a named draft
 * blocker instead of aborting sibling employees in the same run.
 *
 * `loadStalePayrollEmployees` is the readiness/finalize seam (#514): it
 * recomputes each saved slip employee's current time fingerprint on the
 * caller's executor and hands the pure stale comparison in `./calculate`
 * member terms plus those fingerprints. A time load that fails (for
 * example a since-deleted employee) simply leaves that slip's time
 * unchecked; snapshot, agreement and terms are still compared.
 */

import {
	loadPayrollTime,
	type PayrollTimeExecutor,
	type PayrollTimeReview,
} from '@/server/payroll-time';
import { monthlyEarningComponentsOf } from '@/server/payroll-monthly';
import { payTermsOf } from '@/lib/salary-pay-terms';
import {
	calculatePayrollDraft,
	findStalePayrollEmployees,
	payrollTimeFingerprint,
	type PayrollDraftInput,
	type PayrollDraftResult,
	type PayrollStaleEmployee,
	type PayrollStaleMember,
	type PayrollStaleSlip,
} from './calculate';

export * from './calculate';

export interface PayrollDraftMember {
	employee_id: number;
	employee_code?: string | null;
	name?: string | null;
	employment_start?: string | null;
	employment_end?: string | null;
	profile_id?: number | null;
	profile_source?: string | null;
	salary_type?: string | null;
	salary_profile?: Record<string, unknown> | null;
	issue?: string | null;
}

function monthKeyOf(month: string): string {
	return month.slice(0, 7);
}

/**
 * Load and price one employee's draft for a month. `member` is the locked
 * roster member; `executor` is the caller's generation transaction (or
 * undefined for a standalone read). Options carry the #511/#512/#515 seams
 * plus the bonus flag through to the pure core.
 */
export async function loadPayrollDraftCalculation(
	executor: PayrollTimeExecutor | null | undefined,
	member: PayrollDraftMember,
	month: string,
	options: {
		includeBonus?: boolean;
		statutory?: PayrollDraftInput['statutory'];
		incomeTax?: PayrollDraftInput['incomeTax'];
		adjustments?: PayrollDraftInput['adjustments'];
	} = {}
): Promise<PayrollDraftResult> {
	const monthKey = monthKeyOf(month);
	let time: PayrollTimeReview;
	try {
		time = await loadPayrollTime(member.employee_id, monthKey, executor ?? undefined);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : 'Payroll time could not be loaded';
		const payTerms = payTermsOf(member.salary_profile);
		return {
			status: 'blocked',
			blockers: [
				{
					code: 'payroll_time_unavailable',
					message: `Payroll time for this employee could not be loaded: ${message}`,
					action: 'Reload the preview; if it persists, report the unavailable payroll time.',
				},
			],
			pay_terms: payTerms,
			pay_basis: payTerms.pay_basis,
			slip: null,
			calculation_snapshot: null,
		};
	}

	return calculatePayrollDraft({
		month: `${monthKey}-01`,
		employee_id: member.employee_id,
		employee_code: member.employee_code ?? null,
		employee_name: member.name ?? null,
		profile_id: member.profile_id ?? null,
		profile_source: member.profile_source ?? null,
		salary_type: member.salary_type ?? null,
		employment_start: member.employment_start ?? null,
		employment_end: member.employment_end ?? null,
		employmentInvalid: time.employment.invalid === true,
		profile: member.salary_profile ?? null,
		monthlyComponents: monthlyEarningComponentsOf(member.salary_profile),
		days: time.days,
		includeBonus: options.includeBonus === true,
		statutory: options.statutory ?? null,
		incomeTax: options.incomeTax ?? null,
		adjustments: options.adjustments ?? [],
	});
}

/**
 * Stale saved slips for a month, with current time fingerprints loaded on
 * the caller's executor. Used by readiness (live drafts) and by Finalize
 * under the Payroll Run lock (#514).
 */
export async function loadStalePayrollEmployees(
	executor: PayrollTimeExecutor | null | undefined,
	month: string,
	members: readonly PayrollStaleMember[],
	slips: readonly PayrollStaleSlip[]
): Promise<PayrollStaleEmployee[]> {
	const monthKey = monthKeyOf(month);
	const memberById = new Map(
		members.map((member) => [Number(member.employee_id), member])
	);
	const timeFingerprints = new Map<number, string>();

	for (const slip of slips) {
		const employeeId = Number(slip.employee_id);
		if (!Number.isInteger(employeeId) || timeFingerprints.has(employeeId)) {
			continue;
		}
		try {
			const time = await loadPayrollTime(
				employeeId,
				monthKey,
				executor ?? undefined
			);
			const member = memberById.get(employeeId);
			timeFingerprints.set(
				employeeId,
				payrollTimeFingerprint(
					time.days as unknown as Record<string, unknown>[],
					{
						month: `${monthKey}-01`,
						employmentStart:
							(member as PayrollDraftMember | undefined)
								?.employment_start ?? time.employment.start,
						employmentEnd:
							(member as PayrollDraftMember | undefined)
								?.employment_end ?? time.employment.end,
					}
				)
			);
		} catch {
			// Time is unchecked for this slip; snapshot/agreement/terms still compare.
		}
	}

	return findStalePayrollEmployees({ members, slips, timeFingerprints });
}
