import { NextResponse } from 'next/server';
import { dbConnect } from '@/utils/database';
import {
	getCurrentUser,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { checkPermission } from '@/utils/permissions';
import {
	calculateLeaveDays,
	getActiveHolidaysInRange,
	MAX_LEAVE_RANGE_DAYS,
	parseDateInput,
} from '@/utils/leave-helpers';

/**
 * GET /api/leaves/preview
 *
 * Server-owned preview for the leave request form: billable duration and the
 * exact Sandwich dates that approval would additionally deduct. A range made
 * entirely of Weekly Offs/Holidays is valid input and previews as
 * `duration_days: 0`; POST still rejects it because nothing is billable.
 *
 * Query: start_date, end_date (YYYY-MM-DD), half_day ('true'|'false').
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
		return NextResponse.json({
			success: true,
			data: {
				duration_days: plan.duration_days,
				sandwich_dates: plan.sandwich_dates,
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
