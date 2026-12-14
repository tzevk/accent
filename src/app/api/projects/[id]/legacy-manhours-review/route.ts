/**
 * GET|POST /api/projects/[id]/legacy-manhours-review
 *
 * Review of the original stored Project Manhours rows for one project
 * (#523, ADR 0041) and their adoption into open work months. The legacy
 * `project_manhours_list` column is never written here; an `open`
 * adoption seeds the canonical Client Deployment, Client-Confirmed Hours
 * report and dated Client Billing Rate on the same transaction (see
 * `src/server/legacy-manhour-adoption.ts`), while
 * `reconciliation_only` records the decision without seeding. Amounts and
 * hours always come from the stored rows server-side — the request
 * carries only the source-row token, the confirmed employee/month and
 * evidence reference.
 *
 * Authorization (HR/Finance review):
 * - reads need the `project_manhours` section read right, or the project
 *   invoice financial area (Finance);
 * - recording a review (`open` or `reconciliation_only`) needs HR
 *   authority (`payroll:update`, the same grant that confirms client
 *   reports) or Finance (`invoices:update` plus the invoice financial
 *   area);
 * - the legacy wage and the dated Salary Profile wage evidence keys exist
 *   only for actors with `payroll:read`; other readers receive rows
 *   without those keys at all. The stored wage is display/link evidence
 *   for the Salary Profile only — it never overrides dated Salary Profile
 *   terms and is never written back to the project.
 *
 * GET requires `?month=YYYY-MM`, the candidate explicit work month:
 * annual legacy rows match by month-of-year (their stored keys carry no
 * year) and dated grouped entries by exact month. POST bodies are
 * `{ legacy_row_id, employee_id, month, disposition, evidence_reference }`
 * with `disposition` `'open' | 'reconciliation_only'`. Open adoptions
 * into a payroll-finalized/paid or billing-closed month are refused;
 * those months record as reconciliation-only. Repeating an identical
 * POST returns the original adoption (`already_adopted: true`).
 *
 * All input validation completes before the transaction begins. Writes
 * run in one transaction on the access connection at the salary-write
 * isolation and follow the shared lock ordering in
 * `src/server/legacy-manhour-adoption.ts`.
 */

import {
	loadLeadPolicy,
	projectAccessDeniedResponse,
	requireProjectAccess,
	type ProjectAccessOk,
} from '@/lib/project-rights';
import { PERMISSIONS, RESOURCES, checkPermission } from '@/utils/permissions';
import {
	beginSalaryWriteTransaction,
	type SalaryWriteTransactionDb,
} from '@/lib/salary-write-isolation';
import {
	ClientDeploymentError,
	parseClientDeploymentMonth,
} from '@/server/client-deployments';
import { DeputationBillingError } from '@/server/deputation-billing';
import {
	adoptLegacyManhour,
	LegacyManhourAdoptionError,
	listLegacyManhourReviews,
	type LegacyManhourAdoptionExecutor,
	type LegacyManhourDisposition,
} from '@/server/legacy-manhour-adoption';

type RouteDb = ProjectAccessOk['db'] & {
	beginTransaction?: () => Promise<void>;
	commit?: () => Promise<void>;
	rollback?: () => Promise<void>;
	query?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
};

const ALLOWED_FIELDS = [
	'legacy_row_id',
	'employee_id',
	'month',
	'disposition',
	'evidence_reference',
] as const;

function failure(status: number, error: string, code?: string): Response {
	return Response.json(
		code ? { success: false, error, code } : { success: false, error },
		{ status }
	);
}

function badRequest(error: string, code = 'invalid_input'): Response {
	return failure(400, error, code);
}

/** Canonical numeric projects row key, mirroring the team route's choice. */
function projectKey(
	project: Record<string, unknown>
): { column: 'id' | 'project_id'; value: number } | null {
	const column =
		project.id !== undefined && project.id !== null ? 'id' : 'project_id';
	const value = Number(project[column]);
	if (!Number.isInteger(value) || value <= 0) return null;
	return { column, value };
}

function positiveInteger(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isInteger(value) && value > 0 ? value : null;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const num = Number(value);
		return Number.isInteger(num) && num > 0 ? num : null;
	}
	return null;
}

type Rights = ProjectAccessOk['rights'];
type Actor = ProjectAccessOk['user'];

/** Finance authority: invoice update grant plus the project financial area. */
function isFinanceReviewActor(user: Actor, rights: Rights): boolean {
	return (
		rights.financialAreas.invoice &&
		checkPermission(user, RESOURCES.INVOICES, PERMISSIONS.UPDATE)
	);
}

function canReadReviews(rights: Rights): boolean {
	return rights.sections.project_manhours.read || rights.financialAreas.invoice;
}

/** HR (`payroll:update`) or Finance may record a review decision. */
function canReview(user: Actor, rights: Rights): boolean {
	return (
		checkPermission(user, RESOURCES.PAYROLL, PERMISSIONS.UPDATE) ||
		isFinanceReviewActor(user, rights)
	);
}

/** Wage evidence travels only behind payroll:read. */
function canViewWage(user: Actor): boolean {
	return checkPermission(user, RESOURCES.PAYROLL, PERMISSIONS.READ);
}

export async function GET(
	request: Request,
	context: { params: Promise<{ id: string }> }
) {
	const { id } = await context.params;
	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;

	const { user, project, rights, db, ownsDb } = access;
	try {
		if (!canReadReviews(rights)) {
			return projectAccessDeniedResponse();
		}
		const key = projectKey(project);
		if (!key) return projectAccessDeniedResponse();

		const monthParam = new URL(request.url).searchParams.get('month');
		const parsed = parseClientDeploymentMonth(monthParam ?? '');
		if (!parsed) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}

		const { rows } = await listLegacyManhourReviews(
			db as unknown as LegacyManhourAdoptionExecutor,
			{
				projectId: key.value,
				projectKeyColumn: key.column,
				month: parsed.key,
				includeWage: canViewWage(user),
			}
		);
		return Response.json({
			success: true,
			data: {
				month: parsed.key,
				can_review: canReview(user, rights),
				can_view_wage: canViewWage(user),
				rows,
			},
		});
	} catch (error) {
		console.error('Legacy manhours review load error:', error);
		if (error instanceof LegacyManhourAdoptionError) {
			return failure(error.status, error.message, error.code);
		}
		return failure(500, 'Failed to load legacy manhours review');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in legacy manhours review route:',
					error
				);
			}
		}
	}
}

export async function POST(
	request: Request,
	context: { params: Promise<{ id: string }> }
) {
	const { id } = await context.params;
	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;

	const { user, project, rights, db, ownsDb } = access;
	const routeDb = db as RouteDb;
	try {
		const key = projectKey(project);
		if (!key) return projectAccessDeniedResponse();

		let body: Record<string, unknown>;
		try {
			const parsed = await request.json();
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return badRequest('A legacy manhour review decision is required');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return badRequest('A legacy manhour review decision is required');
		}

		const unknownField = Object.keys(body).find(
			(field) => !(ALLOWED_FIELDS as readonly string[]).includes(field)
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a legacy manhour review`,
				'unknown_field'
			);
		}

		// Recording a review is HR (payroll:update) or Finance authority.
		if (!canReview(user, rights)) {
			return projectAccessDeniedResponse();
		}

		const actorUserId = positiveInteger(user.id);
		if (!actorUserId) return failure(401, 'Unauthorized', 'unauthorized');

		// Validate and normalize the whole decision before any transaction.
		// Hours and rates are never accepted here: the server re-reads the
		// stored legacy values under lock.
		const legacyRowId =
			typeof body.legacy_row_id === 'string' ? body.legacy_row_id.trim() : '';
		if (!legacyRowId) {
			return badRequest('legacy_row_id must be a non-empty identifier');
		}
		const employeeId = positiveInteger(body.employee_id);
		if (!employeeId) {
			return badRequest('employee_id must be a positive integer');
		}
		const month = parseClientDeploymentMonth(body.month);
		if (!month) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}
		if (
			body.disposition !== 'open' &&
			body.disposition !== 'reconciliation_only'
		) {
			return badRequest(
				'disposition must be open or reconciliation_only',
				'invalid_disposition'
			);
		}
		const disposition = body.disposition as LegacyManhourDisposition;
		const evidenceReference =
			typeof body.evidence_reference === 'string'
				? body.evidence_reference.trim()
				: '';
		if (!evidenceReference) {
			return badRequest('evidence_reference must be a non-empty reference');
		}

		if (
			!routeDb.query ||
			!routeDb.beginTransaction ||
			!routeDb.commit ||
			!routeDb.rollback
		) {
			throw new Error('The project connection cannot start a transaction');
		}

		const executor = routeDb as unknown as LegacyManhourAdoptionExecutor;
		await beginSalaryWriteTransaction(
			routeDb as unknown as SalaryWriteTransactionDb
		);
		let committed = false;
		try {
			const data = await adoptLegacyManhour(executor, {
				projectId: key.value,
				projectKeyColumn: key.column,
				legacyRowId,
				employeeId,
				month: month.key,
				disposition,
				evidenceReference,
				actorUserId,
			});

			await routeDb.commit();
			committed = true;
			return Response.json({ success: true, data });
		} catch (error) {
			if (!committed) {
				try {
					await routeDb.rollback();
				} catch (rollbackError) {
					console.error(
						'Legacy manhours review rollback failed:',
						rollbackError
					);
				}
			}
			if (
				error instanceof LegacyManhourAdoptionError ||
				error instanceof ClientDeploymentError ||
				error instanceof DeputationBillingError
			) {
				return failure(error.status, error.message, error.code);
			}
			throw error;
		}
	} catch (error) {
		console.error('Legacy manhours review update error:', error);
		return failure(500, 'Failed to record legacy manhour review');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in legacy manhours review route:',
					error
				);
			}
		}
	}
}
