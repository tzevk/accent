import { NextResponse } from 'next/server';
import type { PoolConnection } from 'mysql2/promise';
import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { payrollPeriod } from '@/app/api/payroll/_lib/payroll-run';
import {
	formatStatutoryFile,
	parseStatutoryFormat,
	STATUTORY_FORMATS,
	StatutoryExportError,
	type StatutorySlipInput,
} from '@/server/payroll/frappe-statutory-files';

/** Run statuses that lock a month's slips as the filing snapshot (ADR-0008). */
const FILEABLE_RUN_STATUSES = ['finalized', 'paid'] as const;

function failure(
	status: number,
	error: string,
	code: string,
	details?: Record<string, unknown>
) {
	return NextResponse.json(
		details === undefined
			? { success: false, error, code }
			: { success: false, error, code, details },
		{ status }
	);
}

/**
 * GET /api/payroll/statutory?month=YYYY-MM|YYYY-MM-01&format=epf|ecr|esi|lwf
 *
 * Payroll-authorized statutory filing files for one month, formatted purely
 * from finalized Frappe-priced Payroll Slip snapshots
 * (`payroll_slips.frappe_snapshot`). Live salary columns and Salary Profiles
 * are never read here, so a later master-data change cannot move a locked
 * month's filing figures (ADR-0009).
 *
 * The month's Payroll Run must be finalized or paid. Draft months and
 * legacy-priced slips (no Frappe snapshot) are refused explicitly rather
 * than filed from recomputed amounts.
 *
 * Output is a local file only (EPF register/ECR text, ESIC register or LWF
 * register CSV). Nothing is submitted to EPFO/ESIC or any other portal, and
 * no Form 16 or TDS filing is produced by this route.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const { searchParams } = new URL(request.url);
	const format = parseStatutoryFormat(searchParams.get('format'));
	if (!format) {
		return failure(
			400,
			`format must be one of: ${STATUTORY_FORMATS.join(', ')}`,
			'invalid_input'
		);
	}

	const period = payrollPeriod(searchParams.get('month'));
	if (!period) {
		return failure(
			400,
			'Month is required (format: YYYY-MM or YYYY-MM-01)',
			'invalid_input'
		);
	}
	const monthLabel = period.month.slice(0, 7);

	// Assigned at the top of the try; the finally guard covers dbConnect() throwing.
	let db!: PoolConnection;
	try {
		db = await dbConnect();

		const [runRows] = await db.execute(
			`SELECT status
         FROM payroll_runs
        WHERE month = ? AND year = ? AND run_number = 1
        LIMIT 1`,
			[period.monthNumber, period.year]
		);
		const run = (runRows as { status?: unknown }[])[0];
		if (!run) {
			return failure(
				404,
				`No Payroll Run exists for ${monthLabel}; statutory files require a finalized run.`,
				'statutory_run_not_found'
			);
		}
		if (
			typeof run.status !== 'string' ||
			!(FILEABLE_RUN_STATUSES as readonly string[]).includes(run.status)
		) {
			return failure(
				409,
				`Payroll Run for ${monthLabel} is ${String(run.status ?? 'unknown')}; statutory files require a finalized or paid run.`,
				'statutory_run_not_finalized'
			);
		}

		// Snapshot and Employee-master identity only: no live salary column
		// (gross, pf_employee, total_earnings, ...) is selected, so nothing
		// here can re-price a finalized month.
		const [slipRows] = await db.execute(
			`SELECT ps.frappe_snapshot,
            e.employee_id AS employee_code,
            e.first_name,
            e.middle_name,
            e.last_name,
            e.department,
            e.designation,
            e.position,
            e.uan,
            e.esi_no
       FROM payroll_slips ps
       JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?
      ORDER BY e.employee_id ASC`,
			[period.month]
		);
		const rows = slipRows as Record<string, unknown>[];
		if (rows.length === 0) {
			return failure(
				404,
				`No Payroll Slips found for ${monthLabel}.`,
				'statutory_no_slips'
			);
		}

		const slips: StatutorySlipInput[] = rows.map((row) => ({
			identity: {
				employeeCode: String(row.employee_code ?? ''),
				firstName: row.first_name as string | null | undefined,
				middleName: row.middle_name as string | null | undefined,
				lastName: row.last_name as string | null | undefined,
				department: row.department as string | null | undefined,
				designation: row.designation as string | null | undefined,
				position: row.position as string | null | undefined,
				uan: row.uan as string | null | undefined,
				esiNo: row.esi_no as string | null | undefined,
			},
			snapshot: row.frappe_snapshot,
		}));

		const file = formatStatutoryFile(
			format,
			slips,
			monthLabel,
			period.monthNumber
		);
		return new Response(file.body, {
			headers: {
				'Content-Type': file.contentType,
				'Content-Disposition': `attachment; filename="${file.filename}"`,
			},
		});
	} catch (error) {
		if (error instanceof StatutoryExportError) {
			return failure(error.status, error.message, error.code, {
				employees: error.employees,
				...(error.missing === undefined ? {} : { missing: error.missing }),
			});
		}
		console.error('Error generating statutory payroll file:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	} finally {
		if (db) {
			try {
				await db.release();
			} catch {
				// Releasing a pooled connection must never mask the response.
			}
		}
	}
}
