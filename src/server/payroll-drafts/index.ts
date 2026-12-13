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
	type PayrollDraftAdjustmentItem,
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

type AdjustmentExecutor = {
	execute?: (sql: string, params?: unknown[]) => Promise<unknown>;
	query?: (sql: string, params?: unknown[]) => Promise<unknown>;
};

/**
 * Run one adjustment read on the caller's executor. Transaction connections
 * expose both `execute` and `query`; the executor type only promises
 * `query`, so `execute` wins when present and a missing result reads as no
 * rows rather than an error.
 */
async function adjustmentRows(
	executor: AdjustmentExecutor,
	sql: string,
	params: unknown[]
): Promise<Array<Record<string, unknown>>> {
	const run =
		typeof executor.execute === 'function'
			? executor.execute.bind(executor)
			: typeof executor.query === 'function'
				? executor.query.bind(executor)
				: null;
	if (!run) return [];
	const result = await run(sql, params);
	const rows = Array.isArray(result) ? result[0] : undefined;
	return Array.isArray(rows)
		? (rows as Array<Record<string, unknown>>)
		: [];
}

const PENDING_ADJUSTMENTS_SQL = `
	SELECT id, original_slip_id, target_month, amount, reason, created_by
	  FROM payroll_adjustments
	 WHERE employee_id = ? AND target_month = ? AND applied_slip_id IS NULL
	 ORDER BY id ASC`;

/**
 * The traced adjustments still waiting for this employee's slip in this
 * month (#515): rows a generation prices once, then marks applied to the
 * slip it inserted in the same transaction. Read-only; marking is the
 * writer's job. A null executor (no connection, nothing to read on) reads
 * as no pending adjustments.
 */
export async function loadPendingPayrollAdjustments(
	executor: PayrollTimeExecutor | AdjustmentExecutor | null | undefined,
	employeeId: number,
	month: string
): Promise<PayrollDraftAdjustmentItem[]> {
	if (
		!executor ||
		!Number.isInteger(employeeId) ||
		employeeId <= 0
	) {
		return [];
	}
	const rows = await adjustmentRows(
		executor as AdjustmentExecutor,
		PENDING_ADJUSTMENTS_SQL,
		[employeeId, `${monthKeyOf(month)}-01`]
	);
	return rows.map((row) => ({
		code: 'payroll_adjustment',
		label: 'Payroll adjustment',
		amount: Number(row.amount ?? 0),
		adjustment_id: Number(row.id),
		original_slip_id: Number(row.original_slip_id),
		target_month:
			row.target_month instanceof Date
				? row.target_month.toISOString().slice(0, 10)
				: String(row.target_month ?? '').slice(0, 10),
		reason: row.reason == null ? null : String(row.reason),
		created_by:
			row.created_by == null ? null : Number(row.created_by),
	}));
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

	// #515 seam: a supplied adjustment list (including an explicit empty
	// one) is priced untouched; otherwise the traced pending rows for this
	// employee/month resolve on the caller's executor, independently of the
	// statutory/income-tax options. A failed read blocks by name instead
	// of silently dropping a correction.
	let adjustments: PayrollDraftAdjustmentItem[];
	if (options.adjustments !== undefined && options.adjustments !== null) {
		adjustments = options.adjustments;
	} else if (executor) {
		try {
			adjustments = await loadPendingPayrollAdjustments(
				executor,
				member.employee_id,
				`${monthKey}-01`
			);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: 'Payroll adjustments could not be loaded';
			const payTerms = payTermsOf(member.salary_profile);
			return {
				status: 'blocked',
				blockers: [
					{
						code: 'payroll_adjustments_unavailable',
						message: `Payroll adjustments for this employee could not be loaded: ${message}`,
						action:
							'Reload the preview; if it persists, report the unavailable payroll adjustments.',
					},
				],
				pay_terms: payTerms,
				pay_basis: payTerms.pay_basis,
				slip: null,
				calculation_snapshot: null,
			};
		}
	} else {
		adjustments = [];
	}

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
		adjustments,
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

	// Pending adjustments are part of the current evidence: a correction
	// recorded after a draft was priced makes that draft stale until it is
	// explicitly regenerated with the adjustment priced once (#515).
	const pendingAdjustmentIdsByEmployee = new Map<
		number,
		readonly number[]
	>();
	if (executor) {
		const employeeIds = [
			...new Set(
				slips
					.map((slip) => Number(slip.employee_id))
					.filter((id) => Number.isInteger(id) && id > 0)
			),
		];
		for (const employeeId of employeeIds) {
			try {
				const pending = await loadPendingPayrollAdjustments(
					executor,
					employeeId,
					`${monthKey}-01`
				);
				pendingAdjustmentIdsByEmployee.set(
					employeeId,
					pending
						.map((item) => item.adjustment_id ?? 0)
						.filter((id) => Number.isInteger(id) && id > 0)
				);
			} catch {
				// Adjustments are unchecked for this slip; snapshot/agreement/time still compare.
			}
		}
	}

	return findStalePayrollEmployees({
		members,
		slips,
		timeFingerprints,
		pendingAdjustmentIdsByEmployee,
	});
}
