/**
 * GET|POST /api/projects/[id]/deputation-billing
 *
 * Deputation Billing for one project (#521, ADR 0041): dated Client Billing
 * Rates per deployment and the independent project/work-month billing
 * close. Closing freezes hours, rates and amounts and never creates an
 * invoice. A missing rate or missing/unconfirmed hours block the close and
 * are shown as unavailable (`null`), never zero; an explicit zero rate or
 * zero hours are valid recorded values.
 *
 * Authorization:
 * - reads need the `project_manhours` section read right, or the project
 *   invoice financial area (Finance);
 * - rate entry needs the `project_manhours` section edit right, or Finance
 *   (`invoices:update` plus the invoice financial area);
 * - closing needs Finance (`invoices:update` plus the invoice financial
 *   area) — section edit alone cannot close;
 * - wage, employee cost and margin keys exist only for actors with
 *   `payroll:read`; every other reader receives rows without those keys.
 *
 * POST bodies are one named operation:
 * - `{ operation: 'set_rate', deployment_id, effective_month, rate }`
 * - `{ operation: 'close', month }`
 *
 * All input validation completes before the transaction begins. Writes run
 * in one transaction on the access connection at the salary-write isolation
 * and follow the lock ordering in `src/server/deputation-billing.ts`:
 * payroll run row, project row, employees ascending, deployments, reports,
 * then rates/close.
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
import { parseClientDeploymentMonth } from '@/server/client-deployments';
import {
	closeDeputationBilling,
	DeputationBillingError,
	normalizeClientRate,
	readDeputationBilling,
	setClientBillingRate,
	type DeputationBillingExecutor,
} from '@/server/deputation-billing';

type RouteDb = ProjectAccessOk['db'] & {
	beginTransaction?: () => Promise<void>;
	commit?: () => Promise<void>;
	rollback?: () => Promise<void>;
	query?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
};

const OPERATIONS = ['set_rate', 'close'] as const;
type DeputationBillingOperation = (typeof OPERATIONS)[number];

const ALLOWED_FIELDS: Record<DeputationBillingOperation, readonly string[]> = {
	set_rate: ['operation', 'deployment_id', 'effective_month', 'rate'],
	close: ['operation', 'month'],
};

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
function isFinanceBillingActor(user: Actor, rights: Rights): boolean {
	return (
		rights.financialAreas.invoice &&
		checkPermission(user, RESOURCES.INVOICES, PERMISSIONS.UPDATE)
	);
}

function canReadBilling(rights: Rights): boolean {
	return rights.sections.project_manhours.read || rights.financialAreas.invoice;
}

function canEditRates(user: Actor, rights: Rights): boolean {
	return (
		rights.sections.project_manhours.edit || isFinanceBillingActor(user, rights)
	);
}

function canCloseBilling(user: Actor, rights: Rights): boolean {
	return isFinanceBillingActor(user, rights);
}

/** Wage, employee cost and margin travel only behind payroll:read. */
function canViewPrivileged(user: Actor): boolean {
	return checkPermission(user, RESOURCES.PAYROLL, PERMISSIONS.READ);
}

type PreparedOperation =
	| {
			kind: 'set_rate';
			deploymentId: number;
			effectiveMonth: string;
			rate: string;
	  }
	| { kind: 'close'; month: string };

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
		if (!canReadBilling(rights)) {
			return projectAccessDeniedResponse();
		}
		const key = projectKey(project);
		if (!key) return projectAccessDeniedResponse();

		const monthParam = new URL(request.url).searchParams.get('month');
		const parsed = parseClientDeploymentMonth(monthParam ?? '');
		if (!parsed) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}

		const statement = await readDeputationBilling(
			db as unknown as DeputationBillingExecutor,
			{
				projectId: key.value,
				month: parsed.key,
				includePrivileged: canViewPrivileged(user),
			}
		);
		return Response.json({
			success: true,
			data: {
				...statement,
				permissions: {
					edit_rates: canEditRates(user, rights),
					close: canCloseBilling(user, rights),
				},
			},
		});
	} catch (error) {
		console.error('Deputation billing load error:', error);
		return failure(500, 'Failed to load deputation billing');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in deputation billing route:',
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
				return badRequest('A deputation billing operation is required');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return badRequest('A deputation billing operation is required');
		}

		const operation = body.operation;
		if (
			typeof operation !== 'string' ||
			!(OPERATIONS as readonly string[]).includes(operation)
		) {
			return badRequest('A valid deputation billing operation is required');
		}
		const namedOperation = operation as DeputationBillingOperation;

		const unknownField = Object.keys(body).find(
			(field) => !ALLOWED_FIELDS[namedOperation].includes(field)
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a ${namedOperation} operation`,
				'unknown_field'
			);
		}

		// Rate entry is section-edit or Finance authority; closing is
		// Finance-only. Both reuse the single generic denial body.
		if (namedOperation === 'close') {
			if (!canCloseBilling(user, rights)) {
				return projectAccessDeniedResponse();
			}
		} else if (!canEditRates(user, rights)) {
			return projectAccessDeniedResponse();
		}

		const actorUserId = positiveInteger(user.id);
		if (!actorUserId) return failure(401, 'Unauthorized', 'unauthorized');

		// Validate and normalize the whole operation before any transaction.
		let prepared: PreparedOperation;
		if (namedOperation === 'set_rate') {
			const deploymentId = positiveInteger(body.deployment_id);
			if (!deploymentId) {
				return badRequest('deployment_id must be a positive integer');
			}
			const effective = parseClientDeploymentMonth(body.effective_month);
			if (!effective) {
				return badRequest(
					'effective_month must be a YYYY-MM month',
					'invalid_month'
				);
			}
			const rateText = normalizeClientRate(body.rate);
			if (!('rate' in body) || rateText === null) {
				return badRequest(
					'rate must be an explicit amount of 0 or more',
					'invalid_rate'
				);
			}
			prepared = {
				kind: 'set_rate',
				deploymentId,
				effectiveMonth: effective.key,
				rate: rateText,
			};
		} else {
			const month = parseClientDeploymentMonth(body.month);
			if (!month) {
				return badRequest('month must be a YYYY-MM month', 'invalid_month');
			}
			prepared = { kind: 'close', month: month.key };
		}

		if (
			!routeDb.query ||
			!routeDb.beginTransaction ||
			!routeDb.commit ||
			!routeDb.rollback
		) {
			throw new Error('The project connection cannot start a transaction');
		}

		const executor = routeDb as unknown as DeputationBillingExecutor;
		const includePrivileged = canViewPrivileged(user);
		await beginSalaryWriteTransaction(
			routeDb as unknown as SalaryWriteTransactionDb
		);
		let committed = false;
		try {
			let data: Record<string, unknown>;
			if (prepared.kind === 'set_rate') {
				const rate = await setClientBillingRate(executor, {
					projectId: key.value,
					projectKeyColumn: key.column,
					deploymentId: prepared.deploymentId,
					effectiveMonth: prepared.effectiveMonth,
					rate: prepared.rate,
					actorUserId,
				});
				const statement = await readDeputationBilling(executor, {
					projectId: key.value,
					month: prepared.effectiveMonth,
					includePrivileged,
				});
				data = {
					operation: prepared.kind,
					deployment_id: rate.deployment_id,
					effective_month: rate.effective_month,
					rate: rate.rate,
					...statement,
					permissions: {
						edit_rates: canEditRates(user, rights),
						close: canCloseBilling(user, rights),
					},
				};
			} else {
				const statement = await closeDeputationBilling(executor, {
					projectId: key.value,
					projectKeyColumn: key.column,
					month: prepared.month,
					actorUserId,
					includePrivileged,
				});
				data = {
					operation: prepared.kind,
					...statement,
					permissions: {
						edit_rates: canEditRates(user, rights),
						close: canCloseBilling(user, rights),
					},
				};
			}

			await routeDb.commit();
			committed = true;
			return Response.json({ success: true, data });
		} catch (error) {
			if (!committed) {
				try {
					await routeDb.rollback();
				} catch (rollbackError) {
					console.error('Deputation billing rollback failed:', rollbackError);
				}
			}
			if (error instanceof DeputationBillingError) {
				return failure(error.status, error.message, error.code);
			}
			throw error;
		}
	} catch (error) {
		console.error('Deputation billing update error:', error);
		return failure(500, 'Failed to update deputation billing');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in deputation billing route:',
					error
				);
			}
		}
	}
}
