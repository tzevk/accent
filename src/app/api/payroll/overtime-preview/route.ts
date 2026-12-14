import { NextResponse } from 'next/server';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { loadOvertimePreview, PayrollTimeError } from '@/server/payroll-time';
import {
	normalizePayrollMonth,
	parsePayrollEmployeeId,
} from '../_lib/payroll-run';

function failure(status: number, error: string, code: string) {
	return NextResponse.json({ success: false, error, code }, { status });
}

/**
 * GET /api/payroll/overtime-preview?employee_id=&month=
 *
 * Daily overtime preview for one employee/month (issue #507), extended
 * with the hourly earnings breakdown (#509) from the same loader: the
 * first 480 minutes of each Timesheet day are regular, and the whole daily
 * excess is eligible from two hours at the normal hourly wage (a shorter
 * excess stays recorded but unpaid). It returns regular and eligible
 * overtime minutes, actual recorded time, paid hours, decimal hours and
 * amounts, plus the combined `totals.total_amount` generation (#510)
 * reuses. Confirmed zero prices at zero; unreviewed fallback, missing
 * time, and a missing normal wage are named in `data.blockers` and leave
 * month amounts null; they are data for HR to resolve, not an error
 * response. Read-only under `payroll:read`.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const { searchParams } = new URL(request.url);
	const employeeId = parsePayrollEmployeeId(searchParams.get('employee_id'));
	if (employeeId === null) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	const month = normalizePayrollMonth(searchParams.get('month'));
	if (month === null) {
		return failure(400, 'month must be a YYYY-MM month', 'invalid_month');
	}

	try {
		const preview = await loadOvertimePreview(employeeId, month);
		return NextResponse.json({ success: true, data: preview });
	} catch (error) {
		if (error instanceof PayrollTimeError) {
			return failure(error.status, error.message, error.code);
		}
		console.error('Error in payroll overtime preview:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
