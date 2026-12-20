import { NextResponse } from 'next/server';
import { z } from 'zod';

import {
	adjustDraftFrappeSlip,
	FrappeDraftAdjustmentError,
	readFrappeDraftAdjustmentContext,
} from '@/server/payroll/frappe-draft-adjustment';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { withDb, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';

const adjustComponentBodySchema = z.strictObject({
	action: z.literal('adjust_component'),
	slip_id: z.number().int().positive(),
	component_type: z.enum(['earning', 'deduction']),
	component_name: z.string().trim().min(1).max(200),
	component_abbreviation: z.string().trim().max(64),
	amount: z.number().finite(),
	reason: z.string().trim().min(1).max(1000),
	fingerprint: z.string().trim().min(1).max(128),
});

const recalculateBodySchema = z.strictObject({
	action: z.literal('recalculate'),
	slip_id: z.number().int().positive(),
	reason: z.string().trim().min(1).max(1000),
	fingerprint: z.string().trim().min(1).max(128),
});

const bodySchema = z.discriminatedUnion('action', [
	adjustComponentBodySchema,
	recalculateBodySchema,
]);

function failure(
	status: number,
	error: string,
	code: string,
	details?: Record<string, unknown>
) {
	return NextResponse.json(
		details === undefined
			? { success: false, error, code }
			: { success: false, error, code, details },
		{ status }
	);
}

function adjustmentFailure(error: FrappeDraftAdjustmentError) {
	return failure(error.status, error.message, error.code, error.details);
}

function validationFailure(error: z.ZodError) {
	return failure(400, 'Request body is invalid', 'invalid_input', {
		issues: error.issues.map(
			(issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`
		),
	});
}

function isLockContention(error: unknown): boolean {
	if (typeof error !== 'object' || error === null || !('code' in error)) {
		return false;
	}
	const code = error.code;
	return code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT';
}

/**
 * POST /api/payroll/slips/adjust
 *
 * Draft Frappe slip review commands (ADR-0039), payroll:update only:
 * - `adjust_component` changes one existing earning/deduction line by its
 *   exact identity to a new signed amount (negative only where meaningful:
 *   deductions), with a required reason and the fingerprint of the draft as
 *   read. A stale fingerprint conflicts instead of overwriting.
 * - `recalculate` reprices the whole draft from current reviewed inputs.
 *
 * Both run under the Payroll Run lock, then the Employee lock, then the
 * slip row, and commit with their mandatory audit row or not at all.
 */
export async function POST(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return failure(401, 'Unauthorized', 'unauthorized');
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return failure(400, 'Request body must be valid JSON', 'invalid_input');
	}
	if (body === null || typeof body !== 'object' || Array.isArray(body)) {
		return failure(400, 'Request body must be an object', 'invalid_input');
	}
	const parsed = bodySchema.safeParse(body);
	if (!parsed.success) return validationFailure(parsed.error);

	try {
		const result = await withTransaction(
			(db) =>
				adjustDraftFrappeSlip(db, {
					slipId: parsed.data.slip_id,
					action: parsed.data.action,
					reason: parsed.data.reason,
					fingerprint: parsed.data.fingerprint,
					actorId,
					...(parsed.data.action === 'adjust_component'
						? {
								componentType: parsed.data.component_type,
								componentName: parsed.data.component_name,
								componentAbbreviation: parsed.data.component_abbreviation,
								amount: parsed.data.amount,
							}
						: {}),
				}),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return NextResponse.json({ success: true, data: result });
	} catch (error) {
		if (error instanceof FrappeDraftAdjustmentError) {
			return adjustmentFailure(error);
		}
		if (isLockContention(error)) {
			return failure(
				409,
				'The Payroll Run is busy with another payroll change. Try again.',
				'payroll_run_busy'
			);
		}
		console.error('Error adjusting draft Frappe Payroll Slip:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}

/**
 * GET /api/payroll/slips/adjust?slip_id=
 *
 * The draft-adjustment context for one slip (payroll:read): the fingerprint
 * a write must present, blockers (legacy/submitted/paid), and each stored
 * earning/deduction line with its editability verdict.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const url = new URL(request.url);
	const slipRaw = url.searchParams.get('slip_id');
	const slipId =
		slipRaw !== null && /^\d+$/.test(slipRaw) ? Number(slipRaw) : null;
	if (slipId === null || slipId <= 0) {
		return failure(
			400,
			'slip_id (positive integer) is required',
			'invalid_input'
		);
	}

	try {
		const context = await withDb((db) =>
			readFrappeDraftAdjustmentContext(db, slipId)
		);
		return NextResponse.json({ success: true, data: context });
	} catch (error) {
		if (error instanceof FrappeDraftAdjustmentError) {
			return adjustmentFailure(error);
		}
		console.error('Error reading draft Frappe Payroll Slip context:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
