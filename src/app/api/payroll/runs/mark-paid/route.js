import { NextResponse } from 'next/server';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { formatMonth } from '@/lib/format';
import {
	payrollPeriod,
	findPayrollRun,
	findMonthSlips,
} from '@/app/api/payroll/_lib/payroll-run';
import { hasDeputationStamp } from '@/lib/payroll-deputation';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';

/**
 * POST - Mark every Payroll Slip of a month paid in one action (issue #245).
 *
 * Body: { month: 'YYYY-MM-01', payment_date: 'YYYY-MM-DD', payment_reference? }
 *
 * Only outstanding slips receive the batch date, optional reference and an
 * audit entry. A later batch never revises an earlier payment.
 *
 * This batch is the *regular* payment path (#520, ADR 0041): a slip whose
 * recorded calculation snapshot carries a deputation stamp is never paid
 * here, whatever its status — deputation payout is a separate action gated
 * on client receipt (#522). Classification reads only that immutable stamp
 * on the rows read under the run lock; a live deployment, stream or hours
 * total can never move a recorded slip between the two paths, and a legacy
 * slip with no stamp stays regular.
 *
 * Refused unless the month's Payroll Run is finalized: payment belongs to a
 * locked month, and a draft month's slips can still be regenerated.
 *
 * Deliberately writes nothing to `payroll_runs`: the run-level paid state is
 * derived from its slips (100% paid), never stored, so the run header cannot
 * disagree with per-slip truth.
 *
 * The batch runs in one transaction holding `SELECT ... FOR UPDATE` on the
 * run row (#514), so it serialises with Reopen and individual slip payments:
 * the month is locked before its slips are read, and the payment writes and
 * their audit entries commit — or roll back — together.
 */

/** `YYYY-MM-DD` that is a real calendar date, or null when it is not. */
function paymentDate(value) {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const [date] = match;
	// Round-trips only when that day exists in that month, which rejects
	// 2026-02-31 — the date reaches a DATE column, so it has to be real.
	const parsed = new Date(`${date}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== date
		? null
		: date;
}

/** The response message, which says what the batch actually did. */
function markedMessage(total, updated, month, paidOn, deputationUnpaid) {
	if (total === 0) {
		return `No Payroll Slips exist for ${month} — nothing to mark paid.`;
	}
	const deputationNote =
		deputationUnpaid > 0
			? ` ${deputationUnpaid} deputation Payroll Slip${
					deputationUnpaid === 1 ? '' : 's'
				} await${deputationUnpaid === 1 ? 's' : ''} separate deputation payout.`
			: '';
	if (updated === 0) {
		// No eligible regular slip: say so instead of claiming the month is
		// paid when deputation slips are the ones still outstanding.
		if (deputationUnpaid > 0) {
			return `No regular Payroll Slips for ${month} are outstanding — nothing changed.${deputationNote}`;
		}
		return `Every Payroll Slip for ${month} was already paid — nothing changed.`;
	}
	return `${updated} Payroll Slip${
		updated === 1 ? '' : 's'
	} for ${month} marked paid on ${paidOn}.${deputationNote}`;
}

export async function POST(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	try {
		const { month, payment_date, payment_reference } = await request
			.json()
			.catch(() => ({}));
		const period = payrollPeriod(month);

		if (!period) {
			return NextResponse.json(
				{ success: false, error: 'Month is required (format: YYYY-MM-01)' },
				{ status: 400 }
			);
		}

		const paidOn = paymentDate(payment_date);
		if (!paidOn) {
			return NextResponse.json(
				{
					success: false,
					error: 'A payment date is required (format: YYYY-MM-DD)',
				},
				{ status: 400 }
			);
		}

		const reference =
			payment_reference == null || String(payment_reference).trim() === ''
				? null
				: String(payment_reference).trim();

		const outcome = await withTransaction(async (db) => {
			// The run row lock serialises this batch with Reopen and with
			// individual slip payments (#514): the finalized check, the slip
			// read, the payment write and its audits are one atomic unit.
			const run = await findPayrollRun(db, period, { forUpdate: true });
			if (!run) {
				return {
					status: 404,
					body: {
						success: false,
						error: `No Payroll Run exists for ${formatMonth(period.month)}.`,
					},
				};
			}

			if (run.status !== 'finalized') {
				return {
					status: 409,
					body: {
						success: false,
						error: `Cannot mark ${formatMonth(
							period.month
						)} paid: its Payroll Run is not finalized.`,
						code: 'payroll_run_not_finalized',
					},
				};
			}

			// The whole month, both Employee Type streams — one run pays both
			// streams' regular slips. Deputation slips (recorded stamp, read
			// here under the run lock) are excluded from the batch, its audits
			// and its counts of what changed; they stay for the separate
			// deputation payout. Already-paid slips of either kind are never
			// revised by a later batch.
			const slips = await findMonthSlips(db, period.month);
			const isDeputation = (slip) =>
				hasDeputationStamp(slip.calculation_snapshot);
			const paidBefore = slips.filter(
				(slip) => slip.payment_status === 'paid'
			).length;
			const changed = slips.filter(
				(slip) => slip.payment_status !== 'paid' && !isDeputation(slip)
			);
			const deputationUnpaid = slips.filter(
				(slip) => slip.payment_status !== 'paid' && isDeputation(slip)
			).length;

			if (changed.length > 0) {
				// One statement for the eligible slips, and it carries the run's
				// state: slips may only be paid while their run is finalized, so a
				// reopen that lands between the check above and this write cannot
				// leave a draft month holding paid slips. The subquery read is also
				// what makes the two statements conflict, instead of racing. The
				// COALESCE mirrors the per-slip PUT contract: an omitted reference
				// leaves each slip's own reference alone instead of wiping it. The
				// id list is the regular set classified from the locked reads
				// above, so no deputation slip can enter the batch through a
				// mutable deployment, stream or hours change.
				const [result] = await db.execute(
					`UPDATE payroll_slips ps
            SET ps.payment_status = 'paid',
                ps.payment_date = ?,
                ps.payment_reference = COALESCE(?, ps.payment_reference)
          WHERE ps.month = ?
            AND ps.id IN (${changed.map(() => '?').join(', ')})
            AND (ps.payment_status IS NULL OR ps.payment_status <> 'paid')
            AND EXISTS (
              SELECT 1 FROM payroll_runs r
               WHERE r.month = MONTH(ps.month) AND r.year = YEAR(ps.month)
                 AND r.run_number = 1 AND r.status = 'finalized'
            )`,
					[paidOn, reference, period.month, ...changed.map((slip) => slip.id)]
				);

				if (result.affectedRows === 0) {
					// Nothing landed, so nothing is attributed either: the run stopped
					// being finalized between the check above and this write.
					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot mark ${formatMonth(
								period.month
							)} paid: its Payroll Run is not finalized.`,
							code: 'payroll_run_not_finalized',
						},
					};
				}

				for (const slip of changed) {
					await recordPayrollAudit(db, {
						entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
						entityId: slip.id,
						action: PAYROLL_AUDIT_ACTION.UPDATE,
						employeeId: slip.employee_id,
						month: period.monthNumber,
						year: period.year,
						performedBy: authResult.user?.id,
						oldValues: auditSnapshot({
							payment_status: slip.payment_status,
							payment_date: slip.payment_date,
							payment_reference: slip.payment_reference,
						}),
						newValues: auditSnapshot({
							payment_status: 'paid',
							payment_date: paidOn,
							payment_reference: reference ?? slip.payment_reference,
						}),
					});
				}
			}

			return {
				status: 200,
				body: {
					success: true,
					message: markedMessage(
						slips.length,
						changed.length,
						formatMonth(period.month),
						paidOn,
						deputationUnpaid
					),
					data: {
						updated: changed.length,
						already_paid: paidBefore,
						total_slips: slips.length,
						// Whole-run truth, as on the run read: every slip of the
						// month paid, deputation slips included. Paying every
						// regular slip therefore reports false while a
						// deputation slip still awaits its separate payout.
						is_paid:
							slips.length > 0 && paidBefore + changed.length === slips.length,
						deputation_skipped: deputationUnpaid,
					},
				},
			};
		});

		return NextResponse.json(outcome.body, { status: outcome.status });
	} catch (error) {
		console.error('POST /api/payroll/runs/mark-paid error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to mark the month paid',
				details: error.message,
			},
			{ status: 500 }
		);
	}
}
