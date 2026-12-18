/**
 * Payroll Run lock helpers (issue #242).
 *
 * A Payroll Run is the month-level lifecycle record for one pay period.
 * Payroll Slips carry no FK to it, so the lock is always resolved by looking
 * the run up by month/year. One run covers both Employee Type streams (payroll
 * and contract) and `run_number` stays 1 — there are no off-cycle runs; arrears
 * flow into the next month's run.
 */

import { R, add, flagEnabled, moneyOrNull, toNumber } from '@/lib/money';
import { hasDeputationStamp } from '@/lib/payroll-deputation';
import { slipFigures } from '@/lib/payroll';
import { withTransaction } from '@/utils/database';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	buildFrozenPayrollRunRosterReview,
	buildPayrollRunRosterReview,
	loadFrozenPayrollRunRoster,
	loadPayrollRunRoster,
	payrollRunPayStream,
} from '@/lib/payroll-run-roster';
import {
	PAY_TERMS_ISSUES,
	payTermsIssueOfProfile,
} from '@/lib/salary-pay-terms';
import {
	findStalePayrollEmployees,
	loadPayrollDraftCalculation,
	loadStalePayrollEmployees,
	staleReasonForSlip,
} from '@/server/payroll-drafts';

// Stale-draft comparison seam (#510): Finalize (#514) calls the async
// loader under the run lock; readiness below uses the same definition.
export { findStalePayrollEmployees, staleReasonForSlip };

/** Run statuses that lock the month against regenerating its Payroll Slips. */
const LOCKED_STATUSES = ['finalized', 'paid'];

/** Salary-readiness issue codes mirrored from `payroll-run-roster.ts`. */
export const SALARY_ISSUE = Object.freeze({
	MISSING_PROFILE: 'salary_profile_missing',
	AMBIGUOUS_PROFILE: 'salary_profile_ambiguous',
	MISSING_CTC: 'salary_ctc_missing',
	INVALID_CTC: 'salary_ctc_invalid',
	// Explicit Pay Basis readiness (#514): the codes generation refuses on.
	// The CTC codes above stay for cost reporting; payroll readiness and
	// finalization gate on these instead. Values come from the one
	// pay-terms issue switch in `salary-pay-terms`.
	PAY_BASIS_MISSING: PAY_TERMS_ISSUES.PAY_BASIS_MISSING,
	MONTHLY_EARNINGS_MISSING: PAY_TERMS_ISSUES.MONTHLY_EARNINGS_MISSING,
	HOURLY_WAGE_MISSING: PAY_TERMS_ISSUES.HOURLY_WAGE_MISSING,
	PAY_BASIS_CONFLICTING: PAY_TERMS_ISSUES.PAY_BASIS_CONFLICTING,
});

/**
 * The member's salary readiness issue, kept separate from its employment-date
 * `issue`. Older roster shapes without `salary_issue` are read as the ordinary
 * missing-agreement gap, never as an employment-date problem.
 */
export function salaryIssueOf(member) {
	if (member.salary_issue) return member.salary_issue;
	return member.salary_profile ? null : SALARY_ISSUE.MISSING_PROFILE;
}

/**
 * The member's explicit Pay Basis issue (#514), or null when its selected
 * agreement prices the month. `pay_terms_issue` wins when the roster carries
 * it; older/hand-built shapes derive it from the selected profile, so a
 * CTC-only agreement reads as missing terms instead of ready. Unresolved
 * agreements (missing/ambiguous) return null here — they are named by
 * `salaryIssueOf`, never double-counted as unpriced.
 */
export function payTermsIssueOf(member) {
	if (!member) return null;
	if (member.pay_terms_issue !== undefined) return member.pay_terms_issue;
	// The one switch in `salary-pay-terms`, so hand-built/older members
	// agree with the roster loader that recorded `pay_terms_issue`.
	return payTermsIssueOfProfile(member.salary_profile ?? null);
}

/** The roster's salary issue code as a sentence a route can return. */
export function salaryIssueLabel(issue) {
	switch (issue) {
		case SALARY_ISSUE.MISSING_PROFILE:
			return 'no Salary Profile covers the month';
		case SALARY_ISSUE.AMBIGUOUS_PROFILE:
			return 'overlapping Salary Profiles need review';
		case SALARY_ISSUE.MISSING_CTC:
			return 'the Salary Profile has no monthly CTC';
		case SALARY_ISSUE.INVALID_CTC:
			return 'the Salary Profile monthly CTC is invalid';
		case SALARY_ISSUE.PAY_BASIS_MISSING:
			return 'no explicit Pay Basis is recorded — payroll never infers pay from CTC';
		case SALARY_ISSUE.MONTHLY_EARNINGS_MISSING:
			return 'no explicit Monthly earnings amount is recorded';
		case SALARY_ISSUE.HOURLY_WAGE_MISSING:
			return 'no explicit Hourly wage amount is recorded';
		case SALARY_ISSUE.PAY_BASIS_CONFLICTING:
			return 'conflicting pay terms are recorded';
		default:
			return 'the Salary Profile cannot price the month';
	}
}

/** Every run read returns these columns, so route responses share one shape. */
const RUN_COLUMNS = `id, month, year, run_number, status, total_employees, total_gross,
       total_deductions, total_net_pay, total_employer_contribution,
       finalized_by, finalized_at`;

/**
 * Parse a Payroll Slip month into the run's period columns.
 *
 * Accepts 'YYYY-MM' or 'YYYY-MM-01' and normalises to the first of the month,
 * so callers that send a short form still compare against stored slip months.
 * Returns null when the value is not a calendar month at all.
 */
export function payrollPeriod(month) {
	const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(
		String(month ?? '').trim()
	);
	if (!match) return null;
	const monthNumber = Number(match[2]);
	if (monthNumber < 1 || monthNumber > 12) return null;
	return {
		year: Number(match[1]),
		monthNumber,
		// The normalised slip month. Every slip/profile comparison must use this
		// rather than the caller's raw string — payroll_slips.month is a DATE.
		month: `${match[1]}-${match[2]}-01`,
	};
}

/**
 * The one `YYYY-MM` month parser for payroll preview/review routes:
 * accepts `YYYY-MM` or `YYYY-MM-01` (built on `payrollPeriod`, so the
 * month range rule lives in exactly one place) and returns `YYYY-MM`
 * or null. A day other than the 01st is not a payroll month.
 */
export function normalizePayrollMonth(raw) {
	if (raw == null) return null;
	const text = String(raw).trim();
	if (text.length === 10 && text.slice(8) !== '01') return null;
	const period = payrollPeriod(text);
	return period ? period.month.slice(0, 7) : null;
}

/** The one positive-integer employee-id parser for payroll routes. */
export function parsePayrollEmployeeId(raw) {
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * The month's Payroll Run, or null when the month was never generated.
 *
 * Pass `{ forUpdate: true }` only on the connection that owns the write
 * transaction: the row lock is what serialises Generate, Finalize and Reopen
 * for the same month. A lookup on a short-lived connection does not hold.
 */
export async function findPayrollRun(db, period, options = {}) {
	const [rows] = await db.execute(
		`SELECT ${RUN_COLUMNS}
       FROM payroll_runs
      WHERE month = ? AND year = ? AND run_number = 1
      LIMIT 1${options.forUpdate ? ' FOR UPDATE' : ''}`,
		[period.monthNumber, period.year]
	);
	return rows[0] || null;
}

/** True when the run locks its month against regenerating Payroll Slips. */
export function isRunLocked(run) {
	return !!run && LOCKED_STATUSES.includes(run.status);
}

/**
 * SQL for the self-service publish rule (ADR-0008): a Payroll Slip is visible to
 * its employee when its month has no Payroll Run row at all — the ~3.2k
 * grandfathered historical slips — or when that month's run is finalized/paid.
 * A draft, processing, or cancelled run keeps the month's provisional numbers
 * internal.
 *
 * `join` and `where` are used together: the predicate reads the joined run
 * alias, and `params` are the bindings the caller appends after its own. The
 * join compares the run's integer month/year against YEAR()/MONTH() of the slip
 * because `payroll_slips.month` is a DATE; that also holds when a caller sends
 * 'YYYY-MM', since a stored slip month is always the first of its month.
 *
 * Publishing follows the lock: the transition that locks a month against
 * regenerating its slips is the one that publishes them.
 */
export const SLIP_VISIBILITY = {
	join: `LEFT JOIN payroll_runs pr
              ON pr.month = MONTH(ps.month) AND pr.year = YEAR(ps.month)
             AND pr.run_number = 1`,
	where: `(pr.id IS NULL OR pr.status IN (${LOCKED_STATUSES.map(() => '?').join(', ')}))`,
	params: LOCKED_STATUSES,
};

/**
 * The most recent locked run, or null when no month is locked.
 *
 * Used to protect operations that are not scoped to one month — deleting every
 * Payroll Slip would strip slips out of finalized months and leave those runs'
 * recorded totals permanently wrong.
 */
export async function findAnyLockedRun(db) {
	const [rows] = await db.execute(
		`SELECT ${RUN_COLUMNS}
       FROM payroll_runs
      WHERE status IN (${LOCKED_STATUSES.map(() => '?').join(', ')})
      ORDER BY year DESC, month DESC
      LIMIT 1`,
		LOCKED_STATUSES
	);
	return rows[0] || null;
}

/** The run's month as a first-of-month date string, for messages. */
export function runMonthDate(run) {
	return `${run.year}-${String(run.month).padStart(2, '0')}-01`;
}

/** Create the month's Payroll Run as `draft` — the first generate of a month. */
export async function createDraftPayrollRun(db, period) {
	try {
		await db.execute(
			`INSERT INTO payroll_runs (month, year, run_number, status)
       VALUES (?, ?, 1, 'draft')`,
			[period.monthNumber, period.year]
		);
	} catch (error) {
		// A concurrent generate already created it — reuse that row.
		if (error.code !== 'ER_DUP_ENTRY') throw error;
	}
	return findPayrollRun(db, period);
}

/**
 * Run a Payroll Slip writer on a transaction that owns the month's Payroll Run
 * row lock.
 *
 * Every exported generator can be called without a caller-supplied connection.
 * In that case it must not simply open a connection and insert: the route-only
 * check would be stale before the INSERT. This wrapper starts the write
 * transaction, takes `SELECT ... FOR UPDATE` on the run (creating the draft on
 * a month's first write), refuses a finalized/paid month, and hands the locked
 * connection to the writer. Callers that already own that transaction pass
 * their connection instead and call the generator directly.
 *
 * A locked run throws a retryable 409-shaped error rather than writing slips
 * behind Finalize's back.
 */
export async function withPayrollRunWriteLock(month, fn) {
	const period = payrollPeriod(month);
	if (!period) {
		throw new Error(`Invalid month format. Use YYYY-MM-01`);
	}

	return withTransaction(
		async (db) => {
			let run = await findPayrollRun(db, period, { forUpdate: true });
			if (isRunLocked(run)) {
				throw Object.assign(
					new Error(
						`The Payroll Run for ${period.month} is finalized — the month is locked, so Payroll Slips cannot be regenerated.`
					),
					{ code: 'payroll_run_locked', status: 409 }
				);
			}

			if (!run) {
				await createDraftPayrollRun(db, period);
				run = await findPayrollRun(db, period, { forUpdate: true });
				if (isRunLocked(run)) {
					throw Object.assign(
						new Error(
							`The Payroll Run for ${period.month} is finalized — the month is locked, so Payroll Slips cannot be regenerated.`
						),
						{ code: 'payroll_run_locked', status: 409 }
					);
				}
			}

			if (!run) {
				throw new Error(
					`The Payroll Run for ${period.month} could not be created.`
				);
			}

			return fn(db, run);
		},
		{ isolation: SALARY_WRITE_ISOLATION }
	);
}

/**
 * Every Payroll Slip of the month with the columns the run lock, the payment
 * state, the Finalize sign-off and the roster completeness check read.
 *
 * One run covers both Employee Type streams, so "the month's slips" is always
 * the whole month and never one stream's subset — the run-level paid indicator
 * and the reopen block both have to look at every slip the run pays.
 *
 * The employee identity is joined here (not inferred from a live roster) so a
 * slip whose employee has left, been renamed or been soft-deleted can still be
 * named while Finalize reports it as unexpected or reopens the month.
 */
export async function findMonthSlips(db, month) {
	const [slips] = await db.execute(
		`SELECT ps.id, ps.employee_id, ps.payment_status, ps.payment_date,
              ps.payment_reference, ps.gross, ps.total_earnings,
              ps.total_deductions, ps.net_pay, ps.pt,
              ps.total_employer_contributions,
              ps.calculation_snapshot, ps.salary_profile_id,
              ps.salary_profile_source,
              e.employee_id AS employee_code,
              CONCAT(e.first_name, ' ', e.last_name) AS name
       FROM payroll_slips ps
       LEFT JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?
      ORDER BY ps.id`,
		[month]
	);
	return slips;
}

/**
 * Headcount, money totals and payment progress of a list of Payroll Slips.
 * Money is summed with the money library (never float arithmetic); these are
 * the numbers Finalize signs off on and records on the run.
 *
 * Split from the query so Finalize can lock/read the month's slips once, check
 * them against the roster, and still sign off the exact rows it validated.
 *
 * `is_paid` is the run-level paid indicator (issue #245), derived from the
 * slips themselves: true only when every slip of the month is paid. It is never
 * stored on the run, so the run header cannot disagree with per-slip truth — if
 * one slip leaves `paid`, this returns to false. A month with no slips is not
 * paid.
 *
 * `regular_payment` splits out the slips the regular batch and individual
 * payment actions may pay (#520): every slip whose calculation snapshot
 * carries no deputation stamp at all (`hasDeputationStamp` in
 * `src/lib/payroll-deputation.ts` — the same fail-closed presence classifier
 * the payment guards use, so this payable set is exactly theirs). Absence of
 * the stamp is the legacy regular shape, so pre-deputation months read
 * entirely as regular. The whole-run figures above stay whole-run;
 * `regular_payment.unpaid_net_pay` and `outstanding` (id, name,
 * employee_code) cover only regular slips still unpaid, so the confirmation
 * can name exactly what its batch pays.
 */
export function summarizeSlipRows(slips, month) {
	const sum = (pick, rows = slips) =>
		toNumber(rows.reduce((total, slip) => add(total, pick(slip)), R(0)));
	const paidSlips = slips.filter(
		(slip) => slip.payment_status === 'paid'
	).length;
	const regularSlips = slips.filter(
		(slip) => !hasDeputationStamp(slip.calculation_snapshot)
	);
	const regularPaidSlips = regularSlips.filter(
		(slip) => slip.payment_status === 'paid'
	).length;

	// The month's money is the Payroll Slips' own figures (src/lib/payroll.js) —
	// the same ones the run dashboard, the Payroll Slip document and both PDFs
	// print — so the confirmation that asks an admin to sign off on these totals
	// cannot quote a number the screen behind it contradicts. The `gross` column
	// is the full-month contractual gross, not what the month earned, so it is
	// not the total here.
	//
	// Stored amounts verbatim, February included: no reader re-prices PT (or
	// any statutory amount) at display time (#513), so a February slip whose
	// stored PT is not ₹300 summarises at its stored figures.
	const gross = sum((slip) => slipFigures(slip).gross);
	const deductions = sum((slip) => slipFigures(slip).deductions);

	return {
		headcount: slips.length,
		total_gross: gross,
		total_deductions: deductions,
		total_net_pay: sum((slip) => slipFigures(slip).net),
		unpaid_net_pay: sum((slip) =>
			slip.payment_status === 'paid' ? 0 : slipFigures(slip).net
		),
		total_employer_contribution: sum(
			(slip) => slip.total_employer_contributions
		),
		paid_slips: paidSlips,
		is_paid: slips.length > 0 && paidSlips === slips.length,
		regular_payment: {
			headcount: regularSlips.length,
			paid_slips: regularPaidSlips,
			unpaid_net_pay: sum(
				(slip) => (slip.payment_status === 'paid' ? 0 : slipFigures(slip).net),
				regularSlips
			),
			outstanding: regularSlips
				.filter((slip) => slip.payment_status !== 'paid')
				.map((slip) => ({
					id: slip.id,
					name: slip.name ?? null,
					employee_code: slip.employee_code ?? null,
				})),
		},
	};
}

/** Headcount, money totals and payment progress of the month's Payroll Slips. */
export async function summarizeMonthSlips(db, month) {
	return summarizeSlipRows(await findMonthSlips(db, month), month);
}

const DRAFT_BLOCKER_ACTION_FALLBACK =
	'Review the employee record, attendance, time evidence, Salary Profile terms and statutory evidence, then reload the Payroll Run.';

/**
 * Group a blocked draft's per-day time blockers by code for the roster list.
 * The message keeps the first occurrence and counts the remaining days.
 */
function summarizeDraftBlockers(blockers) {
	const grouped = new Map();
	for (const blocker of blockers) {
		const code = String(blocker?.code ?? 'payroll_draft_blocked');
		const existing = grouped.get(code);
		if (existing) {
			existing.count += 1;
			continue;
		}
		grouped.set(code, {
			code,
			message: String(blocker?.message ?? 'Payroll draft is blocked'),
			action:
				typeof blocker?.action === 'string' && blocker.action.trim() !== ''
					? blocker.action
					: DRAFT_BLOCKER_ACTION_FALLBACK,
			count: 1,
		});
	}
	return [...grouped.values()].map(({ code, message, action, count }) => ({
		code,
		message: count > 1 ? `${message} — ${count} days affected` : message,
		action,
	}));
}

/**
 * The admin completeness panel's exact contract.
 *
 * `basis` says which membership source answered:
 *  - `live`   — the month is a draft (or was never generated), so eligibility
 *               is resolved from current employment dates and pay agreements.
 *  - `frozen` — the run is locked and has a saved finalization roster. Counts
 *               come from that immutable snapshot, never current profiles.
 *  - `legacy` — the run is locked but predates saved rosters. `eligible_count`
 *               is null because the original membership cannot be verified;
 *               only the slips that actually exist are promised.
 *
 * `can_finalize` is a UI preflight only; Finalize independently validates the
 * same roster and names the people behind every non-zero gap.
 *
 * Salary gaps are counted apart from `employment_issue_count`: a missing
 * agreement (`missing_profile_count`), competing covering agreements
 * (`ambiguous_salary_count`) and an existing agreement without explicit Pay
 * Basis terms (`unpriced_salary_count`, #514 — never inferred from CTC).
 * Salary ambiguity is never reported as an employment-date problem.
 *
 * Issue #506 adds the whole-month roster review beside the counts: `roster`
 * (both streams, employment dates, partial months, excluded employees),
 * `blockers` (every blocker named for its employee with the corrective
 * action), `stream_counts` and `partial_month_count`. The review is never
 * stream-filtered, so the dashboard's Payroll/Contract slips filter cannot
 * hide a whole-month readiness problem. A frozen run's review is built from
 * the saved snapshot alone; a legacy run invents no roster at all.
 *
 * Issue #510 adds `stale_employees` on the live basis: saved slips whose
 * calculation snapshot no longer matches the current agreement terms or
 * classified time, named by employee for explicit regeneration. Frozen and
 * legacy bases always return an empty list — history is never stale.
 *
 * A live missing-slip employee whose read-only draft calculation is blocked
 * is named by those draft blockers (grouped per code) instead of the bare
 * missing-slip prompt, so HR sees the attendance, time, agreement, statutory
 * and income-tax fixes before clicking Generate.
 */
export async function loadPayrollRunReadiness(db, period, run, slips) {
	const slipEmployeeIds = new Set(
		slips.map((slip) => Number(slip.employee_id))
	);
	const slipCount = slips.length;

	if (isRunLocked(run)) {
		const frozen = await loadFrozenPayrollRunRoster(db, period.month);
		if (frozen) {
			const memberIds = new Set(
				frozen.members.map((member) => Number(member.employee_id))
			);
			// Frozen history: the review reads the saved snapshot, never the
			// live roster, so later employee/profile edits cannot rewrite it.
			const review = buildFrozenPayrollRunRosterReview(frozen, [
				...slipEmployeeIds,
			]);
			return {
				basis: 'frozen',
				eligible_count: frozen.members.length,
				slip_count: slipCount,
				missing_slip_count: frozen.members.filter(
					(member) => !slipEmployeeIds.has(Number(member.employee_id))
				).length,
				missing_profile_count: 0,
				ambiguous_salary_count: 0,
				unpriced_salary_count: 0,
				employment_issue_count: 0,
				unexpected_slip_count: slips.filter(
					(slip) => !memberIds.has(Number(slip.employee_id))
				).length,
				excluded_count: 0,
				can_finalize: false,
				stale_employees: [],
				roster: {
					...review,
					basis: 'frozen',
					run_id: frozen.run_id,
					version: frozen.version,
					frozen_at: frozen.frozen_at,
				},
				blockers: review.blockers,
				stream_counts: review.stream_counts,
				partial_month_count: review.partial_month_count,
				bonus_candidates: [],
			};
		}

		// Locked legacy run: do not promise a completeness the data cannot prove.
		return {
			basis: 'legacy',
			eligible_count: null,
			slip_count: slipCount,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			can_finalize: false,
			stale_employees: [],
			roster: {
				month: period.month,
				basis: 'legacy',
				members: [],
				blockers: [],
				stream_counts: { payroll: 0, contract: 0, unresolved: 0 },
				partial_month_count: 0,
				excluded: [],
			},
			blockers: [],
			stream_counts: { payroll: 0, contract: 0, unresolved: 0 },
			partial_month_count: 0,
			bonus_candidates: [],
		};
	}

	const roster = await loadPayrollRunRoster(db, period.month);
	const members = roster.members;
	const reviewCount = members.filter((member) => member.issue).length;
	const salaryReady = members.filter((member) => !member.issue);
	const missingProfileCount = salaryReady.filter(
		(member) => salaryIssueOf(member) === SALARY_ISSUE.MISSING_PROFILE
	).length;
	const ambiguousSalaryCount = salaryReady.filter(
		(member) => salaryIssueOf(member) === SALARY_ISSUE.AMBIGUOUS_PROFILE
	).length;
	// #514: readiness prices from explicit Pay Basis terms only. A
	// terms-complete agreement is eligible even when its legacy CTC fields
	// are empty; a CTC-only agreement is unpriced, named by its terms gap.
	const unpricedSalaryCount = salaryReady.filter(
		(member) => payTermsIssueOf(member) !== null
	).length;
	const eligible = salaryReady.filter((member) => {
		const issue = salaryIssueOf(member);
		return (
			issue !== SALARY_ISSUE.MISSING_PROFILE &&
			issue !== SALARY_ISSUE.AMBIGUOUS_PROFILE &&
			payTermsIssueOf(member) === null
		);
	});
	const memberIds = new Set(
		members.map((member) => Number(member.employee_id))
	);
	const missingSlipCount = eligible.filter(
		(member) => !slipEmployeeIds.has(Number(member.employee_id))
	).length;
	const unexpectedSlipCount = slips.filter(
		(slip) => !memberIds.has(Number(slip.employee_id))
	).length;

	// Whole-month review across both streams (issue #506): the slips table's
	// stream filter must never hide a blocker found here.
	const review = buildPayrollRunRosterReview(roster, [...slipEmployeeIds]);

	// For every eligible employee still missing a slip, price a read-only
	// draft to name the blockers that would refuse Generate. Replace the bare
	// missing-slip prompt with those blockers (grouped per code) so HR sees the
	// required fixes before clicking; a ready draft keeps the missing-slip
	// blocker and its Generate action.
	const missingSlipMembers = eligible.filter(
		(member) => !slipEmployeeIds.has(Number(member.employee_id))
	);
	const draftBlockersByEmployee = new Map();
	for (const member of missingSlipMembers) {
		let draftBlockers = [];
		try {
			const draft = await loadPayrollDraftCalculation(db, member, period.month);
			if (draft?.status === 'blocked' && Array.isArray(draft.blockers)) {
				draftBlockers = summarizeDraftBlockers(draft.blockers);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			draftBlockers = [
				{
					code: 'payroll_draft_unavailable',
					message: `Payroll readiness could not be calculated: ${message}`,
					action:
						'Reload the Payroll Run; if the problem persists, report the unavailable payroll draft.',
				},
			];
		}
		if (draftBlockers.length > 0) {
			draftBlockersByEmployee.set(Number(member.employee_id), draftBlockers);
		}
	}
	const blockers = review.blockers.flatMap((blocker) => {
		if (blocker.code !== 'missing_slip') return [blocker];
		const draftBlockers = draftBlockersByEmployee.get(
			Number(blocker.employee_id)
		);
		if (!draftBlockers || draftBlockers.length === 0) return [blocker];
		return draftBlockers.map((draftBlocker) => ({
			...blocker,
			code: draftBlocker.code,
			message: draftBlocker.message,
			action: draftBlocker.action,
		}));
	});

	// Stale drafts (#510): a saved slip whose snapshot no longer matches the
	// current agreement terms or classified time must be explicitly
	// regenerated before the month can finalize. Frozen/legacy runs above
	// never flag history stale.
	const staleEmployees = await loadStalePayrollEmployees(
		db,
		period.month,
		members,
		slips
	);

	// Bonus selection is an explicit Generate option (#516 follow-up): list
	// only employees whose covering agreement has a positive bonus and mark
	// the pay stream so the Generate dialog can filter to the active tab.
	const bonusCandidates = eligible.flatMap((member) => {
		const profile = member.salary_profile;
		if (!profile || !flagEnabled(profile.bonus_applicable)) return [];
		const bonus = moneyOrNull(profile.bonus);
		if (bonus === null || bonus <= 0) return [];
		return [
			{
				employee_id: member.employee_id,
				employee_code: member.employee_code,
				name: member.name,
				pay_stream: payrollRunPayStream(member.salary_type),
				bonus,
			},
		];
	});

	return {
		basis: 'live',
		eligible_count: eligible.length,
		slip_count: slipCount,
		missing_slip_count: missingSlipCount,
		missing_profile_count: missingProfileCount,
		ambiguous_salary_count: ambiguousSalaryCount,
		unpriced_salary_count: unpricedSalaryCount,
		employment_issue_count: reviewCount,
		unexpected_slip_count: unexpectedSlipCount,
		excluded_count: roster.excluded.length,
		can_finalize:
			!!run &&
			run.status === 'draft' &&
			eligible.length > 0 &&
			missingSlipCount === 0 &&
			missingProfileCount === 0 &&
			ambiguousSalaryCount === 0 &&
			unpricedSalaryCount === 0 &&
			reviewCount === 0 &&
			unexpectedSlipCount === 0 &&
			staleEmployees.length === 0,
		stale_employees: staleEmployees,
		bonus_candidates: bonusCandidates,
		roster: { ...review, blockers, basis: 'live' },
		blockers,
		stream_counts: review.stream_counts,
		partial_month_count: review.partial_month_count,
	};
}
