import { NextResponse } from 'next/server';
import { dbConnect, withTransaction } from '@/utils/database';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import {
	editDraftSlip,
	readDraftSlipDetail,
	recalculateDraftSlip,
} from '@/lib/payroll-draft-review';

/**
 * Draft Payroll Slip review API (#493, ADR-0039).
 *
 * GET  ?id=  — one draft with its Pay Basis, Payable Hours, recorded Timesheet
 *              work, priced lines, provenance, and stale state. `payroll:read`.
 * POST      — one deliberate correction with a required reason, `payroll:update`:
 *              `{ action: 'edit', component, amount, reason }` edits one stored
 *              earning or deduction line;
 *              `{ action: 'recalculate', reason }` re-derives the draft from the
 *              current agreement and submitted Timesheet.
 *
 * The performer is always the authenticated session user, never the body. Both
 * actions write their audit entry inside the same transaction and never touch
 * the Timesheet, attendance, or Salary Profile.
 */
export async function GET(request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db;
	try {
		const id = new URL(request.url).searchParams.get('id');
		if (!id || !/^\d+$/.test(id)) {
			return NextResponse.json(
				{ success: false, error: 'A Payroll Slip id is required.' },
				{ status: 400 }
			);
		}

		db = await dbConnect();
		const detail = await readDraftSlipDetail(db, Number(id));
		if (!detail) {
			return NextResponse.json(
				{ success: false, error: 'Payroll Slip not found' },
				{ status: 404 }
			);
		}
		return NextResponse.json({ success: true, data: detail });
	} catch (error) {
		console.error('GET /api/payroll/slips/draft error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load the draft Payroll Slip',
				details: error instanceof Error ? error.message : String(error),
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

const refusalResponse = (failure) =>
	NextResponse.json(
		{
			success: false,
			code: failure.code,
			error: failure.error,
			...(failure.stale_reasons
				? { stale_reasons: failure.stale_reasons }
				: {}),
		},
		{ status: failure.status }
	);

export async function POST(request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let body;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json(
			{ success: false, error: 'A JSON body is required.' },
			{ status: 400 }
		);
	}

	const id = body?.id;
	if (!Number.isInteger(Number(id)) || Number(id) <= 0) {
		return NextResponse.json(
			{ success: false, error: 'A Payroll Slip id is required.' },
			{ status: 400 }
		);
	}
	const action = String(body?.action ?? '');
	if (action !== 'edit' && action !== 'recalculate') {
		return NextResponse.json(
			{
				success: false,
				error: "Action must be 'edit' or 'recalculate'.",
			},
			{ status: 400 }
		);
	}
	const reason = String(body?.reason ?? '').trim();
	if (reason === '') {
		return NextResponse.json(
			{ success: false, error: 'A reason is required for this review action.' },
			{ status: 400 }
		);
	}
	if (reason.length > 1000) {
		return NextResponse.json(
			{ success: false, error: 'The reason must be 1000 characters or less.' },
			{ status: 400 }
		);
	}
	if (action === 'edit' && body?.component === undefined) {
		return NextResponse.json(
			{ success: false, error: 'A component is required to edit a line.' },
			{ status: 400 }
		);
	}

	try {
		const outcome = await withTransaction(
			(db) =>
				action === 'edit'
					? editDraftSlip(db, {
							slipId: Number(id),
							component: String(body.component),
							amount: body.amount,
							reason,
							performedBy: authResult.user?.id,
						})
					: recalculateDraftSlip(db, {
							slipId: Number(id),
							reason,
							performedBy: authResult.user?.id,
						}),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		if (!outcome.ok) return refusalResponse(outcome);

		return NextResponse.json({
			success: true,
			data: {
				slip: outcome.slip,
				before: outcome.before,
				after: outcome.after,
			},
			message:
				action === 'edit'
					? 'Payroll Slip line updated'
					: 'Payroll Slip recalculated from current sources',
		});
	} catch (error) {
		console.error('POST /api/payroll/slips/draft error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to update the draft Payroll Slip',
				details: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 }
		);
	}
}
