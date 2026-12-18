import { NextResponse } from 'next/server';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	loadMonthlyPayrollPreview,
	MonthlyPreviewError,
} from '@/server/payroll-monthly';
import {
	normalizePayrollMonth,
	parsePayrollEmployeeId,
} from '../_lib/payroll-run';

function failure(status: number, error: string, code: string) {
	return NextResponse.json({ success: false, error, code }, { status });
}

/**
 * GET /api/payroll/monthly-preview?employee_id=&month=
 *
 * One employee's monthly earnings preview (issue #508): payable days from
 * the work calendar, attendance and leave inside the employment window,
 * and explicit earning components prorated per Frappe payment-days rules.
 * Overtime minutes are reported separately and are not priced here.
 * Read is `payroll:read`; the preview never writes a Payroll Slip.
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
		const preview = await loadMonthlyPayrollPreview(employeeId, month);
		return NextResponse.json({ success: true, data: preview });
	} catch (error) {
		if (error instanceof MonthlyPreviewError) {
			return failure(error.status, error.message, error.code);
		}
		console.error('Error in monthly payroll preview:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
