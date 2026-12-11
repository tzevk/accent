import {
	statutoryCompanyKeySchema,
	statutoryFiscalYearStartSchema,
	StatutoryPayrollEvidenceError,
	statutoryPayrollEvidenceCommandSchema,
	readStatutoryCompanySettingsRecords,
	readStatutoryEmployeeEligibilityRecords,
	readStatutoryOpeningRecords,
	runStatutoryPayrollEvidenceCommand,
} from '@/server/payroll-statutory-evidence';
import { readStatutoryPayrollInputs } from '@/server/payroll/statutory-inputs';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { statutoryIdSchema } from '@/lib/statutory-payroll-evidence';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { withDb, withTransaction } from '@/utils/database';
import { getPermissionsFor } from '@/utils/permissions';

/**
 * Statutory payroll evidence entry surface (#501, ADR-0040).
 *
 * `GET` (payroll:read) lists one Employee's dated eligibility and opening
 * records, the company settings for an explicitly supplied caller-owned
 * `companyKey`, and — when a month is supplied — the statutory pipeline
 * reader's blockers for that month. `POST` (payroll:update, session actor)
 * records one reviewed company-settings, employee-eligibility, or
 * opening-figures decision through the existing writer transaction.
 *
 * The session actor is authoritative. A client-supplied actor field is
 * rejected by the strict command schema. The company key stays the
 * caller's explicit identity contract; this route never resolves or
 * invents one. Readiness is evaluated without a configured income-tax
 * stage (`incomeTax: { kind: 'none' }`), so company, eligibility, and
 * periodic Professional Tax blockers surface here while taxable-earnings
 * and tax-deducted opening gaps for a configured tax calculation do not.
 * Nothing here activates payroll, prices a slip, or touches the previous
 * `employee_salary_profile` table.
 */

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function failure(status: number, error: string) {
	return Response.json({ success: false, error }, { status });
}

function unexpected(error: unknown) {
	if (error instanceof StatutoryPayrollEvidenceError)
		return failure(error.status, error.message);
	console.error(
		'Statutory payroll evidence request failed',
		error instanceof Error ? error.name : 'Unknown error'
	);
	return failure(500, 'Statutory payroll evidence is unavailable. Try again.');
}

export async function GET(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	const params = new URL(request.url).searchParams;
	const employeeRaw = params.get('employee_id') ?? '';
	const employeeId = statutoryIdSchema.safeParse(
		/^\d+$/.test(employeeRaw) ? Number(employeeRaw) : null
	);
	if (!employeeId.success) return failure(400, 'Choose a valid Employee.');

	const companyRaw = params.get('company_key') ?? '';
	const companyKey =
		companyRaw === '' ? null : statutoryCompanyKeySchema.safeParse(companyRaw);
	if (companyKey !== null && !companyKey.success)
		return failure(400, companyKey.error.issues[0].message);

	const fiscalYearRaw = params.get('fiscal_year_start') ?? '';
	const fiscalYearStart =
		fiscalYearRaw === ''
			? null
			: statutoryFiscalYearStartSchema.safeParse(fiscalYearRaw);
	if (fiscalYearStart !== null && !fiscalYearStart.success)
		return failure(400, fiscalYearStart.error.issues[0].message);

	const month = params.get('month') ?? '';
	if (month !== '' && !MONTH_PATTERN.test(month))
		return failure(400, 'Enter the readiness month as YYYY-MM.');
	if (month !== '' && companyKey === null)
		return failure(
			400,
			'Enter the company key to check statutory evidence for a month.'
		);

	try {
		const data = await withDb(async (db) => {
			const employeeEligibility = await readStatutoryEmployeeEligibilityRecords(
				db,
				employeeId.data
			);
			const companySettings =
				companyKey === null
					? []
					: await readStatutoryCompanySettingsRecords(db, companyKey.data);
			const openings =
				fiscalYearStart === null
					? []
					: await readStatutoryOpeningRecords(db, {
							employeeId: employeeId.data,
							fiscalYearStart: fiscalYearStart.data,
						});
			const readiness =
				month === '' || companyKey === null
					? null
					: await readStatutoryPayrollInputs(db, {
							employeeId: employeeId.data,
							companyKey: companyKey.data,
							month,
							incomeTax: { kind: 'none' },
						});
			return { employeeEligibility, companySettings, openings, readiness };
		});
		const canUpdate = getPermissionsFor(auth.user, RESOURCES.PAYROLL).includes(
			PERMISSIONS.UPDATE
		);
		return Response.json({
			success: true,
			data: {
				...data,
				openingsFiscalYearStart:
					fiscalYearStart === null ? null : fiscalYearStart.data,
				companyKey: companyKey === null ? null : companyKey.data,
				readinessMonth: month === '' ? null : month,
				canUpdate,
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
	const actor = statutoryIdSchema.safeParse(Number(auth.user?.id));
	if (!actor.success) return failure(401, 'Unauthorized');

	const body: unknown = await request.json().catch(() => null);
	const command = statutoryPayrollEvidenceCommandSchema.safeParse(body);
	if (!command.success) return failure(400, command.error.issues[0].message);

	try {
		const result = await withTransaction(
			(db) => runStatutoryPayrollEvidenceCommand(db, command.data, actor.data),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		return Response.json({ success: true, data: result });
	} catch (error) {
		return unexpected(error);
	}
}
