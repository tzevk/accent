/**
 * Per-slip Payroll Run submission (#494, ADR-0039).
 *
 * One monthly action attempts every eligible draft Payroll Slip in its own
 * SQL savepoint. A successful slip becomes the recorded, published slip and
 * atomically:
 *
 *   - records `submitted_at` / `submitted_by` on the slip,
 *   - freezes only that slip's Project cost allocation,
 *   - records Salary Use Protection for its agreement and month,
 *   - marks its submitted Timesheet version payrolled on the caller's
 *     connection,
 *   - writes a required `submit` audit row.
 *
 * A failure in any of those rolls that slip's savepoint back and leaves it a
 * draft with a named reason; the other slips still submit. The run becomes
 * `finalized` only when every expected roster member has a submitted slip and
 * no draft slip is left in the month; an expected member whose employment
 * dates or pay agreement still need review is named as an unsubmitted blocker
 * instead of being omitted. Otherwise it stays `processing`, where Generate may
 * still add the missing drafts after the operator fixes the input (#486).
 *
 * The caller owns the transaction and the run lock (`findPayrollRun` with
 * `forUpdate`), so a concurrent Generate, payment, or reopen serialises against
 * the same month row.
 */

import { formatMonth } from '@/lib/format';
import {
	payrollPeriod,
	findPayrollRun,
	findMonthSlips,
	isRunSubmittable,
	isSlipSubmitted,
	reviewPayrollRoster,
	submissionBlocker,
	summarizeSlipRows,
	SUBMISSION_REASON,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	loadPayrollRunRoster,
	savePayrollRunRoster,
} from '@/lib/payroll-run-roster';
import { loadDraftReview } from '@/lib/payroll-draft-review';
import { lockPayrollCutover } from '@/lib/payroll-cutover';
import {
	loadAllocationFreezeSources,
	freezeSlipAllocation,
} from '@/lib/company-expenditure';
import { recordSalaryAgreementUse } from '@/lib/salary-profile-store';
import { isFrappePayrollSlip } from '@/lib/payroll';
import { R } from '@/lib/money';
import { readPayrollSlipProvenanceBySlipId } from '@/server/payroll/slip-provenance';
import { markTimesheetPayrolled } from '@/server/timesheet-submission/store';
import {
	applyAdditionalSalariesOnSubmission,
	releaseAdditionalSalaryReservations,
} from '@/server/payroll-corrections/apply';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';

type Row = Record<string, unknown>;

/** The UTC DATETIME value a submission writes. */
function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** A slip-local refusal that rolls back only its savepoint. */
interface SlipFailureDetails {
	detail?: unknown;
	fix?: unknown;
	stale_reasons?: Array<{ code: string }>;
	[key: string]: unknown;
}

class SlipSubmissionFailure extends Error {
	reason: string;
	reasonLabel: string;
	details: SlipFailureDetails;

	constructor(
		reason: string,
		reasonLabel: string,
		details: SlipFailureDetails = {}
	) {
		super(reasonLabel);
		this.name = 'SlipSubmissionFailure';
		this.reason = reason;
		this.reasonLabel = reasonLabel;
		this.details = details;
	}
}

const TIMESHEET_REFUSAL = Object.freeze({
	not_found: {
		reason: SUBMISSION_REASON.TIMESHEET_MISSING,
		label:
			'The submitted Timesheet version no longer exists. Recalculate the draft from the current Timesheet.',
	},
	already_payrolled: {
		reason: SUBMISSION_REASON.TIMESHEET_ALREADY_PAYROLLED,
		label:
			'The Timesheet version was already recorded by another Payroll Slip, so these hours cannot be paid twice.',
	},
	superseded: {
		reason: SUBMISSION_REASON.TIMESHEET_SUPERSEDED,
		label:
			'The Timesheet version was superseded before payroll recorded it. The Employee must submit the corrected Timesheet and payroll must recalculate the draft.',
	},
});

/** What a slip wrote on success, as the response and audit read it. */
function submittedEntry(slip, member, freeze, submittedAt) {
	return {
		slip_id: Number(slip.id),
		employee_id: Number(slip.employee_id ?? member.employee_id),
		employee_code: slip.employee_code ?? member.employee_code ?? null,
		name: slip.name ?? member.name ?? null,
		net_pay: slip.net_pay ?? null,
		submitted_at: submittedAt,
		allocation_uid: freeze?.allocation_uid ?? null,
		allocation_version: freeze?.version ?? null,
		recorded_employer_cost: freeze?.recorded_employer_cost ?? null,
	};
}

/** A slip that was already recorded before this attempt wrote anything. */
function alreadySubmittedEntry(slip, member) {
	return {
		slip_id: Number(slip.id),
		employee_id: Number(slip.employee_id ?? member?.employee_id),
		employee_code: slip.employee_code ?? member?.employee_code ?? null,
		name: slip.name ?? member?.name ?? null,
		net_pay: slip.net_pay ?? null,
		submitted_at: slip.submitted_at,
		allocation_uid: null,
		allocation_version: null,
		recorded_employer_cost: null,
	};
}

function unsubmittedEntry(member, slip, failure) {
	return {
		slip_id: slip?.id ?? null,
		employee_id: Number(member.employee_id),
		employee_code: member.employee_code ?? null,
		name: member.name ?? null,
		net_pay: slip?.net_pay ?? null,
		reason: failure.reason,
		reason_label: failure.reasonLabel,
		...(failure.details?.detail ? { detail: failure.details.detail } : {}),
		...(failure.details?.fix ? { fix: failure.details.fix } : {}),
		...(failure.details?.stale_reasons
			? { stale_reasons: failure.details.stale_reasons }
			: {}),
	};
}

/** Why a Frappe-priced slip's evidence does not verify, as a sentence fragment. */
const FRAPPE_PROVENANCE_PROBLEM = {
	not_frappe_priced: 'it was not priced by the Frappe calculation',
	provenance_missing: 'no Payroll Slip provenance is recorded for it',
	provenance_invalid: 'its recorded provenance could not be verified',
	provenance_mismatch:
		'its recorded provenance disagrees with its stored figures or agreement',
};

/**
 * Whether one Frappe-priced slip carries verifiable provenance: a readable
 * provenance row for this Employee and month naming the same agreement the
 * slip records, with stored totals that still agree with the provenance
 * totals. Ported from the deleted Finalize gate (#501): per-slip submission
 * is the combined lifecycle, so the check lives here instead.
 */
async function assessFrappeSlip(db, slip, month) {
	if (!isFrappePayrollSlip(slip)) {
		return { valid: false, reason: 'not_frappe_priced', submissionId: null };
	}
	let stored;
	try {
		stored = await readPayrollSlipProvenanceBySlipId(db, Number(slip.id));
	} catch {
		return { valid: false, reason: 'provenance_invalid', submissionId: null };
	}
	if (!stored) {
		return { valid: false, reason: 'provenance_missing', submissionId: null };
	}
	const totals = stored.payload?.totals;
	const agrees =
		!!totals &&
		stored.employeeId === Number(slip.employee_id) &&
		stored.month === month &&
		stored.agreement.agreementId === Number(slip.salary_profile_id) &&
		R(slip.total_earnings).eq(R(totals.grossPay)) &&
		R(slip.total_deductions).eq(R(totals.totalDeductions)) &&
		R(slip.net_pay).eq(R(totals.netPay)) &&
		R(slip.total_employer_contributions).eq(
			R(totals.employerContributionTotal)
		) &&
		R(slip.employer_cost).eq(R(totals.periodCtc));
	if (!agrees) {
		return { valid: false, reason: 'provenance_mismatch', submissionId: null };
	}
	const rawId = stored.payload?.submittedTimesheet?.submissionId;
	return {
		valid: true,
		reason: null,
		submissionId:
			typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : null,
	};
}

/** Re-read the slip under the run lock, so its checks are the row written. */
async function readSlipForSubmission(db, slipId) {
	const [rows] = await db.execute(
		`SELECT *
       FROM payroll_slips
      WHERE id = ?
      LIMIT 1 FOR UPDATE`,
		[slipId]
	);
	return rows[0] ?? null;
}

/** Postconditions after a slip writes itself; any throw rolls the savepoint back. */
async function submitOneSlip({
	db,
	run,
	period,
	slip,
	member,
	actorId,
	now,
	stale,
	freezeSources,
}) {
	const current = await readSlipForSubmission(db, slip.id);
	if (!current) {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.SUBMISSION_FAILED,
			'The Payroll Slip disappeared while it was being submitted.'
		);
	}
	if (isSlipSubmitted(current)) {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.SUBMISSION_FAILED,
			'The Payroll Slip was submitted by another request. Refresh the run.'
		);
	}
	if (current.payment_status === 'paid') {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.SLIP_ALREADY_PAID,
			'A paid Payroll Slip cannot be submitted again.'
		);
	}
	if (current.payment_status === 'hold') {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.SLIP_ON_HOLD,
			'The Payroll Slip is on hold. Release the hold before submitting it.'
		);
	}
	if (stale?.stale) {
		const labels = (stale.reasons ?? []).map((reason) => reason.label);
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.STALE_DRAFT,
			`Stale draft: ${labels.join('; ')}. Recalculate it before submitting.`,
			{ stale_reasons: stale.reasons ?? [] }
		);
	}
	if (Number(current.net_pay) < 0) {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.NEGATIVE_NET_PAY,
			`Net pay is negative (${current.net_pay}); a negative payment is never submitted.`
		);
	}

	// A Frappe-priced slip (#501) submits only with verifiable provenance:
	// readable evidence naming the slip's agreement, with stored totals that
	// still agree. Anything else stays a draft by name, never repriced.
	let frappeSubmissionId: number | null = null;
	if (isFrappePayrollSlip(current)) {
		const assessed = await assessFrappeSlip(db, current, period.month);
		if (!assessed.valid) {
			const problem =
				FRAPPE_PROVENANCE_PROBLEM[assessed.reason ?? ''] ??
				assessed.reason ??
				'provenance_invalid';
			throw new SlipSubmissionFailure(
				SUBMISSION_REASON.SLIP_PROVENANCE_INVALID,
				`Frappe Payroll Slip evidence is not verifiable: ${problem}.`
			);
		}
		frappeSubmissionId = assessed.submissionId;
	}

	// Apply exactly the Additional Salary lines this draft priced. A new line,
	// a missing line, or an inactive Employee refuses this slip by name inside
	// its own savepoint, so another slip's correction cannot be skipped or paid
	// twice.
	const additionalSalaries = await applyAdditionalSalariesOnSubmission(db, {
		slip: current,
		month: period.month,
		actorId,
		payrollRunId: run.id,
		period,
		now,
	});
	if (!additionalSalaries.ok) {
		throw new SlipSubmissionFailure(
			additionalSalaries.code,
			additionalSalaries.label
		);
	}

	// The Timesheet transition goes first so a consumed version fails before the
	// slip looks recorded; the savepoint still rolls its `payrolled` write back.
	// A Frappe slip records its priced version in provenance (and, on drafts
	// generated by the combined calculator, in the slip column itself).
	const timesheetSubmissionId =
		current.timesheet_submission_id != null
			? Number(current.timesheet_submission_id)
			: frappeSubmissionId;
	if (
		timesheetSubmissionId != null &&
		Number.isSafeInteger(timesheetSubmissionId)
	) {
		const result = await markTimesheetPayrolled({
			submissionId: timesheetSubmissionId,
			payrollSlipId: Number(current.id),
			now,
			db,
		});
		if (!result.ok) {
			const refusal = TIMESHEET_REFUSAL[result.reason];
			throw new SlipSubmissionFailure(refusal.reason, refusal.label, {
				timesheet_reason: result.reason,
			});
		}
	}

	const submittedAt = databaseDateTime(now);
	const [updated] = await db.execute(
		`UPDATE payroll_slips
        SET submitted_at = ?,
            submitted_by = ?
      WHERE id = ?
        AND submitted_at IS NULL
        AND payment_status NOT IN ('paid', 'hold')`,
		[submittedAt, actorId, current.id]
	);
	if (updated.affectedRows !== 1) {
		throw new SlipSubmissionFailure(
			SUBMISSION_REASON.SUBMISSION_FAILED,
			'The Payroll Slip changed while it was being submitted. Refresh the run and submit it again.'
		);
	}

	// Only this slip's allocation is frozen. The month's other submitted slips
	// already have their own version; a failed savepoint leaves none behind.
	const freeze = await freezeSlipAllocation(
		db,
		{
			id: Number(current.id),
			employeeId: Number(current.employee_id),
			employerCost: Number(current.employer_cost ?? 0),
		},
		freezeSources
	);

	// Salary Use Protection: the agreement and month are now durable payroll
	// use evidence even after these slips are deleted or the run is reopened.
	// A duplicate use is a no-op, which makes a retry safe.
	await recordSalaryAgreementUse(db, {
		employeeId: Number(member.employee_id),
		// A Frappe slip's agreement is the Payroll Agreement that priced it,
		// recorded on the slip — never the member's legacy Salary Profile.
		agreementId: isFrappePayrollSlip(current)
			? Number(current.salary_profile_id)
			: member.profile_id,
		agreementSource: isFrappePayrollSlip(current)
			? 'payroll_agreements'
			: member.profile_source,
		month: period.month,
		evidence: 'payroll_finalization',
		evidenceContext: {
			payroll_run_id: run.id,
			payroll_slip_id: Number(current.id),
			submission: true,
			pay_basis: current.pay_basis ?? null,
		},
		actorId,
	});

	// Required: a submitted slip is only defensible with its attribution, so a
	// failed audit write rolls this savepoint back. Other slips are unaffected.
	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
		entityId: Number(current.id),
		action: PAYROLL_AUDIT_ACTION.SUBMIT,
		employeeId: Number(current.employee_id),
		payrollRunId: run.id,
		month: period.monthNumber,
		year: period.year,
		performedBy: actorId,
		oldValues: auditSnapshot({
			submitted_at: null,
			submitted_by: null,
			payment_status: current.payment_status,
			net_pay: current.net_pay,
		}),
		newValues: {
			submitted_at: submittedAt,
			submitted_by: actorId,
			net_pay: current.net_pay,
			employer_cost: current.employer_cost,
			pay_basis: current.pay_basis ?? null,
			timesheet_submission_id: current.timesheet_submission_id ?? null,
			allocation_uid: freeze.allocation_uid,
			allocation_version: freeze.version,
		},
		required: true,
	});

	return submittedEntry(current, member, freeze, submittedAt);
}

/**
 * Submit a month's draft Payroll Slips.
 *
 * `db` is the caller's open transaction connection; this function takes the
 * month's run row lock itself, re-reads the roster and slips under it, and
 * returns a shape the route can send without another read. It never throws for
 * an expected refusal — the returned `status` is the HTTP status to send.
 */
export async function submitPayrollRun({
	db,
	month,
	actorId,
	now = new Date(),
}) {
	const period = payrollPeriod(month);
	if (!period) {
		return {
			status: 400,
			body: { success: false, error: 'Month is required (format: YYYY-MM-01)' },
		};
	}

	// Settings before the run row: a cutover selection either commits before
	// this submission reads eligibility or waits for this shared lock. The roster
	// below then resolves every member from the same boundary.
	await lockPayrollCutover(db, { shared: true });

	const run = await findPayrollRun(db, period, { forUpdate: true });
	if (!run) {
		return {
			status: 404,
			body: {
				success: false,
				error: `No Payroll Run exists for ${formatMonth(
					period.month
				)}. Generate Payroll Slips for the month first.`,
			},
		};
	}
	if (!isRunSubmittable(run)) {
		return {
			status: 409,
			body: {
				success: false,
				error: `The Payroll Run for ${formatMonth(
					period.month
				)} is already ${run.status} — every submitted slip is recorded and locked.`,
			},
		};
	}

	// Run row, then the sorted Employee locks, then the slips. Every other
	// payroll writer takes the same order, so a concurrent generation, draft
	// recalculation, or payment either commits before this read or waits.
	const roster = await loadPayrollRunRoster(db, period.month, {
		forUpdate: true,
	});
	const slips = (await findMonthSlips(db, period.month)) as Row[];
	const partition = reviewPayrollRoster(roster, slips);

	// Staleness is computed once for the drafts that could be attempted; a
	// submitted slip is already recorded and is never compared again.
	const draftSlips = slips.filter((slip) => !isSlipSubmitted(slip));
	const draftReview = await loadDraftReview(db, period.month, draftSlips, {
		roster,
	});
	const staleBySlip = new Map(
		draftReview.slips.map((entry) => [entry.slip_id, entry])
	);
	const freezeSources = await loadAllocationFreezeSources(
		db,
		period.month,
		actorId,
		{ liveRoster: roster }
	);

	const byEmployee = new Map<number, Row>(
		slips.map((slip) => [Number(slip.employee_id), slip])
	);
	const eligibleIds = new Set(
		partition.eligible.map((member) => Number(member.employee_id))
	);
	const peopleById = new Map(
		partition.people.map((person) => [Number(person.employee_id), person])
	);
	const submitted: Row[] = [];
	const unsubmitted: Row[] = [];
	let attempted = 0;

	for (const member of roster.members) {
		const employeeId = Number(member.employee_id);
		const slip = byEmployee.get(employeeId) ?? null;

		// An expected Employee still blocked on employment dates or a pay
		// agreement cannot be attempted, and must keep the run partial by name.
		// Otherwise a missing agreement would disappear from the response and
		// the run would finalize without ever paying them (#486). Exception: a
		// Frappe-priced slip from a reviewed Payroll Agreement (agreement-only
		// member with no legacy profile) is attempted — the provenance gate in
		// submitOneSlip verifies its evidence before anything records.
		const attemptFrappeSlip =
			!!slip && isFrappePayrollSlip(slip) && !isSlipSubmitted(slip);
		if (!eligibleIds.has(employeeId) && !attemptFrappeSlip) {
			if (isSlipSubmitted(slip)) {
				submitted.push(alreadySubmittedEntry(slip, member));
				continue;
			}
			const blocked = submissionBlocker(member, peopleById.get(employeeId));
			unsubmitted.push(
				unsubmittedEntry(
					member,
					slip,
					new SlipSubmissionFailure(
						blocked?.reason ?? SUBMISSION_REASON.NOT_SUBMITTED,
						blocked?.reason_label ?? 'Payroll input still needs review',
						{
							detail: blocked?.detail,
							fix: blocked?.fix,
						}
					)
				)
			);
			continue;
		}

		if (!slip) {
			unsubmitted.push(
				unsubmittedEntry(
					member,
					null,
					new SlipSubmissionFailure(
						SUBMISSION_REASON.MISSING_SLIP,
						'No Payroll Slip exists for the month. Generate one, then submit again.'
					)
				)
			);
			continue;
		}
		if (isSlipSubmitted(slip)) {
			submitted.push(alreadySubmittedEntry(slip, member));
			continue;
		}

		attempted += 1;
		const savepoint = `payroll_slip_${Number(slip.id)}`;
		await db.query(`SAVEPOINT ${savepoint}`);
		try {
			const entry = await submitOneSlip({
				db,
				run,
				period,
				slip,
				member,
				actorId,
				now,
				stale: staleBySlip.get(Number(slip.id)) ?? null,
				freezeSources,
			});
			await db.query(`RELEASE SAVEPOINT ${savepoint}`);
			submitted.push(entry);
		} catch (error) {
			// The failed slip keeps none of its own writes; the transaction and the
			// slips that already submitted are untouched.
			await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
			await db.query(`RELEASE SAVEPOINT ${savepoint}`);
			const failure =
				error instanceof SlipSubmissionFailure
					? error
					: new SlipSubmissionFailure(
							SUBMISSION_REASON.SUBMISSION_FAILED,
							error instanceof Error ? error.message : String(error)
						);
			// A refused negative net or an Employee who can no longer be paid
			// releases the line back to pending; it is not applied to a draft.
			const additionalSalaryCannotApply =
				failure.reason ===
					SUBMISSION_REASON.ADDITIONAL_SALARY_EMPLOYEE_INELIGIBLE ||
				(failure.reason === SUBMISSION_REASON.STALE_DRAFT &&
					(failure.details?.stale_reasons ?? []).some(
						(stale) =>
							stale.code === 'additional_salary_employee_ineligible' ||
							stale.code === 'additional_salary_unavailable'
					));
			if (
				failure.reason === SUBMISSION_REASON.NEGATIVE_NET_PAY ||
				additionalSalaryCannotApply
			) {
				await releaseAdditionalSalaryReservations(db, Number(slip.id));
			}
			unsubmitted.push(unsubmittedEntry(member, slip, failure));
		}
	}

	// A draft slip that belongs to nobody the roster expects cannot be submitted
	// (there is no eligible member behind it) and must not be hidden from a
	// complete run: name it and keep the month partial.
	for (const slip of partition.unexpected as Row[]) {
		if (isSlipSubmitted(slip)) {
			submitted.push(alreadySubmittedEntry(slip, null));
			continue;
		}
		unsubmitted.push(
			unsubmittedEntry(
				{
					employee_id: slip.employee_id,
					employee_code: slip.employee_code ?? null,
					name: slip.name ?? null,
				},
				slip,
				new SlipSubmissionFailure(
					SUBMISSION_REASON.SLIP_OUTSIDE_ROSTER,
					'Payroll Slip belongs to no eligible member for the month. Remove it or correct employment dates before submitting.'
				)
			)
		);
	}

	const order = (left, right) =>
		Number(left.employee_id ?? 0) - Number(right.employee_id ?? 0) ||
		Number(left.slip_id ?? 0) - Number(right.slip_id ?? 0);
	submitted.sort(order);
	unsubmitted.sort(order);

	const complete = partition.eligible.length > 0 && unsubmitted.length === 0;
	const nextStatus = complete ? 'finalized' : 'processing';
	const summary = summarizeSlipRows(slips, period.month);

	const [updatedRun] = await db.execute(
		`UPDATE payroll_runs
        SET status = ?,
            processed_by = ?,
            processed_at = ?,
            finalized_by = ?,
            finalized_at = ?,
            total_employees = ?,
            total_gross = ?,
            total_deductions = ?,
            total_net_pay = ?,
            total_employer_contribution = ?
      WHERE id = ? AND status IN ('draft', 'processing')`,
		[
			nextStatus,
			actorId,
			databaseDateTime(now),
			complete ? actorId : null,
			complete ? databaseDateTime(now) : null,
			complete ? summary.headcount : 0,
			complete ? summary.total_gross : 0,
			complete ? summary.total_deductions : 0,
			complete ? summary.total_net_pay : 0,
			complete ? summary.total_employer_contribution : 0,
			run.id,
		]
	);
	if (updatedRun.affectedRows === 0) {
		return {
			status: 409,
			body: {
				success: false,
				error: `The Payroll Run for ${formatMonth(
					period.month
				)} changed while it was being submitted. Refresh the run and try again.`,
			},
		};
	}

	let rosterVersion: number | null = null;
	if (complete) {
		// The complete run saves the exact roster it submitted, so a later read
		// can prove coverage even after today's profiles change.
		const saved = await savePayrollRunRoster(db, run.id, roster, actorId);
		rosterVersion = saved.version;
	}

	const runState = {
		...run,
		status: nextStatus,
		processed_by: actorId,
		processed_at: databaseDateTime(now),
		finalized_by: complete ? actorId : null,
		finalized_at: complete ? databaseDateTime(now) : null,
		total_employees: complete ? summary.headcount : 0,
		total_gross: complete ? summary.total_gross : 0,
		total_deductions: complete ? summary.total_deductions : 0,
		total_net_pay: complete ? summary.total_net_pay : 0,
		total_employer_contribution: complete
			? summary.total_employer_contribution
			: 0,
	};

	// Best effort: the per-slip required rows are the defensible record; this
	// entry only describes the run transition and the counts behind it.
	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_RUN,
		entityId: run.id,
		action: PAYROLL_AUDIT_ACTION.SUBMIT,
		payrollRunId: run.id,
		month: period.monthNumber,
		year: period.year,
		performedBy: actorId,
		oldValues: auditSnapshot(run),
		newValues: {
			status: nextStatus,
			complete,
			eligible_count: partition.eligible.length,
			submitted_count: submitted.length,
			unsubmitted_count: unsubmitted.length,
			attempted,
			roster_version: rosterVersion,
		},
	});

	const message = complete
		? `Payroll Run for ${formatMonth(period.month)} submitted — ${submitted.length} Payroll Slip${
				submitted.length === 1 ? '' : 's'
			} recorded and published.`
		: `Payroll Run for ${formatMonth(period.month)} partially submitted — ${submitted.length} of ${partition.eligible.length} eligible slips recorded; ${unsubmitted.length} unsubmitted.`;

	return {
		status: 200,
		body: {
			success: true,
			message,
			data: {
				run: runState,
				status: nextStatus,
				complete,
				eligible_count: partition.eligible.length,
				submitted,
				unsubmitted,
				counts: {
					eligible: partition.eligible.length,
					submitted: submitted.length,
					unsubmitted: unsubmitted.length,
					attempted,
					already_submitted: submitted.length - attempted,
				},
				roster_version: rosterVersion,
			},
		},
	};
}
