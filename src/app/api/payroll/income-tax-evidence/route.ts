import { NextResponse } from 'next/server';
import { query, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import {
	PINNED_INDIA_TAX_SLABS,
	readPayrollTaxOpening,
	resolvePayrollIncomeTaxEvidence,
	savePayrollTaxOpening,
	taxPeriodStartOf,
	type PayrollTaxOpeningInput,
} from '@/server/payroll-drafts';

function failure(status: number, error: string, code: string) {
	return NextResponse.json({ success: false, error, code }, { status });
}

/** Accept YYYY-MM or YYYY-MM-01; return YYYY-MM or null. */
function normalizeMonth(raw: string | null): string | null {
	if (!raw || !/^\d{4}-\d{2}(-\d{2})?$/.test(raw)) return null;
	if (raw.length === 10 && raw.slice(8) !== '01') return null;
	const monthNumber = Number(raw.slice(5, 7));
	return monthNumber >= 1 && monthNumber <= 12 ? raw.slice(0, 7) : null;
}

function parseEmployeeId(raw: string | null): number | null {
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 ? value : null;
}

type DbRow = Record<string, unknown>;

async function readEmploymentStart(
	employeeId: number
): Promise<string | null | undefined> {
	const [rows] = await query(
		`SELECT DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date
		 FROM employees WHERE id = ?`,
		[employeeId]
	);
	const list = rows as DbRow[];
	if (!Array.isArray(list) || list.length === 0) return undefined;
	const value = list[0].joining_date;
	return value === null || value === undefined ? null : String(value);
}

function resolutionPayload(
	employeeId: number,
	month: string,
	employmentStart: string | null,
	resolved: Awaited<ReturnType<typeof resolvePayrollIncomeTaxEvidence>>
) {
	return {
		employee_id: employeeId,
		month,
		tax_period_start: resolved.taxPeriodStart,
		employment_start: employmentStart,
		evidence_engaged: resolved.evidence !== null,
		opening: resolved.opening,
		opening_taxable_earnings: resolved.evidence?.openingTaxableEarnings ?? null,
		opening_tax_deducted: resolved.evidence?.openingTaxDeducted ?? null,
		other_incomes: resolved.evidence?.otherIncomes ?? null,
		tax_slab_name: resolved.evidence?.taxSlabName ?? null,
		tds_exempt: resolved.evidence?.exempt ?? null,
		prior_slips: resolved.priorSlips,
		missing_history_months: resolved.missingHistoryMonths,
		unavailable: resolved.unavailable,
		slabs: Object.values(PINNED_INDIA_TAX_SLABS)
			.map((slab) => ({
				name: slab.name,
				effective_from: slab.effectiveFrom,
			}))
			.sort((a, b) => a.effective_from.localeCompare(b.effective_from)),
	};
}

/**
 * GET /api/payroll/income-tax-evidence?employee_id=&month=
 *
 * The resolved income-tax evidence for one employee/month (#512): the
 * HR-reviewed opening row for the tax period, recorded prior Payroll
 * Slips in the period, the summed opening figures, and any prior months
 * still missing history. Read is `payroll:read`.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const { searchParams } = new URL(request.url);
	const employeeId = parseEmployeeId(searchParams.get('employee_id'));
	if (employeeId === null) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	const month = normalizeMonth(searchParams.get('month'));
	if (month === null) {
		return failure(400, 'month must be a YYYY-MM month', 'invalid_month');
	}

	try {
		const employmentStart = await readEmploymentStart(employeeId);
		if (employmentStart === undefined) {
			return failure(404, 'Employee not found', 'employee_not_found');
		}
		const resolved = await resolvePayrollIncomeTaxEvidence(
			null,
			employeeId,
			month,
			employmentStart
		);
		return NextResponse.json({
			success: true,
			data: resolutionPayload(employeeId, month, employmentStart, resolved),
		});
	} catch (error) {
		console.error('Error in payroll income-tax evidence:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}

const AMOUNT_FIELDS = [
	'opening_taxable_earnings',
	'opening_tax_deducted',
	'other_incomes',
] as const;

/** Present amount fields must be finite, non-negative money or explicit null. */
function parseAmountField(
	fields: Record<string, unknown>,
	field: string
): number | null | undefined {
	if (!(field in fields)) return undefined;
	const value = fields[field];
	if (value === null) return null;
	if (typeof value !== 'number' && typeof value !== 'string') return undefined;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0) return undefined;
	return Math.round(parsed * 100) / 100;
}

/**
 * POST /api/payroll/income-tax-evidence
 *
 * Record or update the HR-reviewed opening figures for one employee's tax
 * period (`payroll:update`, actor from the session). Omitted fields keep
 * their stored values; an explicit null clears a figure back to missing;
 * an explicit zero is recorded evidence. After saving, drafts for the
 * period price from the new figures and older drafts holding the previous
 * evidence fingerprint read as stale.
 */
export async function POST(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return failure(401, 'Unauthorized', 'unauthorized');
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return failure(400, 'Request body must be valid JSON', 'invalid_input');
	}
	if (body === null || typeof body !== 'object' || Array.isArray(body)) {
		return failure(400, 'Request body must be an object', 'invalid_input');
	}
	const fields = body as Record<string, unknown>;

	const employeeId = Number(fields.employee_id);
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		return failure(
			400,
			'employee_id must be a positive integer',
			'invalid_input'
		);
	}
	const month =
		normalizeMonth(typeof fields.month === 'string' ? fields.month : null) ??
		(typeof fields.tax_period_start === 'string'
			? normalizeMonth(fields.tax_period_start)
			: null);
	if (month === null) {
		return failure(400, 'month must be a YYYY-MM month', 'invalid_month');
	}
	const taxPeriodStart = taxPeriodStartOf(`${month}-01`);
	if (
		typeof fields.tax_period_start === 'string' &&
		fields.tax_period_start.slice(0, 10) !== taxPeriodStart
	) {
		return failure(
			400,
			'tax_period_start must be the April 1 starting the month tax period',
			'invalid_input'
		);
	}

	const amounts = {} as Record<(typeof AMOUNT_FIELDS)[number], number | null | undefined>;
	for (const field of AMOUNT_FIELDS) {
		const parsed = parseAmountField(fields, field);
		if (field in fields && parsed === undefined) {
			return failure(
				400,
				`${field} must be a non-negative amount or null`,
				'invalid_input'
			);
		}
		amounts[field] = parsed;
	}

	let taxSlabName: string | null | undefined;
	if ('tax_slab_name' in fields) {
		const value = fields.tax_slab_name;
		if (value === null) {
			taxSlabName = null;
		} else if (
			typeof value === 'string' &&
			value.trim() !== '' &&
			value in PINNED_INDIA_TAX_SLABS
		) {
			taxSlabName = value;
		} else {
			return failure(
				400,
				'tax_slab_name must be a pinned India tax slab or null',
				'income_tax_slab_unsupported'
			);
		}
	}

	let tdsExempt: boolean | undefined;
	if ('tds_exempt' in fields) {
		if (typeof fields.tds_exempt !== 'boolean') {
			return failure(
				400,
				'tds_exempt must be true or false',
				'invalid_input'
			);
		}
		tdsExempt = fields.tds_exempt;
	}

	let openingThrough: string | null | undefined;
	if ('opening_through_month' in fields) {
		const value = fields.opening_through_month;
		if (value === null) {
			openingThrough = null;
		} else if (typeof value === 'string') {
			const throughMonth = normalizeMonth(value);
			const through =
				throughMonth !== null &&
				throughMonth >= taxPeriodStart.slice(0, 7) &&
				throughMonth < `${Number(taxPeriodStart.slice(0, 4)) + 1}-04`
					? `${throughMonth}-01`
					: null;
			if (!through) {
				return failure(
					400,
					'opening_through_month must be a month inside the tax period',
					'invalid_input'
				);
			}
			openingThrough = through;
		} else {
			return failure(
				400,
				'opening_through_month must be a YYYY-MM month or null',
				'invalid_input'
			);
		}
	}

	const note =
		typeof fields.note === 'string'
			? fields.note.trim().slice(0, 500) || null
			: fields.note === null
				? null
				: undefined;

	try {
		const employmentStart = await readEmploymentStart(employeeId);
		if (employmentStart === undefined) {
			return failure(404, 'Employee not found', 'employee_not_found');
		}
		const data = await withTransaction(async (db) => {
			const current = await readPayrollTaxOpening(
				db as never,
				employeeId,
				taxPeriodStart
			);
			const merged: PayrollTaxOpeningInput = {
				employee_id: employeeId,
				tax_period_start: taxPeriodStart,
				tax_slab_name:
					taxSlabName !== undefined
						? taxSlabName
						: (current?.tax_slab_name ?? null),
				opening_taxable_earnings:
					amounts.opening_taxable_earnings !== undefined
						? amounts.opening_taxable_earnings
						: (current?.opening_taxable_earnings ?? null),
				opening_tax_deducted:
					amounts.opening_tax_deducted !== undefined
						? amounts.opening_tax_deducted
						: (current?.opening_tax_deducted ?? null),
				other_incomes:
					amounts.other_incomes !== undefined
						? amounts.other_incomes
						: (current?.other_incomes ?? null),
				tds_exempt:
					tdsExempt !== undefined
						? tdsExempt
						: (current?.tds_exempt ?? false),
				opening_through_month:
					openingThrough !== undefined
						? openingThrough
						: (current?.opening_through_month ?? null),
				note: note !== undefined ? note : (current?.note ?? null),
			};
			await savePayrollTaxOpening(db as never, merged, actorId);
			const resolved = await resolvePayrollIncomeTaxEvidence(
				db as never,
				employeeId,
				month,
				employmentStart
			);
			return resolutionPayload(employeeId, month, employmentStart, resolved);
		});
		return NextResponse.json({ success: true, data });
	} catch (error) {
		console.error('Error in payroll income-tax evidence:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
