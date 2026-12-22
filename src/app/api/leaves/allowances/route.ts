import { NextResponse } from 'next/server';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { currentLeaveYear, formatLeaveYear } from '@/lib/leave-year';
import {
	listLeaveAllowances,
	setEmployeeAllowance,
	setPaidLeaveDefault,
} from '@/server/leaves/allowances';
import { resolveLeaveBalanceYear } from '@/server/leaves/balances';
import { logActivity } from '@/utils/activity-logger';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { dbConnect, withTransaction } from '@/utils/database';
import { LeaveConflict } from '@/utils/leave-helpers';

const daysSchema = z
	.number('Days must be a number')
	.min(0, 'Days cannot be negative')
	.max(365, 'Days cannot exceed 365')
	.multipleOf(0.5, 'Days must be in steps of 0.5');

const employeeSchema = z.object({
	employee_id: z.number().int().positive(),
	year: z.number().int().min(2000).max(2100),
	paid_days: daysSchema,
	earned_days: daysSchema,
});

const defaultSchema = z.object({ paid_days: daysSchema });

function errorResponse(error: unknown, fallback: string) {
	if (error instanceof LeaveConflict) {
		return NextResponse.json(
			{ success: false, error: error.message, code: error.code },
			{ status: error.status }
		);
	}
	console.error(fallback, error);
	return NextResponse.json(
		{ success: false, error: fallback },
		{ status: 500 }
	);
}

function invalidBody(error: z.ZodError) {
	return NextResponse.json(
		{ success: false, error: error.issues[0]?.message ?? 'Invalid request' },
		{ status: 400 }
	);
}

/**
 * GET /api/leaves/allowances?year=2026
 *
 * The Paid Leave default and every Employee's Paid and Earned Leave for a
 * Leave Year. All methods require `leaves:update`, the administrator grant.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const year = resolveLeaveBalanceYear(
		new URL(request.url).searchParams.get('year')
	);
	let db: PoolConnection | undefined;
	try {
		db = (await dbConnect()) as unknown as PoolConnection;
		const allowances = await listLeaveAllowances(db, year);
		return NextResponse.json({ success: true, data: { year, ...allowances } });
	} catch (error) {
		return errorResponse(error, 'Failed to fetch leave allowances');
	} finally {
		if (db) db.release();
	}
}

/** PUT /api/leaves/allowances — set one Employee's totals for a Leave Year. */
export async function PUT(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const parsed = employeeSchema.safeParse(
		await request.json().catch(() => undefined)
	);
	if (!parsed.success) return invalidBody(parsed.error);
	const input = parsed.data;

	try {
		await withTransaction(
			(db) =>
				setEmployeeAllowance(db as unknown as PoolConnection, {
					employeeId: input.employee_id,
					year: input.year,
					paidDays: input.paid_days,
					earnedDays: input.earned_days,
				}),
			{ isolation: 'READ COMMITTED' }
		);
		await logActivity({
			userId: authResult.user.id,
			actionType: 'update',
			resourceType: 'employee_leaves',
			resourceId: input.employee_id,
			description: `Set ${formatLeaveYear(input.year)} leave: ${input.paid_days} paid, ${input.earned_days} earned day(s)`,
			details: input,
			request,
			status: 'success',
		});
		return NextResponse.json({ success: true, data: input });
	} catch (error) {
		return errorResponse(error, 'Failed to update leave allowance');
	}
}

/**
 * PATCH /api/leaves/allowances — change the yearly Paid Leave default from the
 * current Leave Year onward.
 */
export async function PATCH(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const parsed = defaultSchema.safeParse(
		await request.json().catch(() => undefined)
	);
	if (!parsed.success) return invalidBody(parsed.error);
	const days = parsed.data.paid_days;

	try {
		const { previous } = await withTransaction(
			(db) =>
				setPaidLeaveDefault(
					db as unknown as PoolConnection,
					days,
					currentLeaveYear()
				),
			{ isolation: 'READ COMMITTED' }
		);
		await logActivity({
			userId: authResult.user.id,
			actionType: 'update',
			resourceType: 'leave_types',
			description: `Changed yearly Paid Leave from ${previous} to ${days} day(s)`,
			details: { previous, days },
			request,
			status: 'success',
		});
		return NextResponse.json({ success: true, data: { paid_default: days } });
	} catch (error) {
		return errorResponse(error, 'Failed to update yearly Paid Leave');
	}
}
