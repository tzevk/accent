import { NextResponse } from 'next/server';
import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	getLeaveBalanceSummary,
	LeaveBalanceError,
	resolveLeaveBalanceYear,
} from '@/server/leaves/balances';

/**
 * GET /api/leaves/balances
 *
 * Leave balance summary for the signed-in user for a given year
 * (query param `year`, defaults to the current company IST year). Returns the
 * active leave types alongside per-type and aggregate balances.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const user = authResult.user;
	const { searchParams } = new URL(request.url);
	const year = resolveLeaveBalanceYear(searchParams.get('year'));

	let db;
	try {
		db = await dbConnect();
		const summary = await getLeaveBalanceSummary(db, Number(user.id), year);

		return NextResponse.json({ success: true, data: summary });
	} catch (error) {
		if (error instanceof LeaveBalanceError) {
			return NextResponse.json(
				{ success: false, error: error.message, code: error.code },
				{ status: error.status }
			);
		}
		console.error('Error fetching leave balances:', error);
		return NextResponse.json(
			{
				success: false,
				error:
					error instanceof Error
						? error.message
						: 'Failed to fetch leave balances',
			},
			{ status: 500 }
		);
	} finally {
		if (db) await db.release();
	}
}
