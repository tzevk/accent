/**
 * Reopen an unpaid Payroll Run by cancel-and-redo (#497, ADR-0039).
 *
 * One transaction under the month's run lock:
 *
 *   1. Refuse a draft/cancelled run, any paid slip, or a financially closed
 *      month before writing anything.
 *   2. Write a required audit snapshot of the run, its latest saved roster
 *      version, and every slip's recorded figures/provenance.
 *   3. Un-payroll each linked Timesheet version on the caller's connection so
 *      the RESTRICT foreign key allows the slip to be deleted.
 *   4. Append one `reopened` allocation event per slip with its full
 *      allocation/share snapshot, then delete the allocations and shares.
 *   5. Delete the month's slips, which also withdraws employee publication,
 *      and return the run to a cleared draft.
 *
 * Salary Use Protection and saved roster versions are never touched: they are
 * the durable evidence a later Generate/Finalize must see.
 */

import { formatMonth } from '@/lib/format';
import {
	payrollPeriod,
	findPayrollRun,
	summarizeSlipRows,
} from '@/app/api/payroll/_lib/payroll-run';
import { closeRefusalForMonth } from '@/lib/company-expenditure';
import { unpayrollForSlip } from '@/server/timesheet-submission/store';
import {
	loadAdditionalSalaryLinesForSlips,
	releaseReopenedAdditionalSalaries,
} from '@/server/payroll-corrections/apply';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';

type Row = Record<string, unknown>;

/**
 * Run statuses a super-admin may reopen.
 *
 * `processing` is a partial submission (#494): some slips are recorded, so the
 * month must be cancellable as a whole. `paid` is only a legacy stored value —
 * the live paid state is derived from the slips — and it is accepted for the
 * same reason the pre-#494 route accepted it; a genuinely paid month is still
 * refused by the paid-slip check.
 */
const REOPENABLE_STATUSES = ['processing', 'finalized', 'paid'];

/** The columns reopen clears, so the product never shows a stale submission. */
export const CLEARED_ON_REOPEN = {
	processed_by: null,
	processed_at: null,
	finalized_by: null,
	finalized_at: null,
	total_employees: 0,
	total_gross: 0,
	total_deductions: 0,
	total_net_pay: 0,
	total_employer_contribution: 0,
};

/**
 * An expected conflict discovered after the transaction has begun. The caller
 * must let it escape so `withTransaction` rolls back the audit and run writes
 * that preceded it, then send `status`/`body` to the client.
 */
export class PayrollReopenConflict extends Error {
	status: number;
	body: Record<string, unknown>;

	constructor(status: number, body: Record<string, unknown>) {
		super(
			String(
				body?.error ?? 'The Payroll Run changed while it was being reopened'
			)
		);
		this.name = 'PayrollReopenConflict';
		this.status = status;
		this.body = body;
	}
}

/** The refusal a month with paid slips always gets, from either check. */
function paidSlipsRefusal(paidSlips, monthLabel) {
	return {
		success: false,
		error: `Cannot reopen ${monthLabel}: ${paidSlips} Payroll Slip${
			paidSlips === 1 ? ' is' : 's are'
		} already paid — a paid month is permanent.`,
		paid_slips: paidSlips,
	};
}

/**
 * The month's slips as the removal sees them: the full stored row (the audit
 * snapshot and the response need figures beyond the run summary) plus the
 * snapshotted Employee identity. `FOR UPDATE` establishes the slip locks
 * before payment can move one, and makes the paid check the rows later deleted.
 */
async function loadSlipsForReopen(db, month): Promise<Row[]> {
	const [slips] = await db.execute(
		`SELECT ps.*,
            e.employee_id AS employee_code,
            CONCAT(e.first_name, ' ', e.last_name) AS name
       FROM payroll_slips ps
       LEFT JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?
      ORDER BY ps.id
      FOR UPDATE`,
		[month]
	);
	return slips;
}

/**
 * Every Timesheet version whose RESTRICT foreign key points at a slip being
 * removed. The slip's own `timesheet_submission_id` is normally the same row,
 * but the FK is authoritative: a slip deleted without the row's link cleared
 * fails, so the inverse link is read too.
 */
async function loadLinkedSubmissions(db, slipIds) {
	if (slipIds.length === 0) return [];
	const placeholders = slipIds.map(() => '?').join(', ');
	const [rows] = await db.execute(
		`SELECT id, payroll_slip_id
       FROM employee_timesheet_submissions
      WHERE payroll_slip_id IN (${placeholders})
      ORDER BY id
      FOR UPDATE`,
		slipIds
	);
	return rows;
}

/**
 * The submission/slip pairs to withdraw before deletion, deduplicated by
 * submission id. A row actually linked by the FK wins over the slip's stored
 * reference; the stored reference is still withdrawn when no row links it
 * (already manually un-payrolled, for instance).
 */
function unpayrolledPlanFor(slips, linkedSubmissions) {
	const plan = new Map();
	for (const row of linkedSubmissions) {
		const submissionId = Number(row.id);
		const slipId = Number(row.payroll_slip_id);
		if (Number.isSafeInteger(submissionId) && Number.isSafeInteger(slipId)) {
			plan.set(submissionId, { slipId, submissionId });
		}
	}
	for (const slip of slips) {
		if (slip.timesheet_submission_id == null) continue;
		const submissionId = Number(slip.timesheet_submission_id);
		if (plan.has(submissionId)) continue;
		plan.set(submissionId, {
			slipId: Number(slip.id),
			submissionId,
		});
	}
	return [...plan.values()].sort(
		(left, right) =>
			left.slipId - right.slipId || left.submissionId - right.submissionId
	);
}

/** The latest saved roster version, kept as immutable history on reopen. */
async function loadRosterSnapshot(db, runId) {
	const [rows] = await db.execute(
		`SELECT version, frozen_at
       FROM payroll_run_rosters
      WHERE run_id = ? AND isDelete = 0
      ORDER BY version DESC
      LIMIT 1`,
		[runId]
	);
	const row = rows[0];
	if (!row) return null;
	return {
		version: Number(row.version),
		frozen_at: row.frozen_at ?? null,
	};
}

const ALLOCATION_COLUMNS = `id, allocation_uid, payroll_slip_id, month,
       employee_id, employee_code, employee_name, pay_stream, version, kind,
       recorded_employer_cost, currency, total_logged_hours, project_hours,
       no_project_hours, rounding_adjustment, frozen_at, frozen_by`;

const SHARE_COLUMNS = `id, allocation_id, project_id, project_code, project_name,
       client_name, hours, amount, rounding_adjustment, basis`;

/**
 * Every allocation version and share of the slips being removed.
 *
 * Locked `FOR UPDATE` in version order so the snapshot cannot miss a
 * concurrent allocation revision and the reversal journal names exactly the
 * rows then deleted. The snapshot keeps the database's own snake_case row
 * shape — it is a historical record, not an API response.
 */
async function loadAllocationSnapshots(db, slipIds) {
	const allocationsBySlip = new Map();
	if (slipIds.length === 0) {
		return {
			allocationsBySlip,
			allocations: [],
			sharesByAllocation: new Map(),
		};
	}

	const placeholders = slipIds.map(() => '?').join(', ');
	const [allocationRows] = await db.execute(
		`SELECT ${ALLOCATION_COLUMNS}
       FROM payroll_employee_allocations
      WHERE payroll_slip_id IN (${placeholders})
      ORDER BY payroll_slip_id, version
      FOR UPDATE`,
		slipIds
	);
	const allocations = allocationRows;
	if (allocations.length === 0) {
		return { allocationsBySlip, allocations, sharesByAllocation: new Map() };
	}

	const allocationIds = allocations.map((row) => Number(row.id));
	const sharePlaceholders = allocationIds.map(() => '?').join(', ');
	const [shareRows] = await db.execute(
		`SELECT ${SHARE_COLUMNS}
       FROM payroll_employee_allocation_shares
      WHERE allocation_id IN (${sharePlaceholders})
      ORDER BY allocation_id, id
      FOR UPDATE`,
		allocationIds
	);
	const sharesByAllocation = new Map();
	for (const share of shareRows) {
		const allocationId = Number(share.allocation_id);
		const shares = sharesByAllocation.get(allocationId) ?? [];
		shares.push(share);
		sharesByAllocation.set(allocationId, shares);
	}

	for (const allocation of allocations) {
		const slipId = Number(allocation.payroll_slip_id);
		const rows = allocationsBySlip.get(slipId) ?? [];
		rows.push(allocation);
		allocationsBySlip.set(slipId, rows);
	}

	return { allocationsBySlip, allocations, sharesByAllocation };
}

/**
 * The full allocation/share document for one slip's `reopened` event.
 *
 * The event's `allocation_uid` is prefixed so it never collides with the
 * frozen version it reverses (the journal's unique key is uid+version); the
 * snapshot keeps both the reversed identity and every version's shares.
 */
function reopenedEventSnapshot({
	slip,
	allocations,
	sharesByAllocation,
	reason,
	month,
}) {
	return {
		payroll_slip_id: Number(slip.id),
		month,
		employee_id: Number(slip.employee_id),
		employee_code: slip.employee_code ?? null,
		employee_name: slip.name ?? null,
		reason,
		allocations: allocations.map((allocation) => ({
			...auditSnapshot(allocation),
			shares: (sharesByAllocation.get(Number(allocation.id)) ?? []).map(
				(shares) => ({ ...shares })
			),
		})),
	};
}

/** The transition refusal a client can act on, without exposing a raw error. */
function timesheetRefusalBody(reason, monthLabel, slip, submissionId) {
	const message =
		{
			not_found: 'The linked Timesheet submission no longer exists.',
			slip_mismatch:
				'The linked Timesheet submission is recorded by a different Payroll Slip.',
			not_payrolled:
				'The linked Timesheet submission is not payrolled, so it cannot be withdrawn.',
		}[reason] ??
		'The linked Timesheet submission changed while it was being withdrawn.';
	return {
		success: false,
		error: `Cannot reopen ${monthLabel}: ${message}`,
		code: 'timesheet_reopen_conflict',
		reason,
		slip_id: Number(slip.id),
		timesheet_submission_id: submissionId,
	};
}

/**
 * Delete the reopened month's Payroll Slips on the caller's transaction.
 *
 * This is the stable #496 seam: Additional Salary application rows
 * (`payroll_slip_adjustments`, `additional_salary_id` unique), the
 * `payroll_additional_salaries` status/`applied_slip_id`, and any
 * `payroll_corrections` status/linkage whose RESTRICT foreign key would block
 * the DELETE must be released here — on this same connection, after the
 * allocation reversal and before the DELETE. #497 deliberately owns no
 * correction or adjustment tables.
 *
 * Context: `db` (caller transaction), `slips` (full locked rows), `run`,
 * `period`, `actorId`, and `reason`.
 */
export async function deleteReopenedSlips(context) {
	const { db, slips, period } = context;
	if (slips.length === 0) return 0;
	const placeholders = slips.map(() => '?').join(', ');
	// Additional Salary lines and their corrections are released here, before
	// the destination slips disappear, so a redone month can apply them again.
	// The audit snapshot already carries the lines as they were recorded.
	await releaseReopenedAdditionalSalaries(
		db,
		slips.map((slip) => Number(slip.id))
	);
	const [deleted] = await db.execute(
		`DELETE FROM payroll_slips
      WHERE month = ? AND id IN (${placeholders})`,
		[period.month, ...slips.map((slip) => Number(slip.id))]
	);
	if (deleted.affectedRows !== slips.length) {
		throw new PayrollReopenConflict(409, {
			success: false,
			error: `The Payroll Run changed while its slips were being removed. Refresh the run and try again.`,
		});
	}
	return deleted.affectedRows;
}

/**
 * Cancel and redo an unpaid Payroll Run.
 *
 * `db` is the caller's open transaction connection; the function takes the
 * month's run row lock itself. Expected refusals are returned as
 * `{ status, body }` before any write. A conflict discovered after writing
 * throws `PayrollReopenConflict`, which the caller must let escape so the
 * transaction rolls back.
 */
export async function reopenPayrollRun({ db, month, actorId, reason }) {
	const period = payrollPeriod(month);
	if (!period) {
		return {
			status: 400,
			body: { success: false, error: 'Month is required (format: YYYY-MM-01)' },
		};
	}

	const reasonText = String(reason ?? '').trim();
	if (reasonText === '') {
		return {
			status: 400,
			body: {
				success: false,
				error: 'A reason is required to reopen a Payroll Run.',
			},
		};
	}

	const monthLabel = formatMonth(period.month);
	const run = await findPayrollRun(db, period, { forUpdate: true });
	if (!run) {
		return {
			status: 404,
			body: {
				success: false,
				error: `No Payroll Run exists for ${monthLabel}.`,
			},
		};
	}

	if (!REOPENABLE_STATUSES.includes(run.status)) {
		return {
			status: 409,
			body: {
				success: false,
				error: `The Payroll Run for ${monthLabel} is ${run.status} — only a submitted or finalized run can be reopened.`,
			},
		};
	}

	const slips = await loadSlipsForReopen(db, period.month);
	const paidSlips = slips.filter(
		(slip) => slip.payment_status === 'paid'
	).length;
	if (paidSlips > 0) {
		return {
			status: 409,
			body: paidSlipsRefusal(paidSlips, monthLabel),
		};
	}

	// A closed month blocks the allocation reversal. Refuse before the run
	// update and the audit write, so nothing is left to unwind.
	const closed = await closeRefusalForMonth(db, period.month);
	if (closed) {
		return {
			status: closed.status,
			body: {
				success: false,
				error: closed.message,
				code: closed.code,
				detail: closed.detail,
			},
		};
	}

	const rosterSnapshot = await loadRosterSnapshot(db, run.id);
	const slipIds = slips.map((slip) => Number(slip.id));
	const linkedSubmissions = await loadLinkedSubmissions(db, slipIds);
	const { allocationsBySlip, allocations, sharesByAllocation } =
		await loadAllocationSnapshots(db, slipIds);

	// Two guards make this atomic, and both are needed:
	//   - `AND status IN (...)` so a concurrent reopen (or re-finalize) that
	//     got there first matches no row here;
	//   - `AND NOT EXISTS (paid slip)` so a payment that landed between the
	//     check above and this statement cannot be reopened over. Reading the
	//     slips inside the UPDATE also takes the locks a concurrent bulk
	//     mark-paid needs, so the two cannot interleave.
	const [updated] = await db.execute(
		`UPDATE payroll_runs
        SET status = 'draft',
            processed_by = NULL,
            processed_at = NULL,
            finalized_by = NULL,
            finalized_at = NULL,
            total_employees = 0,
            total_gross = 0,
            total_deductions = 0,
            total_net_pay = 0,
            total_employer_contribution = 0
      WHERE id = ?
        AND status IN (${REOPENABLE_STATUSES.map(() => '?').join(', ')})
        AND NOT EXISTS (
          SELECT 1 FROM payroll_slips
           WHERE month = ? AND payment_status = 'paid'
        )`,
		[run.id, ...REOPENABLE_STATUSES, period.month]
	);

	if (updated.affectedRows === 0) {
		// The guarded UPDATE matched nothing. Re-read to say which guard bit,
		// because the two need different fixes.
		const current = await findPayrollRun(db, period, { forUpdate: true });
		if (current && REOPENABLE_STATUSES.includes(current.status)) {
			const paid = await loadSlipsForReopen(db, period.month);
			const paidCount = paid.filter(
				(slip) => slip.payment_status === 'paid'
			).length;
			return {
				status: 409,
				body: paidSlipsRefusal(paidCount, monthLabel),
			};
		}

		return {
			status: 409,
			body: {
				success: false,
				error: `The Payroll Run for ${monthLabel} was reopened by another request.`,
			},
		};
	}

	const summary = summarizeSlipRows(slips, period.month);
	const unpayrolledPlan = unpayrolledPlanFor(slips, linkedSubmissions);
	const slipById = new Map(slips.map((slip) => [Number(slip.id), slip]));
	const additionalSalariesBySlip = await loadAdditionalSalaryLinesForSlips(
		db,
		slips
	);
	const slipSnapshots = slips.map((slip) => {
		const latest = (allocationsBySlip.get(Number(slip.id)) ?? []).at(-1);
		return {
			...auditSnapshot(slip),
			allocation_uid: latest?.allocation_uid ?? null,
			allocation_version: latest?.version ?? null,
			additional_salaries: additionalSalariesBySlip.get(Number(slip.id)) ?? [],
		};
	});

	// Required: the audit row is the only durable record of the removed
	// figures and provenance once the slips and allocations are deleted. A
	// failed write rolls the whole reopen back.
	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_RUN,
		entityId: run.id,
		action: PAYROLL_AUDIT_ACTION.REOPEN,
		payrollRunId: run.id,
		month: period.monthNumber,
		year: period.year,
		performedBy: actorId,
		oldValues: {
			...auditSnapshot(run),
			reason: reasonText,
			summary,
			roster: rosterSnapshot,
			slips: slipSnapshots,
		},
		newValues: {
			status: 'draft',
			...CLEARED_ON_REOPEN,
			reason: reasonText,
			withdrawn_slips: slips.length,
			unpayrolled_submissions: unpayrolledPlan.length,
			allocation_reversals: allocations.length,
		},
		required: true,
	});

	const unpayrolled: Array<{
		slip_id: number;
		submission_id: number;
		previous_status: string | null;
	}> = [];
	for (const { slipId, submissionId } of unpayrolledPlan) {
		const slip: Row = slipById.get(slipId) ?? {};
		const transition = await unpayrollForSlip({
			submissionId,
			payrollSlipId: slipId,
			db,
		});
		if (!transition.ok) {
			throw new PayrollReopenConflict(
				409,
				timesheetRefusalBody(transition.reason, monthLabel, slip, submissionId)
			);
		}

		// The Timesheet transition is itself an attributed payroll write: the
		// compensation for deleting the slip must remain auditable even after
		// the slip row is gone.
		if (transition.previous?.status === 'payrolled') {
			await recordPayrollAudit(db, {
				entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
				entityId: slipId,
				action: PAYROLL_AUDIT_ACTION.REOPEN,
				employeeId: slip.employee_id == null ? null : Number(slip.employee_id),
				payrollRunId: run.id,
				month: period.monthNumber,
				year: period.year,
				performedBy: actorId,
				oldValues: {
					timesheet_submission_id: submissionId,
					timesheet_status: 'payrolled',
					timesheet_payroll_slip_id: transition.previous.payroll_slip_id,
					timesheet_payrolled_at: transition.previous.payrolled_at,
					submitted_at: slip.submitted_at ?? null,
					submitted_by: slip.submitted_by ?? null,
				},
				newValues: {
					timesheet_status: 'submitted',
					timesheet_payroll_slip_id: null,
					timesheet_payrolled_at: null,
					reason: reasonText,
				},
				required: true,
			});
		}

		unpayrolled.push({
			slip_id: slipId,
			submission_id: submissionId,
			previous_status: transition.previous?.status ?? null,
		});
	}

	// One reversal journal row per slip, carrying the full allocation/share
	// snapshot, then the allocations and shares are physically removed. The
	// prefix keeps the journal's (uid, version) key clear of the frozen row.
	for (const slip of slips) {
		const slipAllocations = allocationsBySlip.get(Number(slip.id)) ?? [];
		if (slipAllocations.length === 0) continue;
		const latest = slipAllocations[slipAllocations.length - 1];
		await db.execute(
			`INSERT INTO payroll_allocation_events
         (allocation_uid, source_table, source_id, version, command,
          actor_user_id, reason, snapshot)
       VALUES (?, 'payroll_slips', ?, ?, 'reopened', ?, ?, ?)`,
			[
				`reopened-${latest.allocation_uid}`,
				Number(slip.id),
				Number(latest.version),
				actorId,
				reasonText,
				JSON.stringify(
					reopenedEventSnapshot({
						slip,
						allocations: slipAllocations,
						sharesByAllocation,
						reason: reasonText,
						month: period.month,
					})
				),
			]
		);
	}

	if (allocations.length > 0) {
		const allocationIds = allocations.map((row) => Number(row.id));
		const placeholders = allocationIds.map(() => '?').join(', ');
		await db.execute(
			`DELETE FROM payroll_employee_allocation_shares
        WHERE allocation_id IN (${placeholders})`,
			allocationIds
		);
		await db.execute(
			`DELETE FROM payroll_employee_allocations
        WHERE id IN (${placeholders})`,
			allocationIds
		);
	}

	// Deleting the month's slips withdraws employee publication: the self-service
	// rule publishes `submitted_at IS NOT NULL`, and the rows are gone. Salary
	// Use Protection and saved roster versions are deliberately untouched.
	await deleteReopenedSlips({
		db,
		slips,
		run,
		period,
		actorId,
		reason: reasonText,
	});

	return {
		status: 200,
		body: {
			success: true,
			message: `Payroll Run for ${monthLabel} reopened — the month is a draft again, its slips were removed, and its Timesheet versions are available for the corrected run.`,
			data: {
				...run,
				status: 'draft',
				...CLEARED_ON_REOPEN,
				reason: reasonText,
				withdrawn_slips: slips.length,
				unpayrolled_submissions: unpayrolled.length,
				unpayrolled,
				allocation_reversals: allocations.length,
			},
		},
	};
}
