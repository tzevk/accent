/**
 * Payroll Run lock helpers (issue #242).
 *
 * A Payroll Run is the month-level lifecycle record for one pay period.
 * Payroll Slips carry no FK to it, so the lock is always resolved by looking
 * the run up by month/year. One run covers both Employee Type streams (payroll
 * and contract) and `run_number` stays 1 — there are no off-cycle runs; arrears
 * flow into the next month's run.
 */

import { R, add, sub, toNumber } from '@/lib/money';
import {
	isFrappePayrollSlip,
	ptAdjustmentFor,
	slipFigures,
} from '@/lib/payroll';
import { withTransaction } from '@/utils/database';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { lockPayrollCutover } from '@/lib/payroll-cutover';
import {
	loadFrozenPayrollRunRoster,
	loadPayrollRunRoster,
} from '@/lib/payroll-run-roster';
import {
	discoverPayrollGenerationCandidates,
	resolvePayrollGenerationActivation,
} from '@/server/payroll/generation-wiring';

/**
 * Run statuses that lock the month against slip deletion and other
 * non-submission month writes.
 *
 * `processing` is a partial submission (#494): submitted slips are recorded
 * and published, so deleting any slip would strip a recorded figure from the
 * month. It still accepts missing-draft generation, draft review, and another
 * submit for the slips that are left; only `finalized`/`paid` are closed to new
 * slips (`isRunClosed`).
 */
const LOCKED_STATUSES = ['processing', 'finalized', 'paid'];

/** Run statuses whose slip set is final and has a saved roster. */
const CLOSED_STATUSES = ['finalized', 'paid'];

/** Run statuses a submit may still add slips to. */
const SUBMITTABLE_STATUSES = ['draft', 'processing'];

/**
 * Named per-slip submission outcomes (#494). #495/#497 consume these codes as
 * the published/unsubmitted vocabulary; they are never stored on a slip.
 */
export const SUBMISSION_REASON = Object.freeze({
	MISSING_SLIP: 'missing_slip',
	NOT_SUBMITTED: 'not_submitted',
	STALE_DRAFT: 'stale_draft',
	NEGATIVE_NET_PAY: 'negative_net_pay',
	SLIP_ALREADY_PAID: 'slip_already_paid',
	SLIP_ON_HOLD: 'slip_on_hold',
	SLIP_OUTSIDE_ROSTER: 'slip_outside_roster',
	TIMESHEET_MISSING: 'timesheet_submission_missing',
	TIMESHEET_ALREADY_PAYROLLED: 'timesheet_already_payrolled',
	TIMESHEET_SUPERSEDED: 'timesheet_superseded',
	ADDITIONAL_SALARY_ADDED: 'additional_salary_added',
	ADDITIONAL_SALARY_UNAVAILABLE: 'additional_salary_unavailable',
	ADDITIONAL_SALARY_EMPLOYEE_INELIGIBLE:
		'additional_salary_employee_ineligible',
	ADDITIONAL_SALARY_STALE: 'additional_salary_stale',
	SLIP_PROVENANCE_INVALID: 'slip_provenance_invalid',
	SUBMISSION_FAILED: 'submission_failed',
});

/** True when the run still accepts a submit attempt. */
export function isRunSubmittable(run) {
	return !!run && SUBMITTABLE_STATUSES.includes(run.status);
}

/** True when the slip is the recorded, published Payroll Slip (#494). */
export function isSlipSubmitted(slip) {
	return (
		!!slip &&
		slip.submitted_at !== null &&
		slip.submitted_at !== undefined &&
		slip.submitted_at !== ''
	);
}

/** Salary-readiness issue codes mirrored from `payroll-run-roster.ts`. */
export const SALARY_ISSUE = Object.freeze({
	MISSING_PROFILE: 'salary_profile_missing',
	AMBIGUOUS_PROFILE: 'salary_profile_ambiguous',
	MISSING_CTC: 'salary_ctc_missing',
	INVALID_CTC: 'salary_ctc_invalid',
	AGREED_AMOUNT_MISSING: 'salary_agreed_amount_missing',
	AGREED_TERMS_UNREVIEWED: 'salary_agreed_terms_unreviewed',
});

/**
 * The member's salary readiness issue, kept separate from its employment-date
 * `issue`. Older roster shapes without `salary_issue` are read as the ordinary
 * missing-agreement gap, never as an employment-date problem.
 */
export function salaryIssueOf(member) {
	if (member.salary_issue) return member.salary_issue;
	// A Payroll Agreement member (#501) is priced by the agreement, so no
	// legacy Salary Profile is required for salary readiness.
	if (
		member.profile_source === 'payroll_agreements' &&
		Number.isInteger(Number(member.profile_id)) &&
		Number(member.profile_id) > 0
	) {
		return null;
	}
	return member.salary_profile ? null : SALARY_ISSUE.MISSING_PROFILE;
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
		case SALARY_ISSUE.AGREED_AMOUNT_MISSING:
			return 'the agreement has no agreed amount for its Pay Basis';
		case SALARY_ISSUE.AGREED_TERMS_UNREVIEWED:
			return 'the agreement has no reviewed Pay Basis and agreed amount for the agreed-pay cutover';
		default:
			return 'the Salary Profile cannot price the month';
	}
}

/** Readiness reasons this module adds to the roster's own issue codes. */
export const REVIEW_REASON = Object.freeze({
	MISSING_SLIP: 'missing_slip',
	NOT_EMPLOYED: 'not_employed_in_month',
	SLIP_OUTSIDE_ROSTER: 'slip_outside_roster',
});

/**
 * Employment-date reasons as the completeness panel reads them. Kept local so
 * this route module does not import `utils/payroll-calculator`, which imports
 * this module back for the roster helpers.
 */
const EMPLOYMENT_REASON_LABELS = {
	employment_dates_missing: 'Employment dates are missing',
	employment_dates_invalid: 'Employment dates are invalid',
	work_outside_employment: 'Work is recorded outside their employment dates',
};

/** The one sentence a reviewer reads for a readiness reason code. */
function reviewReasonLabel(reason) {
	if (reason === REVIEW_REASON.MISSING_SLIP) {
		return 'No Payroll Slip for the month';
	}
	const employment = EMPLOYMENT_REASON_LABELS[reason];
	if (employment) return employment;
	const salary = salaryIssueLabel(reason);
	return salary[0].toUpperCase() + salary.slice(1);
}

/** The screen that fixes an employment-date or roster-membership problem. */
const EMPLOYEE_FIX = Object.freeze({
	label: 'Open employee details',
	href: '/employees',
});

/** The screen that fixes a missing Payroll Slip: this run's Generate action. */
const GENERATE_FIX = Object.freeze({
	label: 'Generate slips on this run',
	href: '/admin/payroll#payroll-run-actions',
});

/** The screen that fixes a covering-agreement problem for one Employee. */
const salaryProfileFix = (member) => ({
	label: 'Open Salary Profile',
	href: `/admin/payroll/salary-profiles/${member.employee_id}?date=${
		member.profile_date ?? ''
	}`,
});

/**
 * Partition the month's roster and slips into the exact sets Finalize checks,
 * and name every expected Employee from the same pass. The completeness panel
 * and the write command both call this, so the advisory review and the refusal
 * cannot name different people or disagree about a reason.
 */
export function reviewPayrollRoster(roster, slips) {
	const members = roster?.members ?? [];
	const slipsById = new Map(
		slips.map((slip) => [Number(slip.employee_id), slip])
	);
	const review = [];
	const withoutProfiles = [];
	const ambiguousSalaries = [];
	const unpricedSalaries = [];
	const eligible = [];
	const missing = [];
	const people = [];

	for (const member of members) {
		const hasSlip = slipsById.has(Number(member.employee_id));
		const salaryIssue = salaryIssueOf(member);
		let bucket;
		let detail = null;
		let fix = null;

		if (member.issue) {
			bucket = review;
			fix = EMPLOYEE_FIX;
		} else if (salaryIssue === SALARY_ISSUE.MISSING_PROFILE) {
			bucket = withoutProfiles;
			fix = salaryProfileFix(member);
		} else if (salaryIssue === SALARY_ISSUE.AMBIGUOUS_PROFILE) {
			bucket = ambiguousSalaries;
			const ids = (member.salary_conflict_ids ?? []).join(', ');
			detail = ids ? `Covering agreement ids ${ids}` : null;
			fix = salaryProfileFix(member);
		} else if (salaryIssue) {
			// Missing/invalid CTC — or any future agreement issue — is unpriced:
			// named with a fixing screen rather than silently becoming ready.
			bucket = unpricedSalaries;
			fix = salaryProfileFix(member);
		} else {
			bucket = eligible;
			if (!hasSlip) fix = GENERATE_FIX;
		}
		bucket.push(member);
		if (bucket === eligible && !hasSlip) missing.push(member);

		const reason =
			member.issue ??
			salaryIssue ??
			(hasSlip ? null : REVIEW_REASON.MISSING_SLIP);
		people.push(
			reviewPerson(member, {
				reason,
				detail,
				fix,
				hasSlip,
				slip: slipsById.get(Number(member.employee_id)) ?? null,
			})
		);
	}

	for (const member of roster?.excluded ?? []) {
		people.push({
			employee_id: member.employee_id,
			employee_code: member.employee_code,
			name: member.name,
			employee_type: null,
			salary_type: null,
			employment_start: null,
			employment_end: null,
			profile_date: null,
			has_slip: slipsById.has(Number(member.employee_id)),
			slip_id: slipsById.get(Number(member.employee_id))?.id ?? null,
			slip_payment_status:
				slipsById.get(Number(member.employee_id))?.payment_status ?? null,
			submitted_at:
				slipsById.get(Number(member.employee_id))?.submitted_at ?? null,
			pay_basis: slipsById.get(Number(member.employee_id))?.pay_basis ?? null,
			stale: false,
			stale_reasons: [],
			state: 'excluded',
			reason: REVIEW_REASON.NOT_EMPLOYED,
			reason_label: member.reason,
			detail: null,
			fix: EMPLOYEE_FIX,
		});
	}
	people.sort(comparePeople);

	const rosterEmployeeIds = new Set(
		members.map((member) => Number(member.employee_id))
	);
	const unexpected = slips.filter(
		(slip) => !rosterEmployeeIds.has(Number(slip.employee_id))
	);

	return {
		review,
		withoutProfiles,
		ambiguousSalaries,
		unpricedSalaries,
		eligible,
		missing,
		unexpected,
		people,
		slips_outside_roster: unexpected.map(outsideRosterSlip),
	};
}

/** Employee-code order, digit runs compared as numbers. */
const personOrder = new Intl.Collator('en', { numeric: true });

function comparePeople(left, right) {
	return (
		personOrder.compare(
			String(left.employee_code ?? ''),
			String(right.employee_code ?? '')
		) || left.employee_id - right.employee_id
	);
}

function reviewPerson(member, { reason, detail, fix, hasSlip, slip = null }) {
	return {
		employee_id: member.employee_id,
		employee_code: member.employee_code,
		name: member.name,
		employee_type: member.employee_type ?? null,
		salary_type: member.salary_type ?? null,
		employment_start: member.employment_start ?? null,
		employment_end: member.employment_end ?? null,
		profile_date: member.profile_date ?? null,
		has_slip: hasSlip,
		slip_id: slip?.id ?? null,
		slip_payment_status: slip?.payment_status ?? null,
		submitted_at: slip?.submitted_at ?? null,
		pay_basis: slip?.pay_basis ?? null,
		// Draft staleness is merged by the run read (it needs the month's
		// current sources). A frozen roster has no reviewable drafts.
		stale: false,
		stale_reasons: [],
		state: reason ? 'excluded' : 'ready',
		reason: reason ?? null,
		reason_label: reason ? reviewReasonLabel(reason) : null,
		detail: detail ?? null,
		fix: reason ? fix : null,
	};
}

/** A Payroll Slip that belongs to nobody the month expects. */
function outsideRosterSlip(slip) {
	return {
		slip_id: slip.id,
		employee_id: slip.employee_id,
		employee_code: slip.employee_code ?? null,
		name: slip.name ?? `Employee #${slip.employee_id}`,
		reason: REVIEW_REASON.SLIP_OUTSIDE_ROSTER,
		reason_label: 'Payroll Slip belongs to no expected member for the month',
		fix: {
			label: 'Open Payroll Slip',
			href: `/admin/payroll/slips/${slip.id}`,
		},
	};
}

/** The expected people of a frozen roster — already eligible at finalization. */
function frozenReviewPeople(frozen, slips) {
	const slipsById = new Map(
		slips.map((slip) => [Number(slip.employee_id), slip])
	);
	return frozen.members
		.map((member) => {
			const hasSlip = slipsById.has(Number(member.employee_id));
			return reviewPerson(member, {
				reason: hasSlip ? null : REVIEW_REASON.MISSING_SLIP,
				detail: null,
				fix: hasSlip ? null : GENERATE_FIX,
				hasSlip,
				slip: slipsById.get(Number(member.employee_id)) ?? null,
			});
		})
		.sort(comparePeople);
}

/** Every run read returns these columns, so route responses share one shape. */
const RUN_COLUMNS = `id, month, year, run_number, status, total_employees, total_gross,
       total_deductions, total_net_pay, total_employer_contribution,
       processed_by, processed_at, finalized_by, finalized_at`;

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
 * True when the run's slip set is final and no Payroll Slip may be added.
 *
 * `processing` is deliberately not closed: a partial submission may still be
 * missing an Employee's draft after their agreement or employment input is
 * fixed. Generation is always "missing only" (existing slips are skipped or
 * refused), so allowing it cannot reprice a recorded slip.
 */
export function isRunClosed(run) {
	return !!run && CLOSED_STATUSES.includes(run.status);
}

/**
 * SQL for the self-service publish rule (ADR-0008, #494): a Payroll Slip is
 * visible to its Employee when the slip itself is submitted, when its month has
 * no Payroll Run row at all (the grandfathered historical slips), or when it is
 * linked to a finalized/paid run from before per-slip submission. Those
 * historical rows have `submitted_at IS NULL` and stay visible without inventing
 * submission evidence.
 *
 * The finalized/paid fallback is safe because #494's completion rule finalizes
 * only when every eligible roster member has a submitted slip and no draft slip
 * is left in the month. A new finalized/paid run therefore cannot contain an
 * unsubmitted slip; the fallback reaches only rows recorded before per-slip
 * submission. Publication is per slip, not per run: a partial `processing` run
 * publishes exactly the slips that were submitted, and a failed draft stays
 * private.
 *
 * `join` and `where` are used together: the predicate reads the joined run
 * alias, and `params` are the bindings the caller appends after its own. The
 * join compares the run's integer month/year against YEAR()/MONTH() of the slip
 * because `payroll_slips.month` is a DATE; that also holds when a caller sends
 * 'YYYY-MM', since a stored slip month is always the first of its month.
 */
const RECORDED_RUN_STATUSES_SQL = `'finalized', 'paid'`;

export const SLIP_VISIBILITY = {
	join: `LEFT JOIN payroll_runs pr
              ON pr.month = MONTH(ps.month) AND pr.year = YEAR(ps.month)
             AND pr.run_number = 1`,
	where: `(ps.submitted_at IS NOT NULL OR pr.id IS NULL OR pr.status IN (${RECORDED_RUN_STATUSES_SQL}))`,
	params: [],
};

/**
 * Correlated SQL form of `isSlipPublished` for a slip UPDATE guard.
 *
 * Kept beside `SLIP_VISIBILITY` so the self-service read, the per-slip payment
 * write, and the bulk payment write decide publication from the same facts:
 * submitted, no run row, or a finalized/paid historical run. The same
 * finalization invariant (no new finalized run can contain an unsubmitted slip)
 * makes the status fallback historical-only. No `submitted_at`/`submitted_by`
 * is written for these rows.
 */
export const SLIP_RECORDED_SQL = `(ps.submitted_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM payroll_runs pr
     WHERE pr.month = MONTH(ps.month) AND pr.year = YEAR(ps.month)
       AND pr.run_number = 1)
  OR EXISTS (
    SELECT 1 FROM payroll_runs pr
     WHERE pr.month = MONTH(ps.month) AND pr.year = YEAR(ps.month)
       AND pr.run_number = 1
       AND pr.status IN (${RECORDED_RUN_STATUSES_SQL})))`;

/**
 * The per-slip publication predicate in JavaScript, for a write that must
 * decide whether one already-read slip is published before it acts.
 *
 * A submitted slip is published. A slip with no Payroll Run row is a
 * grandfathered historical slip and stays published. A slip linked to a
 * finalized or paid run published before per-slip submission (#494) keeps that
 * publication even though its `submitted_at` is NULL. The finalization
 * invariant keeps this fallback historical: a new finalized/paid run cannot
 * contain an unsubmitted slip. Keep this in lockstep with `SLIP_VISIBILITY` and
 * `SLIP_RECORDED_SQL`; no submission actor or time is invented for the row.
 */
export function isSlipPublished(slip, run) {
	if (slip?.submitted_at) return true;
	if (!run) return true;
	return run.status === 'finalized' || run.status === 'paid';
}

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
 * a month's first write), refuses a closed (finalized/paid) month, and hands
 * the locked connection to the writer. A `processing` month stays open to a
 * generator because every generator skips or refuses an existing slip; it can
 * only add the drafts that are still missing. Callers that already own that
 * transaction pass their connection instead and call the generator directly.
 *
 * A closed run throws a retryable 409-shaped error rather than writing slips
 * behind the recorded run's back.
 */
export async function withPayrollRunWriteLock(month, fn) {
	const period = payrollPeriod(month);
	if (!period) {
		throw new Error(`Invalid month format. Use YYYY-MM-01`);
	}

	return withTransaction(
		async (db) => {
			// Settings before the run row: the cutover command validates the unused
			// month under an exclusive lock, so this shared lock makes a concurrent
			// selection either land before pricing or wait for it.
			await lockPayrollCutover(db, { shared: true });
			let run = await findPayrollRun(db, period, { forUpdate: true });
			if (isRunClosed(run)) {
				throw Object.assign(
					new Error(
						`The Payroll Run for ${period.month} is ${run.status} and locked — its Payroll Slips are recorded and cannot be generated again.`
					),
					{ code: 'payroll_run_locked', status: 409 }
				);
			}

			if (!run) {
				await createDraftPayrollRun(db, period);
				run = await findPayrollRun(db, period, { forUpdate: true });
				if (isRunClosed(run)) {
					throw Object.assign(
						new Error(
							`The Payroll Run for ${period.month} is ${run.status} and locked — its Payroll Slips are recorded and cannot be generated again.`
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
              ps.salary_profile_source,
              ps.total_employer_contributions, ps.employer_cost,
              ps.pay_basis, ps.priced_from, ps.submitted_at, ps.submitted_by,
              ps.timesheet_submission_id,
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
 */
export function summarizeSlipRows(slips, month) {
	const sum = (pick) =>
		toNumber(slips.reduce((total, slip) => add(total, pick(slip)), R(0)));
	const paidSlips = slips.filter(
		(slip) => slip.payment_status === 'paid'
	).length;
	const submittedSlips = slips.filter(isSlipSubmitted).length;

	// The month's money is the Payroll Slips' own figures (src/lib/payroll.js) —
	// the same ones the run dashboard, the Payroll Slip document and both PDFs
	// print — so the confirmation that asks an admin to sign off on these totals
	// cannot quote a number the screen behind it contradicts. The `gross` column
	// is the full-month contractual gross, not what the month earned, so it is
	// not the total here.
	//
	// February's PT is a flat FEBRUARY_PT for everyone, so the deductions carry
	// the same correction the dashboard shows per slip; a summary that skipped it
	// would disagree with that screen for one month a year.
	const gross = sum((slip) => slipFigures(slip).gross);
	const deductions = sum((slip) =>
		add(slipFigures(slip).deductions, ptAdjustmentFor(slip, month))
	);

	return {
		headcount: slips.length,
		total_gross: gross,
		total_deductions: deductions,
		total_net_pay: toNumber(sub(gross, deductions)),
		total_employer_contribution: sum(
			(slip) => slip.total_employer_contributions
		),
		paid_slips: paidSlips,
		is_paid: slips.length > 0 && paidSlips === slips.length,
		// Submission progress of the slips that exist. Completeness against the
		// eligible roster is `payrollSubmissionState`, because a missing slip is
		// not visible here at all.
		submitted_slips: submittedSlips,
		unsubmitted_slips: slips.length - submittedSlips,
	};
}

/** Headcount, money totals and payment progress of the month's Payroll Slips. */
export async function summarizeMonthSlips(db, month) {
	return summarizeSlipRows(await findMonthSlips(db, month), month);
}

/** One named person's submission outcome, as the run read and UI publish it. */
function submissionEntry(slip, member, outcome = {}) {
	return {
		slip_id: slip?.id ?? null,
		employee_id: member?.employee_id ?? slip?.employee_id ?? null,
		employee_code: member?.employee_code ?? slip?.employee_code ?? null,
		name: member?.name ?? slip?.name ?? null,
		net_pay: slip?.net_pay ?? null,
		submitted_at: slip?.submitted_at ?? null,
		...outcome,
	};
}

/**
 * The named unresolved input that keeps an expected roster member out of a
 * Payroll Slip, or null when the roster can price them.
 *
 * The completeness review's own `reason`, `reason_label`, `detail` and `fix`
 * are reused, so the submission lists and the panel cannot name one Employee
 * with two different reasons. `missing_slip` is not a roster-input blocker;
 * submission handles it separately so an eligible Employee without a draft is
 * directed to Generate rather than to a source screen.
 */
/** @param {Record<string, unknown> | null} [person] */
export function submissionBlocker(member, person = null) {
	const reason =
		person?.reason ?? member.issue ?? salaryIssueOf(member) ?? null;
	if (!reason || reason === REVIEW_REASON.MISSING_SLIP) return null;
	return {
		reason,
		reason_label: person?.reason_label ?? reviewReasonLabel(reason),
		detail: person?.detail ?? null,
		fix:
			person?.fix ?? (member.issue ? EMPLOYEE_FIX : salaryProfileFix(member)),
	};
}

/**
 * The per-slip submission state of a month (#494, #486).
 *
 * `submitted` lists the recorded slips — every slip already submitted, whether
 * earlier or in this attempt — and `unsubmitted` names every expected roster
 * member who was not submitted, with one reason. An eligible member without a
 * draft is `missing_slip`; a member whose employment dates or pay agreement
 * still need review is named with that roster reason (for example
 * `salary_profile_missing`) until the input is fixed, so the month cannot read
 * complete by omission. A draft that has not been attempted yet is
 * `not_submitted`; a stale, negative, paid, held, or Timesheet-blocked draft
 * keeps its precise reason. A slip outside the roster is named too: the run is
 * complete only when every expected member is submitted and no hidden draft
 * slip is left in the month. People the roster proved are not employed in the
 * month are not expected and never block completion.
 *
 * `roster` is null for a legacy run with no saved roster; then the state is
 * derived from the slips alone and `eligible_count` is null because the
 * original membership cannot be proven.
 *
 * `legacyRecorded` is set for a finalized/paid run whose slips predate per-slip
 * submission. Their `submitted_at` is NULL, but the run status is their recorded
 * publication (the same rule as `isSlipPublished`); they are listed as recorded
 * with `legacy_recorded: true` and no invented submission actor or time. #494's
 * completion rule guarantees a new finalized/paid run has no such slip.
 */
export function payrollSubmissionState(roster, slips, options = {}) {
	const staleBySlip = options.staleBySlip ?? new Map();
	const legacyRecorded = options.legacyRecorded === true;
	const submitted = [];
	const unsubmitted = [];
	const eligibleById = options.eligibleMembers
		? new Map(
				options.eligibleMembers.map((member) => [
					Number(member.employee_id),
					member,
				])
			)
		: null;
	const recorded = (slip) => isSlipSubmitted(slip) || legacyRecorded;

	if (!roster && !eligibleById) {
		for (const slip of slips) {
			if (recorded(slip)) {
				submitted.push(
					submissionEntry(
						slip,
						null,
						isSlipSubmitted(slip) ? {} : { legacy_recorded: true }
					)
				);
			} else {
				unsubmitted.push(
					submissionEntry(slip, null, {
						reason: SUBMISSION_REASON.NOT_SUBMITTED,
						reason_label: 'Draft Payroll Slip not submitted',
					})
				);
			}
		}
		return {
			complete: slips.length > 0 && unsubmitted.length === 0,
			eligible_count: null,
			submitted_count: submitted.length,
			unsubmitted_count: unsubmitted.length,
			submitted,
			unsubmitted,
		};
	}

	const partition = eligibleById
		? {
				eligible: [...eligibleById.values()],
				unexpected: slips.filter(
					(slip) => !eligibleById.has(Number(slip.employee_id))
				),
			}
		: reviewPayrollRoster(roster, slips);
	const expected = eligibleById ? partition.eligible : (roster?.members ?? []);
	const eligibleIds = new Set(
		partition.eligible.map((member) => Number(member.employee_id))
	);
	const peopleById = new Map(
		(partition.people ?? []).map((person) => [
			Number(person.employee_id),
			person,
		])
	);
	const byEmployee = new Map(
		slips.map((slip) => [Number(slip.employee_id), slip])
	);

	for (const member of expected) {
		const employeeId = Number(member.employee_id);
		const slip = byEmployee.get(employeeId) ?? null;
		if (recorded(slip)) {
			submitted.push(
				submissionEntry(
					slip,
					member,
					isSlipSubmitted(slip) ? {} : { legacy_recorded: true }
				)
			);
			continue;
		}

		// An expected Employee whose input is still unresolved cannot be
		// submitted, but must be named. Ignoring them let a run report complete
		// with an Employee who was never going to be paid (#486).
		if (!eligibleIds.has(employeeId)) {
			const blocked = submissionBlocker(member, peopleById.get(employeeId));
			unsubmitted.push(
				submissionEntry(slip, member, {
					reason: blocked.reason,
					reason_label: blocked.reason_label,
					detail: blocked.detail,
					fix: blocked.fix,
				})
			);
			continue;
		}

		if (!slip) {
			unsubmitted.push(
				submissionEntry(null, member, {
					reason: SUBMISSION_REASON.MISSING_SLIP,
					reason_label: 'No Payroll Slip for the month',
				})
			);
			continue;
		}

		const stale = staleBySlip.get(slip.id) ?? null;
		if (stale?.stale) {
			unsubmitted.push(
				submissionEntry(slip, member, {
					reason: SUBMISSION_REASON.STALE_DRAFT,
					reason_label: `Stale draft: ${(stale.reasons ?? [])
						.map((entry) => entry.label)
						.join('; ')}`,
					stale_reasons: stale.reasons ?? [],
				})
			);
			continue;
		}
		if (Number(slip.net_pay) < 0) {
			unsubmitted.push(
				submissionEntry(slip, member, {
					reason: SUBMISSION_REASON.NEGATIVE_NET_PAY,
					reason_label: `Net pay is negative (${slip.net_pay})`,
				})
			);
			continue;
		}
		if (slip.payment_status === 'paid') {
			unsubmitted.push(
				submissionEntry(slip, member, {
					reason: SUBMISSION_REASON.SLIP_ALREADY_PAID,
					reason_label: 'Payroll Slip is already paid',
				})
			);
			continue;
		}
		if (slip.payment_status === 'hold') {
			unsubmitted.push(
				submissionEntry(slip, member, {
					reason: SUBMISSION_REASON.SLIP_ON_HOLD,
					reason_label: 'Payroll Slip is on hold',
				})
			);
			continue;
		}
		unsubmitted.push(
			submissionEntry(slip, member, {
				reason: SUBMISSION_REASON.NOT_SUBMITTED,
				reason_label: 'Draft Payroll Slip not submitted',
			})
		);
	}

	for (const slip of partition.unexpected) {
		if (recorded(slip)) {
			submitted.push(
				submissionEntry(
					slip,
					null,
					isSlipSubmitted(slip) ? {} : { legacy_recorded: true }
				)
			);
			continue;
		}
		unsubmitted.push(
			submissionEntry(slip, null, {
				reason: SUBMISSION_REASON.SLIP_OUTSIDE_ROSTER,
				reason_label:
					'Payroll Slip belongs to no expected member for the month',
			})
		);
	}

	const order = (left, right) =>
		Number(left.employee_id ?? 0) - Number(right.employee_id ?? 0) ||
		Number(left.slip_id ?? 0) - Number(right.slip_id ?? 0);
	submitted.sort(order);
	unsubmitted.sort(order);

	return {
		complete: partition.eligible.length > 0 && unsubmitted.length === 0,
		eligible_count: partition.eligible.length,
		submitted_count: submitted.length,
		unsubmitted_count: unsubmitted.length,
		submitted,
		unsubmitted,
	};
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
 * (`ambiguous_salary_count`) and an existing agreement with no usable CTC
 * (`unpriced_salary_count`). Salary ambiguity is never reported as an
 * employment-date problem.
 *
 * `people` names every expected Employee of the month, across both pay streams,
 * as `ready` or `excluded` with one precise `reason`, a reviewer sentence
 * (`reason_label`) and the `fix` screen for that reason. A fully eligible
 * member without a Payroll Slip is `missing_slip`, so `ready_count` is the set
 * Finalize would accept as-is. `slips_outside_roster` names the other side of
 * the check: Payroll Slips that belong to nobody the month expects. The
 * submit command calls `reviewPayrollRoster` — the same partition — so the
 * advisory review and the write command cannot name different people.
 *
 * Activated (#501) draft months answer from the same generation candidate
 * population generation priced (legacy roster plus
 * reviewed-agreement-only employees), never from legacy Salary Profiles
 * alone: a candidate without a legacy profile is not a missing-profile gap
 * there, and only a Frappe-priced slip counts toward readiness. Blocked
 * activation (malformed config or unreadable/invalid calculation settings)
 * throws instead of answering from the legacy roster — fail closed, exactly
 * as generation refuses. Locked runs keep answering from their saved roster
 * or the legacy basis above, untouched by activation.
 */
export async function loadPayrollRunReadiness(
	db,
	period,
	run,
	slips,
	options = {}
) {
	const slipEmployeeIds = new Set(
		slips.map((slip) => Number(slip.employee_id))
	);
	const slipCount = slips.length;

	// A `processing` run is still an open submission: its membership comes from
	// the live roster, not a saved one, so a resolved input can be priced.
	if (run && CLOSED_STATUSES.includes(run.status)) {
		const frozen = await loadFrozenPayrollRunRoster(db, period.month);
		if (frozen) {
			const memberIds = new Set(
				frozen.members.map((member) => Number(member.employee_id))
			);
			const missingSlipCount = frozen.members.filter(
				(member) => !slipEmployeeIds.has(Number(member.employee_id))
			).length;
			const unexpected = slips.filter(
				(slip) => !memberIds.has(Number(slip.employee_id))
			);
			return {
				basis: 'frozen',
				eligible_count: frozen.members.length,
				ready_count: frozen.members.length - missingSlipCount,
				slip_count: slipCount,
				missing_slip_count: missingSlipCount,
				missing_profile_count: 0,
				ambiguous_salary_count: 0,
				unpriced_salary_count: 0,
				employment_issue_count: 0,
				unexpected_slip_count: unexpected.length,
				excluded_count: 0,
				people: frozenReviewPeople(frozen, slips),
				slips_outside_roster: unexpected.map(outsideRosterSlip),
				can_finalize: false,
			};
		}

		// Locked legacy run: do not promise a completeness the data cannot prove.
		return {
			basis: 'legacy',
			eligible_count: null,
			ready_count: 0,
			slip_count: slipCount,
			missing_slip_count: 0,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: 0,
			unexpected_slip_count: 0,
			excluded_count: 0,
			people: [],
			slips_outside_roster: [],
			can_finalize: false,
		};
	}
	// Activated draft months (#501): same candidate population Finalize gates
	// on, read without locks. `missing` keeps the legacy live roster below
	// exactly as before.
	const activation = await resolvePayrollGenerationActivation(db, period.month);
	if (activation.kind === 'blocked') {
		throw Object.assign(new Error(activation.message), {
			code: activation.code,
			status: 409,
		});
	}
	if (activation.kind === 'found') {
		const lastDay = new Date(
			Date.UTC(period.year, period.monthNumber, 0)
		).getUTCDate();
		const candidates = await discoverPayrollGenerationCandidates(db, {
			month: period.month,
			start: period.month,
			end: `${period.month.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`,
			scopeIds: null,
			lock: false,
		});
		const reviewCount = candidates.filter(
			(candidate) => candidate.employmentIssue
		).length;
		const priced = candidates.filter((candidate) => !candidate.employmentIssue);
		const frappeSlipEmployeeIds = new Set(
			slips
				.filter((slip) => isFrappePayrollSlip(slip))
				.map((slip) => Number(slip.employee_id))
		);
		const missingSlipCount = priced.filter(
			(candidate) => !frappeSlipEmployeeIds.has(Number(candidate.employeeId))
		).length;
		const candidateIds = new Set(
			candidates.map((candidate) => Number(candidate.employeeId))
		);
		const unexpectedSlipCount = slips.filter(
			(slip) => !candidateIds.has(Number(slip.employee_id))
		).length;
		return {
			basis: 'live',
			eligible_count: priced.length,
			slip_count: slipCount,
			missing_slip_count: missingSlipCount,
			missing_profile_count: 0,
			ambiguous_salary_count: 0,
			unpriced_salary_count: 0,
			employment_issue_count: reviewCount,
			unexpected_slip_count: unexpectedSlipCount,
			excluded_count: 0,
			can_finalize:
				!!run &&
				run.status === 'draft' &&
				priced.length > 0 &&
				missingSlipCount === 0 &&
				reviewCount === 0 &&
				unexpectedSlipCount === 0,
		};
	}

	// A live draft review already loaded the roster for its staleness pass; the
	// caller can pass it so the panel and that pass cannot read two snapshots.
	const roster =
		options.roster ?? (await loadPayrollRunRoster(db, period.month));
	const monthReview = reviewPayrollRoster(roster, slips);
	const missingSlipCount = monthReview.missing.length;

	return {
		basis: 'live',
		eligible_count: monthReview.eligible.length,
		ready_count: monthReview.eligible.length - missingSlipCount,
		slip_count: slipCount,
		missing_slip_count: missingSlipCount,
		missing_profile_count: monthReview.withoutProfiles.length,
		ambiguous_salary_count: monthReview.ambiguousSalaries.length,
		unpriced_salary_count: monthReview.unpricedSalaries.length,
		employment_issue_count: monthReview.review.length,
		unexpected_slip_count: monthReview.unexpected.length,
		excluded_count: roster.excluded.length,
		people: monthReview.people,
		slips_outside_roster: monthReview.slips_outside_roster,
		can_finalize:
			!!run &&
			SUBMITTABLE_STATUSES.includes(run.status) &&
			monthReview.eligible.length > 0 &&
			missingSlipCount === 0 &&
			monthReview.withoutProfiles.length === 0 &&
			monthReview.ambiguousSalaries.length === 0 &&
			monthReview.unpricedSalaries.length === 0 &&
			monthReview.review.length === 0 &&
			monthReview.unexpected.length === 0,
	};
}
