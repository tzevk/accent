import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import {
	fetchProjectManhoursReport,
	parseFinancialYear,
} from '@/app/reports/project-manhours/data-source';
import {
	buildWorkbookBuffer,
	excelFileName,
} from '@/app/reports/project-manhours/excel-template';
import {
	parseViewOptions,
	selectView,
} from '@/app/reports/project-manhours/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/reports/project-manhours/download?year=2026
 *
 * The matrix view as an Excel workbook. Optional `search`, `zeroHours` (0 or
 * 1), and `sort` (0 April through 11 March, or `total`) with `direction` (asc
 * or desc) repeat the screen's selection through the same `selectView`.
 *
 * Access matches Project Status and is enforced here independently: 401
 * without a session, 403 without a grant, 400 for a malformed selection.
 */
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
		const hasReportsRead = hasPermission(
			user,
			RESOURCES.REPORTS,
			PERMISSIONS.READ
		);
		const hasFieldPerm = hasProjectActivitiesFieldPermission(user);

		if (!isSuperAdmin && !hasReportsRead && !hasFieldPerm) {
			return NextResponse.json(
				{
					success: false,
					error:
						'You do not have permission to export the project manhours report',
				},
				{ status: 403 }
			);
		}

		const params = new URL(request.url).searchParams;
		const year = parseFinancialYear(params.get('year'));
		if (year === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid financial year' },
				{ status: 400 }
			);
		}
		const options = parseViewOptions(params);
		if (options === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid report selection' },
				{ status: 400 }
			);
		}

		const report = await fetchProjectManhoursReport(year);
		const buffer = await buildWorkbookBuffer(
			report,
			selectView(report.rows, options),
			options
		);
		return new Response(new Uint8Array(buffer), {
			status: 200,
			headers: {
				'Content-Type':
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				'Content-Disposition': `attachment; filename="${excelFileName(year)}"`,
				'Cache-Control': 'no-store',
			},
		});
	} catch (error: unknown) {
		console.error('Project manhours export error:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to export project manhours report' },
			{ status: 500 }
		);
	}
}
