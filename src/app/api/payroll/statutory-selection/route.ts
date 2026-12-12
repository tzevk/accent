import { PINNED_INDIA_TAX_SLABS } from '@/server/payroll/india-income-tax';
import {
	listPayrollStatutorySelections,
	PayrollStatutorySelectionError,
	payrollStatutorySelectionCommandSchema,
	recordPayrollStatutorySelection,
} from '@/server/payroll/statutory-selection';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { withDb, withTransaction } from '@/utils/database';
import { getPermissionsFor } from '@/utils/permissions';

/**
 * Reviewed statutory tax selection entry surface (#501, ADR-0040).
 *
 * `GET` (payroll:read) lists the stored effective-dated selections through
 * the SELECT-only list reader, optionally filtered by the caller's explicit
 * `company_key`, and reports `canUpdate` for the operator panel. The pinned
 * tax slab names travel with the list so the panel offers only slabs the
 * strict command schema accepts; no slab is chosen for the operator.
 * Stored terms are passed through for display — presence in this list is
 * not readiness: the resolver still blocks absent, ambiguous, unreviewed,
 * or invalid evidence at calculation time, and nothing here activates the
 * new calculation, creates a Payroll Run, or touches the legacy
 * `employee_salary_profile` table.
 *
 * `POST` (payroll:update, session actor) records one explicit reviewed
 * selection through the strict command schema. The session actor is
 * authoritative; no client-supplied actor or reviewed-by field is accepted.
 * The writer takes no transaction of its own, so this route supplies it:
 * one READ COMMITTED transaction (the salary-write isolation the writer's
 * company-row `FOR UPDATE` lock semantics require), committed on success
 * and rolled back on any refusal.
 */

function failure(status: number, error: string, code?: string) {
	return Response.json(
		{ success: false, error, ...(code ? { code } : {}) },
		{ status }
	);
}

function unexpected(error: unknown) {
	if (error instanceof PayrollStatutorySelectionError)
		return failure(error.status, error.message, error.code);
	console.error(
		'Payroll statutory selection request failed',
		error instanceof Error ? error.name : 'Unknown error'
	);
	return failure(
		500,
		'Payroll statutory selections are unavailable. Try again.'
	);
}

export async function GET(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	const companyRaw = (
		new URL(request.url).searchParams.get('company_key') ?? ''
	).trim();
	if (companyRaw.length > 100)
		return failure(400, 'Enter the company identity exactly as resolved');

	try {
		const selections = await withDb((db) =>
			listPayrollStatutorySelections(db, companyRaw === '' ? null : companyRaw)
		);
		const canUpdate = getPermissionsFor(auth.user, RESOURCES.PAYROLL).includes(
			PERMISSIONS.UPDATE
		);
		return Response.json({
			success: true,
			data: {
				selections,
				canUpdate,
				taxSlabNames: Object.keys(PINNED_INDIA_TAX_SLABS),
			},
		});
	} catch (error) {
		return unexpected(error);
	}
}

export async function POST(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (auth instanceof Response) return auth;

	const actorId = Number(auth.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0)
		return failure(401, 'Unauthorized');

	const body: unknown = await request.json().catch(() => null);
	const command = payrollStatutorySelectionCommandSchema.safeParse(body);
	if (!command.success) return failure(400, command.error.issues[0].message);

	try {
		// The writer owns the command validation outcomes and the company-row
		// locks; the caller owns this transaction (READ COMMITTED) and actor.
		const recorded = await withTransaction(
			(db) => recordPayrollStatutorySelection(db, command.data, actorId),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return Response.json({ success: true, data: recorded });
	} catch (error) {
		return unexpected(error);
	}
}
