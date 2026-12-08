import { NextResponse } from 'next/server';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { submitPayrollRun } from '@/app/api/payroll/_lib/payroll-submit';

/**
 * POST - Submit the month's Payroll Run (#494).
 *
 * Body: { month: 'YYYY-MM-01' }
 *
 * One monthly action attempts every eligible draft Payroll Slip in its own
 * savepoint. Each successful slip becomes the recorded, published slip and
 * freezes only its own Project allocation, records Salary Use Protection, marks
 * its Timesheet version payrolled, and writes a required `submit` audit row in
 * the same savepoint. A failed slip stays a draft with a named reason while the
 * others submit.
 *
 * The run becomes `finalized` only when every expected roster member has a
 * submitted slip and no draft slip is left in the month; an expected member
 * whose employment dates or pay agreement still need review is named as an
 * unsubmitted blocker instead of being omitted. A partial attempt is
 * `processing`. Draft Review stays open on a processing month, and Generate may
 * add only the drafts that are still missing, so a resolved agreement can be
 * priced without touching a submitted slip. The caller must hold
 * `payroll:update`; the transaction takes the run row lock, then the sorted
 * Employee locks, so Generate, payment, and reopen serialise on the same month.
 */
export async function POST(request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	try {
		const { month } = await request.json().catch(() => ({}));
		const actorId = authResult.user?.id ?? null;

		const outcome = await withTransaction(
			(db) => submitPayrollRun({ db, month, actorId }),
			{ isolation: SALARY_WRITE_ISOLATION }
		);

		return NextResponse.json(outcome.body, { status: outcome.status });
	} catch (error) {
		console.error('POST /api/payroll/runs/submit error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to submit the Payroll Run',
				details: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 }
		);
	}
}
