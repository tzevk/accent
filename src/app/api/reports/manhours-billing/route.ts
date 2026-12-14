import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import { dbConnect } from '@/utils/database';
import {
	loadLeadPolicy,
	projectAccessDeniedResponse,
	requireProjectAccess,
	resolveProjectRights,
	type ProjectRightsUser,
} from '@/lib/project-rights';
import {
	fetchBillingMeta,
	fetchBillingData,
	fetchAnnualBillingData,
	getFinancialYear,
} from '@/app/reports/manhours-billing/data-source';

/**
 * GET /api/reports/manhours-billing
 *
 * Manhours billing report for one client project and month.
 *
 * Without params              → meta (clients, projects, months with data)
 *                               for the filter bar.
 * ?project_id=&month=         → the billing rows (employees with logged
 *                               manhours, salary CTC, hourly rate, amount)
 *                               for that project and month.
 *
 * Access: super admins, or users holding BOTH the report gate
 * (reports:read, or the `project_activities` report field permission
 * view/edit) AND payroll:read. The payload carries salary-derived
 * employee rates, salary evidence and margin, so payroll:read is required
 * in addition to the existing report access; the gate runs before any
 * fetch, so a caller without it receives no rows, metadata or totals.
 * Project staff without payroll rights use the canonical deputation
 * billing statement instead (ADR-0041) — this legacy report only
 * estimates cost from tab rates and Salary Profile CTC; it is not the
 * billing close and creates no invoice. Non-super-admins must also be
 * able to open the concrete project (requireProjectAccess, canonical
 * row identity), and metadata is scoped to projects they may open;
 * super admins keep the full legacy report.
 *
 * Uses pool.execute (via query()) — no long-held connection.
 */

/** Minimal connection surface the batched scope read needs. */
type ScopeDb = {
	execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
	release?: () => void;
};

/** Canonical billing identity of an authorized projects row. */
function canonicalProjectId(project: Record<string, unknown>): number | null {
	for (const column of ['project_id', 'id'] as const) {
		const value = Number(project[column]);
		if (Number.isInteger(value) && value > 0) return value;
	}
	return null;
}

function releaseAccessDb(access: {
	ownsDb?: boolean;
	db?: { release?: () => void };
}) {
	if (!access.ownsDb) return;
	try {
		access.db?.release?.();
	} catch (error) {
		console.warn('Manhours billing access release failed:', error);
	}
}

/**
 * Authorize one concrete project and normalize the request identifier to
 * the authorized row's canonical billing identity. The generic denial
 * keeps existence undisclosed. Caller releases nothing: the access
 * connection is released here since fetchers use the pool.
 */
async function authorizeProject(
	request: Request,
	projectId: number
): Promise<{ projectId: number } | { response: Response }> {
	const access = await requireProjectAccess(request, projectId, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access;
	const canonical = canonicalProjectId(access.project);
	releaseAccessDb(access);
	if (canonical === null) {
		return { response: projectAccessDeniedResponse() };
	}
	return { projectId: canonical };
}

/**
 * Ids of projects the actor may open, in one batched read (the
 * projects/list pattern): one project-team query, one lead-policy read,
 * rights resolved in memory — never per-project queries. Fails closed.
 */
async function readableProjectIds(user: ProjectRightsUser): Promise<number[]> {
	let db: ScopeDb | undefined;
	try {
		db = (await dbConnect()) as ScopeDb;
		const [rows] = (await db.execute(
			'SELECT project_id, project_team FROM projects WHERE isDelete = 0 AND project_id IS NOT NULL'
		)) as [Array<Record<string, unknown>>, unknown];
		const leadPolicy = await loadLeadPolicy(db);
		const ids: number[] = [];
		for (const row of rows ?? []) {
			if (!resolveProjectRights({ user, project: row, leadPolicy }).canOpen) {
				continue;
			}
			const id = canonicalProjectId(row);
			if (id !== null) ids.push(id);
		}
		return ids;
	} catch (error) {
		console.warn('Manhours billing project scope failed:', error);
		return [];
	} finally {
		releaseAccessDb({ ownsDb: Boolean(db), db });
	}
}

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
		const hasPayrollPermission = hasPermission(
			user,
			RESOURCES.PAYROLL,
			PERMISSIONS.READ
		);

		if (
			!isSuperAdmin &&
			!((hasReportsPermission || hasFieldPermission) && hasPayrollPermission)
		) {
			return NextResponse.json(
				{
					success: false,
					error:
						'You do not have permission to view the manhours billing report',
				},
				{ status: 403 }
			);
		}

		const url = new URL(request.url);
		const projectIdParam = url.searchParams.get('project_id');
		const month = url.searchParams.get('month');
		const view = url.searchParams.get('view') || 'monthly';
		const fyParam =
			url.searchParams.get('fy') || url.searchParams.get('fy_year');

		// Meta-only request when neither full monthly params nor annual params are provided
		if (!projectIdParam || (view !== 'annual' && !month && !fyParam)) {
			const meta = isSuperAdmin
				? await fetchBillingMeta()
				: await fetchBillingMeta(
						await readableProjectIds(user as ProjectRightsUser)
					);
			return NextResponse.json({ success: true, meta });
		}

		const projectId = Number(projectIdParam);
		if (!Number.isInteger(projectId) || projectId <= 0) {
			return NextResponse.json(
				{ success: false, error: 'Invalid project_id' },
				{ status: 400 }
			);
		}

		if (view === 'annual' || (!month && fyParam)) {
			const fyYear = fyParam ? Number(fyParam) : getFinancialYear();
			if (!Number.isInteger(fyYear) || fyYear < 2000 || fyYear > 2100) {
				return NextResponse.json(
					{ success: false, error: 'Invalid financial year (expected YYYY)' },
					{ status: 400 }
				);
			}
			let scopedProjectId = projectId;
			if (!isSuperAdmin) {
				const auth = await authorizeProject(request, projectId);
				if ('response' in auth) return auth.response;
				scopedProjectId = auth.projectId;
			}
			const data = await fetchAnnualBillingData(scopedProjectId, fyYear);
			if (!data) {
				return NextResponse.json(
					{ success: false, error: 'Project not found' },
					{ status: 404 }
				);
			}
			return NextResponse.json({ success: true, data, view: 'annual' });
		}

		if (!month || !/^\d{4}-\d{2}$/.test(month)) {
			return NextResponse.json(
				{ success: false, error: 'Invalid month (expected YYYY-MM)' },
				{ status: 400 }
			);
		}

		let scopedProjectId = projectId;
		if (!isSuperAdmin) {
			const auth = await authorizeProject(request, projectId);
			if ('response' in auth) return auth.response;
			scopedProjectId = auth.projectId;
		}
		const data = await fetchBillingData(scopedProjectId, month);
		if (!data) {
			return NextResponse.json(
				{ success: false, error: 'Project not found' },
				{ status: 404 }
			);
		}
		return NextResponse.json({ success: true, data, view: 'monthly' });
	} catch (error: unknown) {
		console.error('Manhours billing report error:', error);
		return NextResponse.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to load report',
			},
			{ status: 500 }
		);
	}
}
