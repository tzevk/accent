import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { dbConnect } from '@/utils/database';
import {
	getCurrentUser,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { checkPermission } from '@/utils/permissions';
import {
	calculateLeaveDays,
	estimateUnpaidLeaveDays,
	getActiveHolidaysInRange,
	LeaveConflict,
	MAX_LEAVE_RANGE_DAYS,
	parseDateInput,
	type LeaveTypeAllocationInput,
} from '@/utils/leave-helpers';

type Row = Record<string, unknown>;
type DrizzleDb = MySql2Database<Record<string, never>>;

function toDrizzle(db: PoolConnection): DrizzleDb {
	return drizzle({ client: db });
}

/**
 * Drizzle's raw `execute` returns mysql2's `[rows, fields]` tuple; be
 * tolerant of a driver version that hands back the rows array directly.
 */
function rowsOf(value: unknown): Row[] {
	let candidate: unknown = value;
	if (Array.isArray(candidate) && Array.isArray(candidate[0])) {
		candidate = candidate[0];
	}
	if (!Array.isArray(candidate)) return [];
	return candidate.filter(
		(row): row is Row =>
			row !== null && typeof row === 'object' && !Array.isArray(row)
	);
}

function integerId(value: unknown): number | null {
	const number =
		typeof value === 'number'
			? value
			: typeof value === 'string' && value.trim() !== ''
				? Number(value)
				: Number.NaN;
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function positiveIntegerParam(value: string): number | null {
	if (!/^\d+$/.test(value)) return null;
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function allocationType(row: Row): LeaveTypeAllocationInput | null {
	const leaveTypeId = integerId(row.leave_type_id);
	const code =
		row.code === null || row.code === undefined ? '' : String(row.code);
	if (leaveTypeId === null || !code) return null;
	return {
		leave_type_id: leaveTypeId,
		code,
		is_paid: row.is_paid as LeaveTypeAllocationInput['is_paid'],
		requires_balance:
			row.requires_balance as LeaveTypeAllocationInput['requires_balance'],
		default_annual_quota:
			row.default_annual_quota as LeaveTypeAllocationInput['default_annual_quota'],
	};
}

async function estimateOrNull(
	db: PoolConnection,
	employeeId: number,
	type: LeaveTypeAllocationInput,
	range: { startDate: string; endDate: string; halfDay: boolean },
	holidays: ReadonlySet<string>
): Promise<number | null> {
	try {
		return await estimateUnpaidLeaveDays(db, employeeId, type, range, holidays);
	} catch (error) {
		// A balance conflict must not hide the date preview.
		if (error instanceof LeaveConflict) return null;
		throw error;
	}
}

/**
 * GET /api/leaves/preview
 *
 * Server-owned preview for the leave request form: billable duration, the
 * exact Sandwich dates that approval would additionally deduct, and how many
 * of those days would be unpaid because the balance is short. A range made
 * entirely of Weekly Offs/Holidays is valid input and previews as
 * `duration_days: 0`; POST still rejects it because nothing is billable.
 *
 * Query: start_date, end_date (YYYY-MM-DD), half_day ('true'|'false'), and
 * optionally leave_type_id (the caller's own Employee) or application_id
 * (requires leaves:approve).
 * Requires the caller's own create grant or an approve grant.
 */
export async function GET(request: Request) {
	const user = await getCurrentUser(request);
	if (!user) {
		return NextResponse.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	}

	const canCreate = checkPermission(user, RESOURCES.LEAVES, PERMISSIONS.CREATE);
	const canApprove = checkPermission(
		user,
		RESOURCES.LEAVES,
		PERMISSIONS.APPROVE
	);
	if (!canCreate && !canApprove) {
		return NextResponse.json(
			{ success: false, error: 'Forbidden: missing permission' },
			{ status: 403 }
		);
	}

	const { searchParams } = new URL(request.url);
	const startDate = parseDateInput(searchParams.get('start_date') ?? '');
	const endDate = parseDateInput(searchParams.get('end_date') ?? '');
	const rawHalfDay = searchParams.get('half_day');
	const halfDay =
		rawHalfDay === 'true' || rawHalfDay === '1'
			? true
			: rawHalfDay === null ||
				  rawHalfDay === '' ||
				  rawHalfDay === 'false' ||
				  rawHalfDay === '0'
				? false
				: null;

	if (!startDate || !endDate) {
		return NextResponse.json(
			{
				success: false,
				error: 'start_date and end_date are required as YYYY-MM-DD',
			},
			{ status: 400 }
		);
	}
	if (halfDay === null) {
		return NextResponse.json(
			{ success: false, error: 'half_day must be true or false' },
			{ status: 400 }
		);
	}

	const rawLeaveTypeId = searchParams.get('leave_type_id');
	const rawApplicationId = searchParams.get('application_id');
	if (rawLeaveTypeId !== null && rawApplicationId !== null) {
		return NextResponse.json(
			{
				success: false,
				error: 'leave_type_id and application_id cannot be combined',
			},
			{ status: 400 }
		);
	}
	const leaveTypeId =
		rawLeaveTypeId === null ? null : positiveIntegerParam(rawLeaveTypeId);
	if (rawLeaveTypeId !== null && leaveTypeId === null) {
		return NextResponse.json(
			{ success: false, error: 'leave_type_id must be a positive integer' },
			{ status: 400 }
		);
	}
	const applicationId =
		rawApplicationId === null ? null : positiveIntegerParam(rawApplicationId);
	if (rawApplicationId !== null && applicationId === null) {
		return NextResponse.json(
			{ success: false, error: 'application_id must be a positive integer' },
			{ status: 400 }
		);
	}
	if (applicationId !== null && !canApprove) {
		return NextResponse.json(
			{ success: false, error: 'Forbidden: missing permission' },
			{ status: 403 }
		);
	}

	const calendarDays =
		Math.round(
			(Date.parse(`${endDate}T00:00:00Z`) -
				Date.parse(`${startDate}T00:00:00Z`)) /
				86_400_000
		) + 1;
	if (calendarDays <= 0) {
		return NextResponse.json(
			{ success: false, error: 'end_date must be on or after start_date' },
			{ status: 400 }
		);
	}
	if (calendarDays > MAX_LEAVE_RANGE_DAYS) {
		return NextResponse.json(
			{
				success: false,
				error: `Leave range cannot exceed ${MAX_LEAVE_RANGE_DAYS} days`,
			},
			{ status: 400 }
		);
	}
	if (halfDay && startDate !== endDate) {
		return NextResponse.json(
			{ success: false, error: 'Half-day applies only to a single-date leave' },
			{ status: 400 }
		);
	}

	let db;
	try {
		db = await dbConnect();
		const holidays = await getActiveHolidaysInRange(db, startDate, endDate);
		const plan = calculateLeaveDays(startDate, endDate, halfDay, holidays);

		let unpaidDays: number | null = null;
		if (leaveTypeId !== null || applicationId !== null) {
			const raw = db as PoolConnection;
			const ddb = toDrizzle(raw);
			const range = { startDate, endDate, halfDay };

			if (leaveTypeId !== null) {
				const rows = rowsOf(
					await ddb.execute(sql`
						SELECT u.employee_id,
						       lt.id AS leave_type_id, lt.code, lt.is_paid,
						       lt.requires_balance, lt.default_annual_quota
						FROM users u
						JOIN employees e ON e.id = u.employee_id AND e.isDelete = 0
						JOIN leave_types lt ON lt.id = ${leaveTypeId} AND lt.isDelete = 0
						WHERE u.id = ${user.id} AND u.isDelete = 0
						LIMIT 1
					`)
				);
				const row = rows[0];
				const employeeId = integerId(row?.employee_id);
				const type = row ? allocationType(row) : null;
				if (employeeId !== null && type) {
					unpaidDays = await estimateOrNull(
						raw,
						employeeId,
						type,
						range,
						holidays
					);
				}
			} else if (applicationId !== null) {
				const rows = rowsOf(
					await ddb.execute(sql`
						SELECT la.employee_id,
						       lt.id AS leave_type_id, lt.code, lt.is_paid,
						       lt.requires_balance, lt.default_annual_quota
						FROM leave_applications la
						LEFT JOIN leave_types lt ON lt.id = la.leave_type_id
						WHERE la.id = ${applicationId} AND la.isDelete = 0
						LIMIT 1
					`)
				);
				const row = rows[0];
				if (!row) {
					return NextResponse.json(
						{ success: false, error: 'Leave application not found' },
						{ status: 404 }
					);
				}
				const employeeId = integerId(row.employee_id);
				const type = allocationType(row);
				if (employeeId !== null && type) {
					unpaidDays = await estimateOrNull(
						raw,
						employeeId,
						type,
						range,
						holidays
					);
				}
			}
		}

		return NextResponse.json({
			success: true,
			data: {
				duration_days: plan.duration_days,
				sandwich_dates: plan.sandwich_dates,
				unpaid_days: unpaidDays,
			},
		});
	} catch (error) {
		console.error('Error previewing leave request:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to preview leave request' },
			{ status: 500 }
		);
	} finally {
		if (db) await db.release();
	}
}
