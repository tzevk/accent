/**
 * GET|POST /api/projects/[id]/deputation-receipt
 *
 * Full client payment receipt for one project/work month (#522, ADR 0041).
 * Finance records that the client paid in full, with the receipt date and
 * reference; the receipt makes matching finalized deputation slips eligible
 * for the separate HR payout (its own endpoint). Recording a receipt never
 * marks an employee payment paid and never changes a billing amount.
 * Partial receipt is out of scope: there is deliberately no amount field —
 * an amount or partial marker in the body is an unknown field, not a
 * proportional payout.
 *
 * Authorization (exactly the billing close gate):
 * - reads need the `project_manhours` section read right, or the project
 *   invoice financial area (Finance), mirroring deputation-billing reads;
 * - recording needs Finance (`invoices:update` plus the project invoice
 *   financial area) — section edit/read alone cannot record a receipt.
 * Both reuse `requireProjectAccess`, so unknown, out-of-scope and deleted
 * projects share the single generic denial body.
 *
 * - `GET ?month=YYYY-MM` returns
 *   `{ month, receipt_date, reference, project_id, recorded_by,
 *   recorded_at, close_id, permissions: { record } }`. With no receipt
 *   recorded yet the date/reference/recorded fields are `null` (missing is
 *   never shown as a fabricated value); a month that was never closed
 *   reads the same way.
 * - `POST { month, receipt_date, reference }` records the full receipt.
 *   `receipt_date` must be a full real `YYYY-MM-DD` calendar date and
 *   `reference` a non-empty string — both validated before any
 *   transaction begins. The settlement core additionally requires a
 *   closed billing statement for the exact project/month (409
 *   `billing_not_closed`). An exact retry (same date and reference)
 *   returns the original record with its original `recorded_by` /
 *   `recorded_at`; a different date or reference is 409
 *   `receipt_conflict` and writes nothing.
 *
 * Writes run in one transaction on the access connection at the
 * salary-write isolation, mirroring the billing close route:
 * `recordClientPaymentReceipt` locks the payroll-run row, then the
 * project row, inside the caller-opened transaction and appends only.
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
import { DeputationBillingError } from '@/server/deputation-billing';
import {
	DeputationSettlementError,
	readClientPaymentReceipt,
	recordClientPaymentReceipt,
	type ClientPaymentReceipt,
	type DeputationSettlementExecutor,
} from '@/server/deputation-settlement';

type RouteDb = ProjectAccessOk['db'] & {
	beginTransaction?: () => Promise<void>;
	commit?: () => Promise<void>;
	rollback?: () => Promise<void>;
	query?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
};

const ALLOWED_FIELDS = ['month', 'receipt_date', 'reference'] as const;

const RECEIPT_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function failure(status: number, error: string, code?: string): Response {
	return Response.json(
		code ? { success: false, error, code } : { success: false, error },
		{ status }
	);
}

function badRequest(error: string, code = 'invalid_input'): Response {
	return failure(400, error, code);
}

/** Canonical numeric projects row key, mirroring the billing route's choice. */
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

function canReadReceipt(rights: Rights): boolean {
	return rights.sections.project_manhours.read || rights.financialAreas.invoice;
}

function canRecordReceipt(user: Actor, rights: Rights): boolean {
	return isFinanceBillingActor(user, rights);
}

/**
 * A full real calendar date, `YYYY-MM-DD` only — a month (`YYYY-MM`) or an
 * impossible day (`2026-02-30`) is not a receipt date. The settlement core
 * re-validates the same rule inside the transaction.
 */
function parseReceiptDate(input: unknown): string | null {
	if (typeof input !== 'string') return null;
	const match = RECEIPT_DATE_PATTERN.exec(input.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1) {
		return null;
	}
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	return `${match[1]}-${match[2]}-${match[3]}`;
}

function receiptData(
	receipt: ClientPaymentReceipt | null,
	month: string,
	projectId: number,
	record: boolean
): Record<string, unknown> {
	if (receipt) return { ...receipt, permissions: { record } };
	return {
		project_id: projectId,
		month,
		receipt_date: null,
		reference: null,
		recorded_by: null,
		recorded_at: null,
		close_id: null,
		permissions: { record },
	};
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
		if (!canReadReceipt(rights)) {
			return projectAccessDeniedResponse();
		}
		const key = projectKey(project);
		if (!key) return projectAccessDeniedResponse();

		const monthParam = new URL(request.url).searchParams.get('month');
		const parsed = parseClientDeploymentMonth(monthParam ?? '');
		if (!parsed) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}

		const receipt = await readClientPaymentReceipt(
			db as unknown as DeputationSettlementExecutor,
			{ projectId: key.value, month: parsed.key }
		);
		return Response.json({
			success: true,
			data: receiptData(
				receipt,
				parsed.key,
				key.value,
				canRecordReceipt(user, rights)
			),
		});
	} catch (error) {
		// The settlement core locks through the billing project-row lock,
		// whose 404 surfaces as DeputationBillingError; map both typed errors.
		if (
			error instanceof DeputationSettlementError ||
			error instanceof DeputationBillingError
		) {
			return failure(error.status, error.message, error.code);
		}
		console.error('Deputation receipt load error:', error);
		return failure(500, 'Failed to load deputation receipt');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in deputation receipt route:',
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
				return badRequest('A deputation receipt is required');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return badRequest('A deputation receipt is required');
		}

		// Full receipt only: any amount, partial marker or other extra field
		// is refused below rather than read as a proportional payout.
		const unknownField = Object.keys(body).find(
			(field) => !(ALLOWED_FIELDS as readonly string[]).includes(field)
		);
		if (unknownField) {
			return badRequest(
				`Field "${unknownField}" is not part of a full deputation receipt`,
				'unknown_field'
			);
		}

		// Recording is Finance-only, exactly like the billing close.
		if (!canRecordReceipt(user, rights)) {
			return projectAccessDeniedResponse();
		}

		const actorUserId = positiveInteger(user.id);
		if (!actorUserId) return failure(401, 'Unauthorized', 'unauthorized');

		// Validate and normalize the whole receipt before any transaction.
		const month = parseClientDeploymentMonth(body.month);
		if (!month) {
			return badRequest('month must be a YYYY-MM month', 'invalid_month');
		}
		const receiptDate = parseReceiptDate(body.receipt_date);
		if (!receiptDate) {
			return badRequest(
				'receipt_date must be a full YYYY-MM-DD date',
				'invalid_receipt_date'
			);
		}
		const reference =
			typeof body.reference === 'string' ? body.reference.trim() : '';
		if (!reference || reference.length > 255) {
			return badRequest(
				'reference is required and must be at most 255 characters',
				'invalid_reference'
			);
		}

		if (
			!routeDb.query ||
			!routeDb.beginTransaction ||
			!routeDb.commit ||
			!routeDb.rollback
		) {
			throw new Error('The project connection cannot start a transaction');
		}

		const executor = routeDb as unknown as DeputationSettlementExecutor;
		await beginSalaryWriteTransaction(
			routeDb as unknown as SalaryWriteTransactionDb
		);
		let committed = false;
		try {
			const receipt = await recordClientPaymentReceipt(executor, {
				projectId: key.value,
				month: month.key,
				receiptDate,
				reference,
				actorId: actorUserId,
				projectKeyColumn: key.column,
			});
			await routeDb.commit();
			committed = true;
			return Response.json({
				success: true,
				data: receiptData(receipt, month.key, key.value, true),
			});
		} catch (error) {
			if (!committed) {
				try {
					await routeDb.rollback();
				} catch (rollbackError) {
					console.error('Deputation receipt rollback failed:', rollbackError);
				}
			}
			if (
				error instanceof DeputationSettlementError ||
				error instanceof DeputationBillingError
			) {
				return failure(error.status, error.message, error.code);
			}
			throw error;
		}
	} catch (error) {
		console.error('Deputation receipt update error:', error);
		return failure(500, 'Failed to record deputation receipt');
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in deputation receipt route:',
					error
				);
			}
		}
	}
}
