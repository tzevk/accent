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
	buildTdsReviewFile,
	parseTdsQuarter,
	tdsQuarterForMonth,
	tdsQuarterMonths,
	type TdsPartyInput,
	type TdsQuarter,
	type TdsReviewOptions,
	type TdsSlipInput,
} from '@/server/payroll/frappe-tds-files';
import { StatutoryExportError } from '@/server/payroll/frappe-statutory-files';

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

/** Driver DATE/DATETIME values to 'YYYY-MM-DD' in local time (never UTC-shifted). */
function dateText(value: unknown): string | null {
	if (value instanceof Date) {
		const mm = String(value.getMonth() + 1).padStart(2, '0');
		const dd = String(value.getDate()).padStart(2, '0');
		return `${value.getFullYear()}-${mm}-${dd}`;
	}
	if (typeof value === 'string' && value.trim() !== '') return value.trim();
	return null;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * POST /api/payroll/statutory/tds
 *
 * Offline TDS data preparation for one Indian financial-year quarter: builds
 * the Frappe filing provider's Sheet JSON workbook (Form 24Q before FY
 * 2026-27, Form 138 from FY 2026-27) as a REVIEW draft purely from finalized
 * Frappe-priced Payroll Slip snapshots.
 *
 * Authorization is `payroll:read` even though the method is POST: the body
 * carries operator-supplied preparation inputs (deductor/responsible-person
 * particulars, challans and allocations, payee classifications, PAN overrides,
 * opening and annual figures) that GET cannot carry, and the handler performs
 * no writes — nothing is persisted, validated by Sandbox, or submitted to the
 * Income Tax Department. The attachment filename is REVIEW_-prefixed and an
 * `X-TDS-Review-Only: true` header marks it.
 *
 * Body:
 * {
 *   month: 'YYYY-MM' | 'YYYY-MM-01',   // any month inside the quarter
 *   quarter?: 'Q1'..'Q4',              // optional; must agree with month
 *   deductor: {...}, responsiblePerson?: {...},
 *   challans: [...], challanAllocations?: [...], chargeSplits?: [...],
 *   rowOverrides?: [...], payeeClassifications?: [...], payeeDefaults?: {...},
 *   panOverrides?: {...}, openingTaxEvidence?: [...], annualSalaryByEmployee?: [...]
 * }
 *
 * Slip money figures come only from `payroll_slips.frappe_snapshot` and the
 * employee PAN from `employees.pan` (the column the payslip PDFs read); no
 * live salary column is selected, so a later master-data change cannot move
 * a locked quarter's figures (ADR-0009). `payroll_slips.payment_date` (a
 * stored fact on the slip, set when the month is marked paid) supplies the
 * payment/deduction date, mirroring the sibling's posting date.
 */
export async function POST(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let rawBody: unknown;
	try {
		rawBody = await request.json();
	} catch {
		return failure(400, 'Request body must be valid JSON', 'invalid_input');
	}
	if (
		rawBody === null ||
		typeof rawBody !== 'object' ||
		Array.isArray(rawBody)
	) {
		return failure(400, 'Request body must be an object', 'invalid_input');
	}
	const body = rawBody as Record<string, unknown>;

	const period = payrollPeriod(
		typeof body.month === 'string' ? body.month : null
	);
	if (!period) {
		return failure(
			400,
			'month is required (format: YYYY-MM or YYYY-MM-01)',
			'invalid_input'
		);
	}
	const monthKey = period.month.slice(0, 7);
	const fyQuarter = tdsQuarterForMonth(monthKey);
	if (!fyQuarter) {
		return failure(400, 'month is not a calendar month', 'invalid_input');
	}
	let quarter: TdsQuarter = fyQuarter.quarter;
	if (body.quarter !== undefined && body.quarter !== null) {
		const parsed = parseTdsQuarter(
			typeof body.quarter === 'string' ? body.quarter : null
		);
		if (!parsed) {
			return failure(
				400,
				'quarter must be one of: Q1, Q2, Q3, Q4',
				'invalid_input'
			);
		}
		if (parsed !== fyQuarter.quarter) {
			return failure(
				400,
				`quarter ${parsed} does not contain month ${monthKey} (Indian FY quarter is ${fyQuarter.quarter})`,
				'invalid_input'
			);
		}
		quarter = parsed;
	}
	const { financialYearStartYear } = fyQuarter;
	const quarterMonths = tdsQuarterMonths(financialYearStartYear, quarter);

	if (
		body.deductor !== undefined &&
		(body.deductor === null ||
			typeof body.deductor !== 'object' ||
			Array.isArray(body.deductor))
	) {
		return failure(400, 'deductor must be an object', 'invalid_input');
	}
	if (
		body.responsiblePerson !== undefined &&
		body.responsiblePerson !== null &&
		(typeof body.responsiblePerson !== 'object' ||
			Array.isArray(body.responsiblePerson))
	) {
		return failure(400, 'responsiblePerson must be an object', 'invalid_input');
	}
	for (const field of [
		'challans',
		'challanAllocations',
		'chargeSplits',
		'rowOverrides',
		'payeeClassifications',
		'openingTaxEvidence',
		'annualSalaryByEmployee',
	] as const) {
		if (
			body[field] !== undefined &&
			body[field] !== null &&
			!Array.isArray(body[field])
		) {
			return failure(400, `${field} must be an array`, 'invalid_input');
		}
	}
	if (
		body.payeeDefaults !== undefined &&
		body.payeeDefaults !== null &&
		(typeof body.payeeDefaults !== 'object' ||
			Array.isArray(body.payeeDefaults))
	) {
		return failure(400, 'payeeDefaults must be an object', 'invalid_input');
	}
	if (
		body.panOverrides !== undefined &&
		body.panOverrides !== null &&
		(typeof body.panOverrides !== 'object' || Array.isArray(body.panOverrides))
	) {
		return failure(400, 'panOverrides must be an object', 'invalid_input');
	}

	const options: TdsReviewOptions = {
		financialYearStartYear,
		quarter,
		deductor: (body.deductor ?? {}) as TdsPartyInput,
		responsiblePerson: (body.responsiblePerson ?? {}) as TdsPartyInput,
		challans: (body.challans ?? []) as TdsReviewOptions['challans'],
		challanAllocations:
			body.challanAllocations as TdsReviewOptions['challanAllocations'],
		chargeSplits: body.chargeSplits as TdsReviewOptions['chargeSplits'],
		rowOverrides: body.rowOverrides as TdsReviewOptions['rowOverrides'],
		payeeClassifications:
			body.payeeClassifications as TdsReviewOptions['payeeClassifications'],
		payeeDefaults: body.payeeDefaults as TdsReviewOptions['payeeDefaults'],
		panOverrides: body.panOverrides as TdsReviewOptions['panOverrides'],
		openingTaxEvidence:
			body.openingTaxEvidence as TdsReviewOptions['openingTaxEvidence'],
		annualSalaryByEmployee:
			body.annualSalaryByEmployee as TdsReviewOptions['annualSalaryByEmployee'],
	};

	// Assigned at the top of the try; the finally guard covers dbConnect() throwing.
	let db!: PoolConnection;
	try {
		db = await dbConnect();

		// Snapshot, verified slip payment date and Employee-master PAN only:
		// no live salary column (gross, tds, total_earnings, ...) is selected,
		// so nothing here can re-price a finalized quarter.
		const [slipRows] = await db.execute(
			`SELECT ps.frappe_snapshot,
            ps.month AS stored_month,
            ps.payment_date,
            e.employee_id AS employee_code,
            e.first_name,
            e.middle_name,
            e.last_name,
            e.pan
       FROM payroll_slips ps
       JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month IN (?, ?, ?)
      ORDER BY e.employee_id ASC, ps.month ASC`,
			quarterMonths.map((m) => m.month)
		);
		const rows = slipRows as Record<string, unknown>[];
		if (rows.length === 0) {
			return failure(
				404,
				`No Payroll Slips found for FY ${financialYearStartYear}-${String((financialYearStartYear + 1) % 100).padStart(2, '0')} ${quarter}.`,
				'tds_no_slips'
			);
		}

		const slipInputs: TdsSlipInput[] = rows.map((row) => ({
			identity: {
				employeeCode: String(row.employee_code ?? ''),
				firstName: row.first_name as string | null | undefined,
				middleName: row.middle_name as string | null | undefined,
				lastName: row.last_name as string | null | undefined,
				pan: stringOrNull(row.pan),
			},
			snapshot: row.frappe_snapshot,
			month: dateText(row.stored_month) ?? '',
			paymentDate: dateText(row.payment_date),
		}));
		if (slipInputs.some((s) => !s.month)) {
			return failure(
				500,
				'Payroll Slip rows did not carry their salary month',
				'internal_error'
			);
		}

		// Every month that actually has slips must be locked finalized/paid;
		// slip-less months of the quarter contribute no rows and skip the check.
		const monthsPresent = new Map<string, (typeof quarterMonths)[number]>();
		for (const input of slipInputs) {
			const found = quarterMonths.find(
				(m) => m.monthKey === input.month.slice(0, 7)
			);
			if (found) monthsPresent.set(found.monthKey, found);
		}
		for (const quarterMonth of monthsPresent.values()) {
			const [runRows] = await db.execute(
				`SELECT status
         FROM payroll_runs
        WHERE month = ? AND year = ? AND run_number = 1
        LIMIT 1`,
				[quarterMonth.monthNumber, quarterMonth.year]
			);
			const run = (runRows as { status?: unknown }[])[0];
			const label = quarterMonth.monthKey;
			if (!run) {
				return failure(
					404,
					`No Payroll Run exists for ${label}; TDS review files require a finalized run for every month with slips.`,
					'tds_run_not_found'
				);
			}
			if (
				typeof run.status !== 'string' ||
				!(FILEABLE_RUN_STATUSES as readonly string[]).includes(run.status)
			) {
				return failure(
					409,
					`Payroll Run for ${label} is ${String(run.status ?? 'unknown')}; TDS review files require a finalized or paid run for every month with slips.`,
					'tds_run_not_finalized'
				);
			}
		}

		const file = buildTdsReviewFile(slipInputs, options);
		return new Response(file.body, {
			headers: {
				'Content-Type': file.contentType,
				'Content-Disposition': `attachment; filename="${file.filename}"`,
				'X-TDS-Review-Only': 'true',
			},
		});
	} catch (error) {
		if (error instanceof StatutoryExportError) {
			return failure(error.status, error.message, error.code, {
				employees: error.employees,
				...(error.missing === undefined ? {} : { missing: error.missing }),
			});
		}
		console.error('Error assembling TDS review file:', error);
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
