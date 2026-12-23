import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import {
	fetchProjectManhoursContributors,
	parseFinancialYear,
} from '@/app/reports/project-manhours/data-source';

/** A positive database id from a query value, or null. */
function parseProjectId(value: string | null): number | null {
	if (value === null || !/^\d+$/.test(value)) return null;
	const id = Number(value);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A zero-based April–March month index (0 April through 11 March), or null. */
function parseMonth(value: string | null): number | null {
	if (value === null || !/^\d{1,2}$/.test(value)) return null;
	const month = Number(value);
	return month >= 0 && month <= 11 ? month : null;
}

/**
 * GET /api/reports/project-manhours/contributors?year=2026&projectId=1&month=0
 *
 * The people behind one cell of the Project-wise Manhours matrix, grouped by
 * worker identity across activities. `month` is the zero-based April–March
 * index, so 0 is April and 11 is March. `year` defaults to the current
 * financial year in IST, like the matrix.
 *
 * Returns `{ success, data: { contributors, total } }`: `contributors` is
 * `{ kind, id, name, hours }` with unrounded hours, and `total` foots to the
 * selected cell. A live Project with no records is an empty breakdown, not an
 * error. 400 for a malformed year, Project or month; 404 for a missing or
 * deleted Project.
 *
 * Access matches Project Status: super admin, `reports:read`, or the Project
 * Activities report field grant (its legacy key included). 401 without a
 * session, 403 without a grant.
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

		const searchParams = new URL(request.url).searchParams;
		const year = parseFinancialYear(searchParams.get('year'));
		if (year === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid financial year' },
				{ status: 400 }
			);
		}

		const projectId = parseProjectId(searchParams.get('projectId'));
		if (projectId === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid projectId' },
				{ status: 400 }
			);
		}

		const month = parseMonth(searchParams.get('month'));
		if (month === null) {
			return NextResponse.json(
				{ success: false, error: 'Invalid month (expected 0-11)' },
				{ status: 400 }
			);
		}

		const breakdown = await fetchProjectManhoursContributors(
			year,
			projectId,
			month
		);
		if (!breakdown) {
			return NextResponse.json(
				{ success: false, error: 'Project not found' },
				{ status: 404 }
			);
		}

		return NextResponse.json({ success: true, data: breakdown });
	} catch (error: unknown) {
		console.error('Project manhours contributors error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load project manhours contributors',
			},
			{ status: 500 }
		);
	}
}
