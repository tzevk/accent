/**
 * GET|POST /api/payroll/runs/deputation-payout
 *
 * The separate deputation payout for one work month (#522, ADR 0041). The
 * regular mark-paid batch never pays a stamped slip; this action pays only
 * slips whose recorded deputation stamp proves eligibility — parseable
 * stamp naming the slip's own month, plus (for positive hours) the full
 * client receipt Finance recorded for that exact project and month.
 * Confirmed zero-hour slips need no receipt. Recording or reading a
 * receipt never marks a slip paid by itself.
 *
 * - GET (`payroll:read`) ?month=YYYY-MM-01 returns
 *   `{ eligible, awaiting_receipt, unpayable, paid_count }`, every bucket
 *   `[{ id, name, employee_code, net_pay }]` at the slips' recorded net.
 *   `awaiting_receipt` rows also name `{ project_id, project_name }` so
 *   Finance can see which full client receipt is missing; `unpayable` is a
 *   stamped slip whose provenance cannot prove eligibility at all.
 * - POST (`payroll:update`) body
 *   `{ month, payment_date, payment_reference?, acknowledged: true,
 *      slip_ids }` records payment for exactly the acknowledged eligible
 *   slips, named by the caller from a fresh GET. The server re-derives
 *   eligibility under the Payroll Run lock in one transaction: a list that
 *   no longer matches is refused 409 `deputation_payout_stale` (stale
 *   consent), while a repeated all-paid request succeeds without changing
 *   any recorded payment date, reference or audit history. Each newly
 *   paid slip gets its own required audit entry in the same transaction.
 *
 * All shape validation completes before the transaction begins; the actor
 * is always the session user, never a body field.
 */

import { NextResponse } from 'next/server';

import { formatMonth } from '@/lib/format';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { parseClientDeploymentMonth } from '@/server/client-deployments';
import {
	DeputationSettlementError,
	readDeputationPayoutState,
	recordDeputationPayout,
	type DeputationSettlementExecutor,
} from '@/server/deputation-settlement';

const ALLOWED_FIELDS = [
	'month',
	'payment_date',
	'payment_reference',
	'acknowledged',
	'slip_ids',
] as const;

function failure(status: number, error: string, code?: string): Response {
	return NextResponse.json(
		code ? { success: false, error, code } : { success: false, error },
		{ status }
	);
}

function badRequest(error: string, code = 'invalid_input'): Response {
	return failure(400, error, code);
}

/** `YYYY-MM-DD` that is a real calendar date, or null when it is not. */
function realCalendarDate(value: unknown): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const dateText = match[0];
	const parsed = new Date(`${dateText}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== dateText
		? null
		: dateText;
}

function positiveInteger(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isInteger(value) && value > 0 ? value : null;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const num = Number(value);
		return Number.isInteger(num) && num > 0 ? num : null;
	}
	return null;
}

export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const monthParam = new URL(request.url).searchParams.get('month');
	const parsed = parseClientDeploymentMonth(monthParam ?? '');
	if (!parsed) {
		return badRequest('month must be a YYYY-MM month', 'invalid_month');
	}

	let db: { release?: () => void } | null = null;
	try {
		db = await dbConnect();
		const state = await readDeputationPayoutState(
			db as unknown as DeputationSettlementExecutor,
			{ month: parsed.key }
		);
		return NextResponse.json({ success: true, data: state });
	} catch (error) {
		if (error instanceof DeputationSettlementError) {
			return failure(error.status, error.message, error.code);
		}
		console.error('Deputation payout load error:', error);
		return failure(500, 'Failed to load deputation payout');
	} finally {
		try {
			db?.release?.();
		} catch (error) {
			console.warn(
				'Error releasing DB connection in deputation payout route:',
				error
			);
		}
	}
}

interface PreparedPayout {
	month: string;
	paymentDate: string;
	paymentReference: string | null;
	slipIds: number[];
}

export async function POST(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	try {
		let body: Record<string, unknown>;
		try {
			const parsedBody: unknown = await request.json();
			if (
				!parsedBody ||
				typeof parsedBody !== 'object' ||
				Array.isArray(parsedBody)
			) {
				return badRequest('A deputation payout is required');
			}
			body = parsedBody as Record<string, unknown>;
		} catch {
			return badRequest('A deputation payout is required');
		}

		const unknownField = Object.keys(body).find(
			(field) => !(ALLOWED_FIELDS as readonly string[]).includes(field)
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a deputation payout`,
				'unknown_field'
			);
		}

		const actorId = positiveInteger(authResult.user?.id);
		if (!actorId) return failure(401, 'Unauthorized', 'unauthorized');

		const parsed = parseClientDeploymentMonth(body.month ?? '');
		if (!parsed) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}

		if (body.acknowledged !== true) {
			return badRequest(
				'Explicit acknowledgement of the outstanding deputation payout batch is required.',
				'acknowledgement_required'
			);
		}

		const paymentDate = realCalendarDate(body.payment_date);
		if (!paymentDate) {
			return badRequest(
				'A payment date is required (format: YYYY-MM-DD)',
				'invalid_payment_date'
			);
		}

		if (
			body.payment_reference != null &&
			typeof body.payment_reference !== 'string'
		) {
			return badRequest('payment_reference must be a string');
		}
		const referenceText = String(body.payment_reference ?? '').trim();

		if (!Array.isArray(body.slip_ids) || body.slip_ids.length === 0) {
			return badRequest(
				'slip_ids must be a non-empty list of Payroll Slip ids'
			);
		}
		const slipIds: number[] = [];
		for (const raw of body.slip_ids) {
			const id = positiveInteger(raw);
			if (!id) {
				return badRequest(
					'slip_ids must be a non-empty list of Payroll Slip ids'
				);
			}
			slipIds.push(id);
		}

		const prepared: PreparedPayout = {
			month: parsed.key,
			paymentDate,
			paymentReference: referenceText === '' ? null : referenceText,
			slipIds,
		};

		const result = await withTransaction(async (db) => {
			// The transaction connection is the settlement executor: it satisfies
			// the query/execute surface the module runs its SQL through.
			const executor = db as DeputationSettlementExecutor;
			return recordDeputationPayout(executor, {
				month: prepared.month,
				paymentDate: prepared.paymentDate,
				paymentReference: prepared.paymentReference,
				acknowledged: true,
				slipIds: prepared.slipIds,
				actorId,
			});
		});

		const message =
			result.updated > 0
				? `${result.updated} deputation Payroll Slip${
						result.updated === 1 ? '' : 's'
					} for ${formatMonth(parsed.date)} marked paid on ${prepared.paymentDate}.`
				: `Every eligible deputation Payroll Slip for ${formatMonth(
						parsed.date
					)} was already paid — nothing changed.`;

		return NextResponse.json({
			success: true,
			message,
			data: result,
		});
	} catch (error) {
		if (error instanceof DeputationSettlementError) {
			return failure(error.status, error.message, error.code);
		}
		console.error('Deputation payout error:', error);
		return failure(500, 'Failed to record deputation payout');
	}
}
