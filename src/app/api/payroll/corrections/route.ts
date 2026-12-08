import { NextResponse } from 'next/server';
import { dbConnect, withTransaction } from '@/utils/database';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import {
	listPayrollCorrections,
	recordPayrollCorrection,
	type ListCorrectionsStatus,
} from '@/server/payroll-corrections/store';

/**
 * Payroll Correction API (#495, ADR-0039).
 *
 * GET  ?status=pending|applied|cancelled|all — the finance corrections list
 *      (default `pending`). `payroll:read`.
 * POST — record one correction against a published Payroll Slip, with one
 *      earning/deduction component, a required reason and evidence, and an
 *      idempotency key. `payroll:update`. The command creates the linked
 *      Additional Salary line for the first later open payroll month in the
 *      same transaction; it never edits the source slip, its Timesheet, or its
 *      figures, and replaying the same key returns the original correction.
 *
 * The performer is always the authenticated session user, never a body field.
 */
const LIST_STATUSES = new Set<ListCorrectionsStatus>([
	'pending',
	'applied',
	'cancelled',
	'all',
]);

export async function GET(request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const { searchParams } = new URL(request.url);
	const status = String(
		searchParams.get('status') ?? 'pending'
	) as ListCorrectionsStatus;
	if (!LIST_STATUSES.has(status)) {
		return NextResponse.json(
			{
				success: false,
				error: "status must be 'pending', 'applied', 'cancelled', or 'all'.",
			},
			{ status: 400 }
		);
	}
	const destinationMonth = searchParams.get('destination_month');

	let db;
	try {
		db = await dbConnect();
		const data = await listPayrollCorrections(db, {
			status,
			destinationMonth,
		});
		const financeSettlement = data.filter(
			(entry) =>
				entry.additional_salary?.settlement_state === 'finance_settlement'
		).length;
		return NextResponse.json({
			success: true,
			data,
			meta: { count: data.length, finance_settlement: financeSettlement },
		});
	} catch (error) {
		console.error('GET /api/payroll/corrections error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load Payroll Corrections',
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
		{ success: false, code: failure.problem, error: failure.detail },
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

	const idempotencyKey =
		body?.idempotency_key ?? request.headers.get('idempotency-key');

	try {
		const outcome = await withTransaction(
			(db) =>
				recordPayrollCorrection({
					db,
					slipId: body?.slip_id ?? body?.id,
					component: body?.component,
					amount: body?.amount,
					reason: body?.reason,
					evidence: body?.evidence,
					idempotencyKey,
					performedBy: authResult.user?.id,
				}),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		if (!outcome.ok) return refusalResponse(outcome);

		return NextResponse.json(
			{
				success: true,
				data: {
					correction: outcome.correction,
					additional_salary: outcome.additional_salary,
				},
				duplicate: outcome.duplicate,
				message: outcome.duplicate
					? 'Payroll Correction was already recorded'
					: 'Payroll Correction recorded for the next open payroll month',
			},
			{ status: outcome.duplicate ? 200 : 201 }
		);
	} catch (error) {
		console.error('POST /api/payroll/corrections error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to record the Payroll Correction',
				details: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 }
		);
	}
}
