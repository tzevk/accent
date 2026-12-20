import { NextResponse } from 'next/server';
import { z } from 'zod';

import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	FrappePayrollCorrectionError,
	listPendingFrappePayrollCorrections,
	recordFrappePayrollCorrection,
	type FrappeCorrectionComponentType,
} from '@/server/payroll/frappe-corrections';
import { withDb, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';

const createCorrectionBodySchema = z.strictObject({
	employee_id: z.number().int().positive(),
	source_slip_id: z.number().int().positive(),
	component_name: z.string().trim().min(1).max(100),
	component_type: z.enum(['earning', 'deduction']).optional(),
	amount: z.union([
		z.number().finite(),
		z.string().regex(/^-?\d+(\.\d+)?$/, 'amount must be a signed amount'),
	]),
	target_month: z.string().trim().min(1),
	reason: z.string().trim().min(1).max(500),
	idempotency_key: z.string().trim().min(1).max(128),
});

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

function correctionFailure(error: FrappePayrollCorrectionError) {
	return failure(
		error.status,
		error.message,
		error.code,
		error.issues.length > 0 ? { issues: error.issues } : undefined
	);
}

function validationFailure(error: z.ZodError) {
	return failure(400, 'Request body is invalid', 'invalid_input', {
		issues: error.issues.map(
			(issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`
		),
	});
}

/**
 * POST /api/payroll/corrections
 *
 * Record one immutable later-month correction (ADR-0039), payroll:update
 * only. The body names the exact paid Frappe-priced source slip and snapshot
 * component, the signed amount, the later target month, a reason and an
 * idempotency key. Replaying the same key with the same payload returns the
 * stored correction; the same key with a different payload conflicts. The
 * source slip is never edited, and a former employee's correction is recorded
 * `pending_former_employee` for external settlement — nothing here pays it.
 */
export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return failure(400, 'Request body must be valid JSON', 'invalid_input');
	}
	if (body === null || typeof body !== 'object' || Array.isArray(body)) {
		return failure(400, 'Request body must be an object', 'invalid_input');
	}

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

	const parsed = createCorrectionBodySchema.safeParse(body);
	if (!parsed.success) return validationFailure(parsed.error);

	try {
		const recorded = await withTransaction(
			(db) =>
				recordFrappePayrollCorrection(
					db,
					{
						employeeId: parsed.data.employee_id,
						sourceSlipId: parsed.data.source_slip_id,
						componentName: parsed.data.component_name,
						componentType: parsed.data.component_type as
							| FrappeCorrectionComponentType
							| undefined,
						amount: parsed.data.amount,
						targetMonth: parsed.data.target_month,
						reason: parsed.data.reason,
						idempotencyKey: parsed.data.idempotency_key,
					},
					actorId
				),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return NextResponse.json({
			success: true,
			data: { correction: recorded.correction, replayed: recorded.replayed },
		});
	} catch (error) {
		if (error instanceof FrappePayrollCorrectionError)
			return correctionFailure(error);
		console.error('Error recording Frappe payroll correction:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}

/**
 * GET /api/payroll/corrections?employee_id=&target_month=
 *
 * Payroll-authorized review read: the unconsumed (`pending`) correction lines
 * a target-month pricing run would apply for one employee, as adapter input
 * (`YYYY-MM` months). `pending_former_employee` and consumed lines are not
 * returned. `month` is accepted as an alias for `target_month`.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const url = new URL(request.url);
	const employeeRaw = url.searchParams.get('employee_id');
	const targetMonth =
		url.searchParams.get('target_month') ?? url.searchParams.get('month');
	const employeeId =
		employeeRaw !== null && /^\d+$/.test(employeeRaw)
			? Number(employeeRaw)
			: null;
	if (employeeId === null || employeeId <= 0 || !targetMonth) {
		return failure(
			400,
			'employee_id (positive integer) and target_month are required',
			'invalid_input'
		);
	}

	try {
		const corrections = await withDb((db) =>
			listPendingFrappePayrollCorrections(db, {
				employeeId,
				targetMonth,
			})
		);
		return NextResponse.json({ success: true, data: { corrections } });
	} catch (error) {
		if (error instanceof FrappePayrollCorrectionError)
			return correctionFailure(error);
		console.error('Error listing Frappe payroll corrections:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
