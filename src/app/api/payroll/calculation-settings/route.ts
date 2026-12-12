import {
	listPayrollCalculationSettings,
	PayrollCalculationSettingsError,
	payrollCalculationSettingsCommandSchema,
	recordPayrollCalculationSettings,
} from '@/server/payroll/calculation-settings';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { withDb } from '@/utils/database';
import { getPermissionsFor } from '@/utils/permissions';

function failure(status: number, error: string, code?: string) {
	return Response.json(
		{ success: false, error, ...(code ? { code } : {}) },
		{ status }
	);
}

function unexpected(error: unknown) {
	if (error instanceof PayrollCalculationSettingsError)
		return failure(error.status, error.message, error.code);
	console.error(
		'Payroll calculation settings request failed',
		error instanceof Error ? error.name : 'Unknown error'
	);
	return failure(
		500,
		'Payroll calculation settings are unavailable. Try again.'
	);
}

export async function GET(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	try {
		const settings = await withDb((db) => listPayrollCalculationSettings(db));
		const canUpdate = getPermissionsFor(auth.user, RESOURCES.PAYROLL).includes(
			PERMISSIONS.UPDATE
		);
		return Response.json({ success: true, data: { settings, canUpdate } });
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
	const command = payrollCalculationSettingsCommandSchema.safeParse(body);
	if (!command.success) return failure(400, command.error.issues[0].message);

	try {
		// The command owns the named lock and transaction; the route only
		// supplies the pooled connection, the validated input, and the actor.
		const recorded = await withDb((db) =>
			recordPayrollCalculationSettings(db, command.data, actorId)
		);
		return Response.json({ success: true, data: recorded });
	} catch (error) {
		return unexpected(error);
	}
}
