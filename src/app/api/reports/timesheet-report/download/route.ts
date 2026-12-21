/**
 * GET /api/reports/timesheet-report/download
 *
 * Server-side Excel export for the Timesheet report. Same RBAC gate and
 * query contract as the JSON route. Uses exceljs (in next.config.ts
 * serverExternalPackages, server-only).
 */

import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import {
	fetchTimesheetData,
	fetchExternalTimesheetData,
	type TimesheetData,
} from '@/app/reports/timesheet-report/data-source';
import {
	buildWorkbookBuffer,
	fileBaseForExcel,
} from '@/app/reports/timesheet-report/excel-template';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
	try {
		const user = await getCurrentUser(request);
		if (!user) {
			return NextResponse.json(
				{ success: false, error: 'Unauthorized' },
				{ status: 401 }
			);
		}

		const isSuperAdmin =
			user.is_super_admin === true || user.is_super_admin === 1;
		const hasReportsPermission = hasPermission(
			user,
			RESOURCES.REPORTS,
			PERMISSIONS.READ
		);
		const hasFieldPermission = hasProjectActivitiesFieldPermission(user);

		if (!isSuperAdmin && !hasReportsPermission && !hasFieldPermission) {
			return NextResponse.json(
				{
					success: false,
					error: 'You do not have permission to export this report',
				},
				{ status: 403 }
			);
		}

		const url = new URL(request.url);
		const employeeIdParam = url.searchParams.get('employee_id');
		const externalUserIdParam = url.searchParams.get('externalUserId');
		const month = url.searchParams.get('month');
		const hasEmployee = Boolean(employeeIdParam);
		const hasExternal = Boolean(externalUserIdParam);

		if (hasEmployee && hasExternal) {
			return NextResponse.json(
				{
					success: false,
					error: 'Provide either employee_id or externalUserId, not both',
				},
				{ status: 400 }
			);
		}
		if ((!hasEmployee && !hasExternal) || !month) {
			return NextResponse.json(
				{
					success: false,
					error: 'employee_id or externalUserId, and month are required',
				},
				{ status: 400 }
			);
		}
		if (!/^\d{4}-\d{2}$/.test(month)) {
			return NextResponse.json(
				{ success: false, error: 'Invalid month (expected YYYY-MM)' },
				{ status: 400 }
			);
		}

		let data: TimesheetData;
		if (hasExternal) {
			const externalUserId = Number(externalUserIdParam);
			if (!Number.isInteger(externalUserId) || externalUserId <= 0) {
				return NextResponse.json(
					{ success: false, error: 'Invalid externalUserId' },
					{ status: 400 }
				);
			}
			const externalData = await fetchExternalTimesheetData(
				externalUserId,
				month
			);
			if (!externalData) {
				return NextResponse.json(
					{ success: false, error: 'External Team Member not found' },
					{ status: 404 }
				);
			}
			data = externalData;
		} else {
			const employeeId = Number(employeeIdParam);
			if (!Number.isInteger(employeeId) || employeeId <= 0) {
				return NextResponse.json(
					{ success: false, error: 'Invalid employee_id' },
					{ status: 400 }
				);
			}
			data = await fetchTimesheetData(employeeId, month);
		}
		const buffer = await buildWorkbookBuffer(data);

		return new Response(new Uint8Array(buffer), {
			status: 200,
			headers: {
				'Content-Type':
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				'Content-Disposition': `attachment; filename="${fileBaseForExcel(data)}"`,
				'Cache-Control': 'no-store',
			},
		});
	} catch (error: unknown) {
		console.error('Timesheet export error:', error);
		return NextResponse.json(
			{
				success: false,
				error:
					error instanceof Error ? error.message : 'Failed to export timesheet',
			},
			{ status: 500 }
		);
	}
}
