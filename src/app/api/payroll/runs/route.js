import { NextResponse } from 'next/server';
import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	payrollPeriod,
	findPayrollRun,
	findMonthSlips,
	isSlipSubmitted,
	summarizeSlipRows,
	loadPayrollRunReadiness,
	payrollSubmissionState,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	loadFrozenPayrollRunRoster,
	loadPayrollRunRoster,
} from '@/lib/payroll-run-roster';
import { loadDraftReview } from '@/lib/payroll-draft-review';
import {
	loadPayrollCutover,
	payrollMonthLabel,
	payrollPricingRule,
} from '@/lib/payroll-cutover';

/**
 * GET - Read a month's Payroll Run, its totals and the completeness preflight.
 *
 * Query params:
 *  - month: Payroll month (YYYY-MM-01)
 *
 * `run` is null for a month that was never generated. `summary` always
 * describes the Payroll Slips currently on the month, across both Employee
 * Type streams, so the dashboard can sign off on the numbers before locking.
 *
 * `summary.is_paid` is the run-level paid indicator (issue #245): derived from
 * those slips on every read — true only when every slip of the month is paid —
 * and never stored on the run, so the header cannot disagree with per-slip
 * truth. It drops the moment one slip leaves `paid`, and a month with no slips
 * is not paid. `summary.paid_slips` is the count behind it.
 *
 * `submission` is `payrollSubmissionState`: submitted slips plus every expected
 * roster member who is not submitted. An expected Employee still blocked on an
 * employment date or pay agreement is named with that reason, so the run cannot
 * read complete by omitting them (#486).
 *
 * `readiness` is the admin completeness panel's contract:
 *  - `basis: 'live'`   — draft/no run; counts come from current employment
 *                        dates and pay agreements.
 *  - `basis: 'frozen'` — locked run with a saved finalization roster; counts
 *                        come from that immutable snapshot.
 *  - `basis: 'legacy'` — locked run predating saved rosters; `eligible_count`
 *                        is null because original membership cannot be proven.
 *  - `people` names every expected Employee as `ready` or `excluded`, with the
 *    reason and the screen that fixes it; `slips_outside_roster` names the
 *    slips that belong to nobody the month expects.
 * `can_finalize` is a preflight only; Finalize re-runs the same server-owned
 * review and names the same people.
 */
export async function GET(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db;
	try {
		const { searchParams } = new URL(request.url);
		const month = searchParams.get('month');
		const period = payrollPeriod(month);

		if (!period) {
			return NextResponse.json(
				{ success: false, error: 'Month is required (format: YYYY-MM-01)' },
				{ status: 400 }
			);
		}

		db = await dbConnect();

		const run = await findPayrollRun(db, period);
		const slips = await findMonthSlips(db, period.month);
		const summary = summarizeSlipRows(slips, period.month);
		// The same boundary the roster prices from, returned so the run page can
		// say whether this month requires reviewed agreed terms or keeps history.
		const cutover = await loadPayrollCutover(db);

		// Draft review text and staleness are read while the run still accepts a
		// submit — draft or processing. A finalized/paid run has no editable
		// drafts and never consults today's salary or Timesheet sources. One
		// roster snapshot answers both the completeness panel and the staleness
		// pass; a submitted slip is already recorded and is not reviewed again.
		const live = !run || run.status === 'draft' || run.status === 'processing';
		const roster = live
			? await loadPayrollRunRoster(db, period.month, { cutover })
			: null;
		const readiness = await loadPayrollRunReadiness(
			db,
			period,
			run,
			slips,
			roster ? { roster } : {}
		);
		const draftSlips = slips.filter((slip) => !isSlipSubmitted(slip));
		const draftReview = roster
			? await loadDraftReview(db, period.month, draftSlips, { roster })
			: { slip_count: 0, stale_count: 0, slips: [] };
		const staleBySlip = new Map(
			draftReview.slips.map((entry) => [entry.slip_id, entry])
		);
		const people = (readiness.people ?? []).map((person) => {
			const review = person.slip_id ? staleBySlip.get(person.slip_id) : null;
			return {
				...person,
				stale: review?.stale ?? false,
				stale_reasons: review?.reasons ?? [],
			};
		});
		readiness.people = people;
		readiness.stale_count = draftReview.stale_count;

		// Per-slip submission (#494): the run page lists submitted and
		// unsubmitted people by name, and only a complete run may be paid. A
		// finalized/paid run reads its saved roster so later Employee changes
		// cannot rewrite who the run expected; a legacy run with no saved roster
		// derives the lists from its slips and reports an unknown eligible count.
		const frozen =
			!live && run ? await loadFrozenPayrollRunRoster(db, period.month) : null;
		const submission = payrollSubmissionState(
			roster ?? (frozen ? { members: frozen.members, excluded: [] } : null),
			slips,
			{
				staleBySlip,
				...(frozen ? { eligibleMembers: frozen.members } : {}),
				// A historical finalized/paid run's NULL submission timestamps are
				// its recorded publication; list those slips as recorded without
				// inventing an actor or time.
				legacyRecorded:
					!!run && (run.status === 'finalized' || run.status === 'paid'),
			}
		);

		return NextResponse.json({
			success: true,
			data: {
				run,
				summary,
				readiness,
				submission,
				pricing: {
					rule: payrollPricingRule(cutover.month, period.month),
					cutover_month: cutover.month,
					cutover_label: cutover.month
						? payrollMonthLabel(cutover.month)
						: null,
				},
				draft_review: {
					slip_count: draftReview.slip_count,
					stale_count: draftReview.stale_count,
				},
			},
		});
	} catch (error) {
		if (error.status === 409) {
			return NextResponse.json(
				{ success: false, error: error.message, code: error.code },
				{ status: 409 }
			);
		}
		console.error('GET /api/payroll/runs error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load the Payroll Run',
				details: error.message,
			},
			{ status: 500 }
		);
	} finally {
		if (db) {
			try {
				db.release();
			} catch {
				// Ignore release errors
			}
		}
	}
}
