import { NextResponse } from 'next/server';
import { withDb } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { readSalaryTimeline } from '@/lib/salary-profile-commands';

const OPERATIONS: Record<string, true> = {
	'create-initial': true,
	correct: true,
	revise: true,
	cancel: true,
};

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

/**
 * POST /api/payroll/salary-profile
 *
 * Refuse commands from clients that still have the previous editor open.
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
	if (typeof operation !== 'string' || OPERATIONS[operation] !== true) {
		return failure(
			400,
			'operation must be create-initial, correct, revise or cancel',
			'invalid_input'
		);
	}

	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		operation === 'cancel' ? PERMISSIONS.DELETE : PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return failure(401, 'Unauthorized', 'unauthorized');
	}

	return failure(
		409,
		'Previous Salary Profiles are read-only. Open Payroll Agreements to record terms.',
		'legacy_salary_profile_read_only'
	);
}

/**
 * GET /api/payroll/salary-profile?employee_id=&date=&month=
 *
 * Payroll-authorized timeline read. It composes the attendance source and the
 * working-day helper under payroll:read; it never broadens employee access.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const { searchParams } = new URL(request.url);
	const employeeId = Number(searchParams.get('employee_id'));
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	try {
		const result = await withDb((db) =>
			readSalaryTimeline(db, employeeId, {
				asOf: searchParams.get('date') ?? undefined,
				month: searchParams.get('month') ?? undefined,
				permissions: { update: false, delete: false },
			})
		);
		if (!result.ok) {
			return failure(result.status, result.message, result.code);
		}
		return NextResponse.json({ success: true, data: result.timeline });
	} catch (error) {
		console.error('Error fetching salary timeline:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
