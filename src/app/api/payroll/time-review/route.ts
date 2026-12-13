import { NextResponse } from 'next/server';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	clearPayrollTime,
	confirmPayrollTime,
	loadPayrollTime,
	PayrollTimeError,
	type PayrollTimeOutcome,
} from '@/server/payroll-time';
import { monthBounds } from '@/app/reports/timesheet-report/data-source';

function failure(status: number, error: string, code: string) {
	return NextResponse.json({ success: false, error, code }, { status });
}

/** Accept YYYY-MM or YYYY-MM-01; return YYYY-MM or null. */
function normalizeMonth(raw: string | null): string | null {
	if (!raw) return null;
	if (!/^\d{4}-\d{2}(-\d{2})?$/.test(raw)) return null;
	const month = raw.slice(0, 7);
	if (raw.length === 10 && raw.slice(8) !== '01') return null;
	return monthBounds(month) ? month : null;
}

function parseEmployeeId(raw: string | null): number | null {
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 ? value : null;
}

function isWorkDateInMonth(date: string, month: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(month)) {
		return false;
	}
	const bounds = monthBounds(month);
	return (
		bounds !== null && date >= bounds.start && date <= bounds.end
	);
}

function payrollTimeFailure(error: unknown) {
	if (error instanceof PayrollTimeError) {
		return failure(error.status, error.message, error.code);
	}
	console.error('Error in payroll time review:', error);
	return failure(
		500,
		error instanceof Error ? error.message : 'Internal server error',
		'internal_error'
	);
}

/**
 * GET /api/payroll/time-review?employee_id=&month=
 *
 * One employee/month of payroll time for HR review: day minutes by source
 * (project Logged Hours, attendance fallback, missing, confirmed zero),
 * the underlying evidence, stored confirmations, and blockers. Read is
 * `payroll:read`; employees have no submission or review access here.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const { searchParams } = new URL(request.url);
	const employeeId = parseEmployeeId(searchParams.get('employee_id'));
	if (employeeId === null) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	const month = normalizeMonth(searchParams.get('month'));
	if (month === null) {
		return failure(400, 'month must be a YYYY-MM month', 'invalid_month');
	}

	try {
		const review = await loadPayrollTime(employeeId, month);
		return NextResponse.json({ success: true, data: review });
	} catch (error) {
		return payrollTimeFailure(error);
	}
}

/**
 * POST /api/payroll/time-review
 *
 * HR confirmation (`payroll:update`): record fallback minutes or a genuine
 * zero for one day (`date`) or every eligible day, stamping the confirming
 * actor and the input fingerprint. `{ clear: true, date }` removes one
 * day's confirmation. Changed inputs invalidate stored confirmations in
 * the classifier; this route never confirms a day that is not waiting.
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
	const fields = body as Record<string, unknown>;

	const employeeId =
		typeof fields.employee_id === 'number'
			? fields.employee_id
			: Number(fields.employee_id);
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	const month = normalizeMonth(
		typeof fields.month === 'string' ? fields.month : null
	);
	if (month === null) {
		return failure(400, 'month must be a YYYY-MM month', 'invalid_month');
	}

	const date =
		typeof fields.date === 'string' && fields.date !== ''
			? fields.date
			: undefined;
	if (date !== undefined && !isWorkDateInMonth(date, month)) {
		return failure(
			400,
			'date must be a YYYY-MM-DD day inside month',
			'invalid_input'
		);
	}
	const note =
		typeof fields.note === 'string' && fields.note.trim() !== ''
			? fields.note.trim().slice(0, 500)
			: null;

	try {
		if (fields.clear === true) {
			if (date === undefined) {
				return failure(
					400,
					'date is required to clear a confirmation',
					'invalid_input'
				);
			}
			const review = await withTransaction((db) =>
				clearPayrollTime(db, { employeeId, month, date })
			);
			return NextResponse.json({ success: true, data: review });
		}

		const outcome = fields.outcome as PayrollTimeOutcome;
		if (outcome !== 'fallback' && outcome !== 'zero') {
			return failure(
				400,
				"outcome must be 'fallback' or 'zero'",
				'invalid_input'
			);
		}
		const review = await withTransaction((db) =>
			confirmPayrollTime(db, {
				employeeId,
				month,
				actorUserId: actorId,
				outcome,
				date,
				note,
			})
		);
		return NextResponse.json({ success: true, data: review });
	} catch (error) {
		return payrollTimeFailure(error);
	}
}
