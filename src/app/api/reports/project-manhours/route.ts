import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import {
	fetchProjectManhoursReport,
	parseFinancialYear,
} from '@/app/reports/project-manhours/data-source';

/**
 * GET /api/reports/project-manhours?year=2026
 *
 * The April–March Logged Hours matrix for one financial year, named by its
 * starting year. Without `year` it returns the current year in IST.
 *
 * Access matches Project Status: super admin, `reports:read`, or the Project
 * Activities report field grant (its legacy key included). 401 without a
 * session, 403 without a grant, 400 for a malformed or unsupported year.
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
						'You do not have permission to view the project manhours report',
				},
				{ status: 403 }
			);
		}

		const year = parseFinancialYear(
			new URL(request.url).searchParams.get('year')
		);
		if (year === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid financial year' },
				{ status: 400 }
			);
		}

		const report = await fetchProjectManhoursReport(year);
		return NextResponse.json({ success: true, data: report });
	} catch (error: unknown) {
		console.error('Project manhours report error:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to load project manhours report' },
			{ status: 500 }
		);
	}
}
