import { NextResponse } from 'next/server';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	loadOvertimePreview,
	PayrollTimeError,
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

/**
 * GET /api/payroll/overtime-preview?employee_id=&month=
 *
 * Daily overtime preview for one employee/month (issue #507), extended
 * with the hourly earnings breakdown (#509) from the same loader: Payable
 * Hours summed per Timesheet day, split at a fixed 480 minutes, with
 * regular and overtime minutes, decimal hours and amounts priced from the
 * covering Salary Profile's explicit Hourly wage and full Overtime rate,
 * plus the combined `totals.total_amount` generation (#510) reuses.
 * Confirmed zero prices at zero; unreviewed fallback, missing time, and
 * missing required rates are named in `data.blockers` and leave month
 * amounts null; they are data for HR to resolve, not an error response.
 * Read-only under `payroll:read`.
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
