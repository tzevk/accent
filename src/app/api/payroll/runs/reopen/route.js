import { NextResponse } from 'next/server';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	reopenPayrollRun,
	PayrollReopenConflict,
} from '@/app/api/payroll/_lib/payroll-reopen';
import { payrollPeriod } from '@/app/api/payroll/_lib/payroll-run';

/**
 * POST - Reopen an unpaid Payroll Run by cancel-and-redo (#497, ADR-0039).
 *
 * Body: { month: 'YYYY-MM-01', reason: '...' }
 *
 * A submitted (`processing`) or finalized month is locked, so a genuine
 * pre-payment error in it is uncorrectable: Generate, Submit, and payment all
 * refuse. Reopening cancels the run's slips, restores its payrolled Timesheet
 * versions, reverses the frozen Project allocations, and returns the month to
 * draft so the corrected run can be generated. The reason is required and the
 * whole action is super-admin only.
 *
 * Refused while any Payroll Slip in the month is `paid`: money that left the
 * bank cannot be un-paid by recalculating a slip, so a paid month is permanent
 * — corrections to it flow into a later month's run as arrears. A financially
 * closed month is refused too, because its allocation reversal would rewrite
 * closed figures; finance must revise the close first.
 *
 * The audit entry is required and contains the prior run summary, the saved
 * roster version, and every removed slip's figures/provenance, because it is
 * the durable record once the rows are deleted. Salary Use Protection and
 * saved roster snapshots are never deleted.
 */
export async function POST(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	// Checked before the month is even parsed: the caller's identity is what
	// decides this, and nothing about the request can change it.
	if (!authResult.user?.is_super_admin) {
		return NextResponse.json(
			{
				success: false,
				error: 'Only a super-admin can reopen a finalized Payroll Run.',
			},
			{ status: 403 }
		);
	}

	try {
		const { month, reason } = await request.json().catch(() => ({}));

		if (!payrollPeriod(month)) {
			return NextResponse.json(
				{ success: false, error: 'Month is required (format: YYYY-MM-01)' },
				{ status: 400 }
			);
		}
		const reasonText = String(reason ?? '').trim();
		if (reasonText === '') {
			return NextResponse.json(
				{
					success: false,
					error: 'A reason is required to reopen a Payroll Run.',
				},
				{ status: 400 }
			);
		}

		const outcome = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month,
				reason: reasonText,
				actorId: authResult.user?.id ?? null,
			})
		);

		return NextResponse.json(outcome.body, { status: outcome.status });
	} catch (error) {
		// A conflict discovered after the transaction began was thrown only to
		// roll the writes back; report its prepared refusal, not a 500.
		if (error instanceof PayrollReopenConflict) {
			return NextResponse.json(error.body, { status: error.status });
		}
		console.error('POST /api/payroll/runs/reopen error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to reopen the Payroll Run',
				details: error.message,
			},
			{ status: 500 }
		);
	}
}
