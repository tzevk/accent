/**
 * GET|POST /api/projects/[id]/client-deployments
 *
 * Client Deployments for one project (#519, ADR 0041): project staff create
 * deployments and record the client's monthly hours (including an explicit
 * zero); HR confirms each recorded report. A month inside a deployment with
 * no report stays visible as missing. The payload carries deployment and
 * report evidence only — never wages, employee cost, client rates or margin.
 *
 * Authorization:
 * - reads need the `project_manhours` section read right;
 * - creating a deployment and recording/editing hours need the
 *   `project_manhours` section edit right (project update authority);
 * - confirming a report needs the separate `payroll:update` permission,
 *   on top of project access. Project staff without it cannot confirm.
 *
 * POST bodies are one named operation:
 * - `{ operation: 'create_deployment', employee_id, start_month, end_month? }`
 * - `{ operation: 'record_hours', deployment_id, month, hours }`
 * - `{ operation: 'confirm_report', deployment_id, month, expected_revision? }`
 *
 * All input validation completes before the transaction begins. Writes then
 * run in one transaction on the access connection at the salary-write
 * isolation Generate/Finalize use (READ COMMITTED, so lock re-reads are
 * current reads), following the lock ordering documented in
 * `src/server/client-deployments.ts`: the month's Payroll Run row first
 * (refusing finalized/paid months), then employee, deployments, reports —
 * the order payroll finalization (#520) and billing close (#521) reuse.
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
	confirmClientDeploymentReport,
	createClientDeployment,
	listClientDeploymentsForProject,
	normalizeClientHours,
	parseClientDeploymentMonth,
	recordClientDeploymentHours,
	type ClientDeploymentExecutor,
} from '@/server/client-deployments';

type RouteDb = ProjectAccessOk['db'] & {
	beginTransaction?: () => Promise<void>;
	commit?: () => Promise<void>;
	rollback?: () => Promise<void>;
	query?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
};

const OPERATIONS = [
	'create_deployment',
	'record_hours',
	'confirm_report',
] as const;
type ClientDeploymentOperation = (typeof OPERATIONS)[number];

const ALLOWED_FIELDS: Record<ClientDeploymentOperation, readonly string[]> = {
	create_deployment: ['operation', 'employee_id', 'start_month', 'end_month'],
	record_hours: ['operation', 'deployment_id', 'month', 'hours'],
	confirm_report: ['operation', 'deployment_id', 'month', 'expected_revision'],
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

function canConfirmReports(user: ProjectAccessOk['user']): boolean {
	return checkPermission(user, RESOURCES.PAYROLL, PERMISSIONS.UPDATE);
}

type PreparedOperation =
	| {
			kind: 'create_deployment';
			employeeId: number;
			startMonth: string;
			endMonth: string | null;
	  }
	| {
			kind: 'record_hours';
			deploymentId: number;
			month: string;
			hours: unknown;
	  }
	| {
			kind: 'confirm_report';
			deploymentId: number;
			month: string;
			expectedRevision?: number;
	  };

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
		if (!rights.sections.project_manhours.read) {
			return projectAccessDeniedResponse();
		}
		const key = projectKey(project);
		if (!key) return projectAccessDeniedResponse();

		const { deployments } = await listClientDeploymentsForProject(
			db as unknown as ClientDeploymentExecutor,
			key.value
		);
		return Response.json({
			success: true,
			data: {
				deployments,
				can_edit: rights.sections.project_manhours.edit,
				can_confirm: canConfirmReports(user),
			},
		});
	} catch (error) {
		console.error('Client deployments list error:', error);
		return failure(500, 'Failed to load client deployments');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in client deployments route:',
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
				return badRequest('A client deployment operation is required');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return badRequest('A client deployment operation is required');
		}

		const operation = body.operation;
		if (
			typeof operation !== 'string' ||
			!(OPERATIONS as readonly string[]).includes(operation)
		) {
			return badRequest('A valid client deployment operation is required');
		}
		const namedOperation = operation as ClientDeploymentOperation;

		const unknownField = Object.keys(body).find(
			(field) => !ALLOWED_FIELDS[namedOperation].includes(field)
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a ${namedOperation} operation`,
				'unknown_field'
			);
		}

		// Entry authority is the project_manhours section edit right;
		// confirmation is the separate payroll update permission.
		if (namedOperation === 'confirm_report') {
			if (!canConfirmReports(user)) {
				return failure(
					403,
					'Forbidden: missing permission',
					'payroll_update_required'
				);
			}
		} else if (!rights.sections.project_manhours.edit) {
			return projectAccessDeniedResponse();
		}

		const actorUserId = positiveInteger(user.id);
		if (!actorUserId) return failure(401, 'Unauthorized', 'unauthorized');

		// Validate and normalize the whole operation before any transaction.
		let prepared: PreparedOperation;
		if (namedOperation === 'create_deployment') {
			const employeeId = positiveInteger(body.employee_id);
			if (!employeeId) {
				return badRequest('employee_id must be a positive integer');
			}
			const start = parseClientDeploymentMonth(body.start_month);
			if (!start) {
				return badRequest(
					'start_month must be a YYYY-MM month',
					'invalid_month'
				);
			}
			let endMonth: string | null = null;
			if (
				body.end_month !== undefined &&
				body.end_month !== null &&
				body.end_month !== ''
			) {
				const end = parseClientDeploymentMonth(body.end_month);
				if (!end) {
					return badRequest(
						'end_month must be a YYYY-MM month',
						'invalid_month'
					);
				}
				if (end.date < start.date) {
					return badRequest(
						'end_month must not be before start_month',
						'invalid_range'
					);
				}
				endMonth = end.key;
			}
			prepared = {
				kind: 'create_deployment',
				employeeId,
				startMonth: start.key,
				endMonth,
			};
		} else if (namedOperation === 'record_hours') {
			const deploymentId = positiveInteger(body.deployment_id);
			if (!deploymentId) {
				return badRequest('deployment_id must be a positive integer');
			}
			const month = parseClientDeploymentMonth(body.month);
			if (!month) {
				return badRequest('month must be a YYYY-MM month', 'invalid_month');
			}
			if (!('hours' in body) || normalizeClientHours(body.hours) === null) {
				return badRequest(
					'hours must be an explicit number from 0 to 744',
					'invalid_hours'
				);
			}
			prepared = {
				kind: 'record_hours',
				deploymentId,
				month: month.key,
				hours: body.hours,
			};
		} else {
			const deploymentId = positiveInteger(body.deployment_id);
			if (!deploymentId) {
				return badRequest('deployment_id must be a positive integer');
			}
			const month = parseClientDeploymentMonth(body.month);
			if (!month) {
				return badRequest('month must be a YYYY-MM month', 'invalid_month');
			}
			let expectedRevision: number | undefined;
			if (body.expected_revision !== undefined) {
				const parsedRevision = positiveInteger(body.expected_revision);
				if (!parsedRevision) {
					return badRequest('expected_revision must be a positive integer');
				}
				expectedRevision = parsedRevision;
			}
			prepared = {
				kind: 'confirm_report',
				deploymentId,
				month: month.key,
				expectedRevision,
			};
		}

		if (
			!routeDb.query ||
			!routeDb.beginTransaction ||
			!routeDb.commit ||
			!routeDb.rollback
		) {
			throw new Error('The project connection cannot start a transaction');
		}

		const executor = routeDb as unknown as ClientDeploymentExecutor;
		await beginSalaryWriteTransaction(
			routeDb as unknown as SalaryWriteTransactionDb
		);
		let committed = false;
		try {
			let data: Record<string, unknown>;
			if (prepared.kind === 'create_deployment') {
				const deployment = await createClientDeployment(executor, {
					employeeId: prepared.employeeId,
					projectId: key.value,
					projectKeyColumn: key.column,
					startMonth: prepared.startMonth,
					endMonth: prepared.endMonth,
					actorUserId,
				});
				data = { operation: prepared.kind, deployment };
			} else if (prepared.kind === 'record_hours') {
				const report = await recordClientDeploymentHours(executor, {
					deploymentId: prepared.deploymentId,
					expectedProjectId: key.value,
					projectKeyColumn: key.column,
					month: prepared.month,
					hours: prepared.hours,
					actorUserId,
				});
				data = { operation: prepared.kind, report };
			} else {
				const report = await confirmClientDeploymentReport(executor, {
					deploymentId: prepared.deploymentId,
					expectedProjectId: key.value,
					projectKeyColumn: key.column,
					month: prepared.month,
					actorUserId,
					expectedRevision: prepared.expectedRevision,
				});
				data = { operation: prepared.kind, report };
			}

			await routeDb.commit();
			committed = true;
			return Response.json({ success: true, data });
		} catch (error) {
			if (!committed) {
				try {
					await routeDb.rollback();
				} catch (rollbackError) {
					console.error('Client deployment rollback failed:', rollbackError);
				}
			}
			if (error instanceof ClientDeploymentError) {
				return failure(error.status, error.message, error.code);
			}
			throw error;
		}
	} catch (error) {
		console.error('Client deployment update error:', error);
		return failure(500, 'Failed to update client deployments');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in client deployments route:',
					error
				);
			}
		}
	}
}
