import { agreementIdSchema } from '@/lib/payroll-agreement';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import {
	PayrollAgreementError,
	payrollAgreementCommandSchema,
	readPayrollAgreements,
	runPayrollAgreementCommand,
} from '@/server/payroll-agreements';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { withDb, withTransaction } from '@/utils/database';
import { getPermissionsFor } from '@/utils/permissions';

function failure(status: number, error: string) {
	return Response.json({ success: false, error }, { status });
}

function unexpected(error: unknown, employeeId: number) {
	if (error instanceof PayrollAgreementError)
		return failure(error.status, error.message);
	console.error(
		'Payroll agreement request failed for Employee',
		employeeId,
		error instanceof Error ? error.name : 'Unknown error'
	);
	return failure(500, 'Payroll agreements are unavailable. Try again.');
}

export async function GET(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	const id = new URL(request.url).searchParams.get('employee_id') ?? '';
	const employeeId = agreementIdSchema.safeParse(
		/^\d+$/.test(id) ? Number(id) : null
	);
	if (!employeeId.success) return failure(400, 'Choose a valid Employee.');

	try {
		const agreements = await withDb((db) =>
			readPayrollAgreements(db, employeeId.data)
		);
		const canUpdate = getPermissionsFor(auth.user, RESOURCES.PAYROLL).includes(
			PERMISSIONS.UPDATE
		);
		return Response.json({ success: true, data: { agreements, canUpdate } });
	} catch (error) {
		return unexpected(error, employeeId.data);
	}
}

export async function POST(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (auth instanceof Response) return auth;
	const actor = agreementIdSchema.safeParse(Number(auth.user?.id));
	if (!actor.success) return failure(401, 'Unauthorized');

	const body: unknown = await request.json().catch(() => null);
	const command = payrollAgreementCommandSchema.safeParse(body);
	if (!command.success) return failure(400, command.error.issues[0].message);

	try {
		const result = await withTransaction(
			(db) => runPayrollAgreementCommand(db, command.data, actor.data),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return Response.json({ success: true, data: result });
	} catch (error) {
		return unexpected(error, command.data.employeeId);
	}
}
