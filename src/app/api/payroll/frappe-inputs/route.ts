import { NextResponse } from 'next/server';
import { z } from 'zod';

import {
	approveFrappeTimesheet,
	FrappePayrollInputError,
	readFrappeInputReview,
	saveReviewedFrappeTerms,
} from '@/server/payroll/frappe-input-store';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { withDb, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';

const OPERATIONS = ['save_terms', 'approve_timesheet'] as const;

const saveTermsBodySchema = z.strictObject({
	operation: z.literal('save_terms'),
	employee_id: z.number().int().positive(),
	profile_id: z.number().int().positive(),
	terms: z.unknown(),
	india: z.unknown().optional(),
	incomeTax: z.unknown().optional(),
});

const approveTimesheetBodySchema = z.strictObject({
	operation: z.literal('approve_timesheet'),
	employee_id: z.number().int().positive(),
	month: z.string().trim().min(1),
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

function inputFailure(error: FrappePayrollInputError) {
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
 * POST /api/payroll/frappe-inputs
 *
 * Reviewed Frappe input commands (ADR-0040), payroll:update only:
 * - `save_terms` stores the reviewed pay terms (and India/income-tax
 *   configuration; explicit null disables, absent preserves) for one
 *   canonical agreement. Replacement is refused once payroll has used the
 *   agreement.
 * - `approve_timesheet` approves one month's Payable Hours. The body carries
 *   only employee and month — hours are calculated on the server from
 *   canonical logged time and read back from the stored snapshot.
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
	const operation = (body as Record<string, unknown>).operation;
	if (
		typeof operation !== 'string' ||
		!(OPERATIONS as readonly string[]).includes(operation)
	) {
		return failure(
			400,
			'operation must be save_terms or approve_timesheet',
			'invalid_input'
		);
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

	try {
		if (operation === 'save_terms') {
			const parsed = saveTermsBodySchema.safeParse(body);
			if (!parsed.success) return validationFailure(parsed.error);
			const raw = body as Record<string, unknown>;
			const saved = await withTransaction(
				(db) =>
					saveReviewedFrappeTerms(
						db,
						{
							employeeId: parsed.data.employee_id,
							profileId: parsed.data.profile_id,
							terms: parsed.data.terms,
							// Absent preserves the stored configuration; explicit null disables it.
							india: Object.hasOwn(raw, 'india')
								? parsed.data.india
								: undefined,
							incomeTax: Object.hasOwn(raw, 'incomeTax')
								? parsed.data.incomeTax
								: undefined,
						},
						actorId
					),
				{ isolation: SALARY_WRITE_ISOLATION }
			);
			return NextResponse.json({
				success: true,
				data: {
					operation,
					profile_id: saved.profile_id,
					employee_id: saved.employee_id,
					reviewed: true,
					basis: saved.basis,
					india_set: saved.india_set,
					income_tax_set: saved.income_tax_set,
					reviewed_by: saved.reviewed_by,
					reviewed_at: saved.reviewed_at,
				},
			});
		}

		const parsed = approveTimesheetBodySchema.safeParse(body);
		if (!parsed.success) return validationFailure(parsed.error);
		const approval = await withTransaction(
			(db) =>
				approveFrappeTimesheet(
					db,
					{
						employeeId: parsed.data.employee_id,
						month: parsed.data.month,
					},
					actorId
				),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return NextResponse.json({
			success: true,
			data: {
				operation,
				approval: {
					id: approval.id,
					employee_id: approval.employee_id,
					profile_id: approval.profile_id,
					month: approval.month.slice(0, 7),
					hours: approval.hours,
					approved_by: approval.approved_by,
					approved_at: approval.approved_at,
				},
			},
		});
	} catch (error) {
		if (error instanceof FrappePayrollInputError) return inputFailure(error);
		console.error('Error saving reviewed Frappe payroll input:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}

/**
 * GET /api/payroll/frappe-inputs?employee_id=&month=
 *
 * Payroll-authorized independent read for review/approval: the stored
 * reviewed agreement, the stored Payable Hours approval, and live canonical
 * hours for comparison. The stored approval is the payable figure.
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
	const month = url.searchParams.get('month');
	const employeeId =
		employeeRaw !== null && /^\d+$/.test(employeeRaw)
			? Number(employeeRaw)
			: null;
	if (employeeId === null || employeeId <= 0 || !month) {
		return failure(
			400,
			'employee_id (positive integer) and month are required',
			'invalid_input'
		);
	}

	try {
		const review = await withDb((db) =>
			readFrappeInputReview(db, { employeeId, month })
		);
		return NextResponse.json({ success: true, data: review });
	} catch (error) {
		if (error instanceof FrappePayrollInputError) return inputFailure(error);
		console.error('Error reading reviewed Frappe payroll input:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
