import { NextResponse } from 'next/server';
import { z } from 'zod';

import { payrollPeriod } from '@/app/api/payroll/_lib/payroll-run';
import {
	buildFrappePayrollAccrualJournals,
	buildFrappePayrollPaymentJournals,
	FrappeJournalError,
	persistFrappePayrollJournals,
	readFrappePayrollJournals,
	type FrappeAccrualJournals,
	type FrappeJournalDb,
	type FrappeJournalAccountMapping,
	type FrappeJournalDto,
	type FrappeJournalSlipInput,
} from '@/server/payroll/frappe-journal';
import { withDb, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';

/**
 * POST /api/payroll/journals — review and generation of Frappe-shaped
 * payroll journals from frozen slip snapshots (see
 * `src/server/payroll/frappe-journal.ts`).
 *
 * - `preview` (payroll:read): builds accrual + employer-contribution
 *   journals, plus payment journals for already-paid slips carrying a
 *   confirmed payment date. Persists nothing.
 * - `generate` (payroll:update): requires a finalized/paid Payroll Run and
 *   persists accrual + employer-contribution evidence in one transaction;
 *   with `include_payment: true` it also persists payment journals for
 *   slips already marked paid with a payment date. Idempotent by content
 *   hash; a differently-valued regeneration against posted evidence is a
 *   409, never an overwrite (reopen cancels, then a `-R<n>` revision is
 *   allocated).
 *
 * The accounts mapping is explicit operator input in every request: this
 * route never invents a chart of accounts, and existing finalize/mark-paid
 * flows do not depend on it. Only submitted Frappe-priced slips
 * (`frappe_snapshot` + `frappe_submitted_at`) are journalled; every other
 * slip of the month is named in `excluded_slips`, never priced from live
 * columns. Nothing here is an ERPNext journal or a money movement.
 */

const accountMapSchema = z.record(z.string(), z.string());

const accountsSchema = z.strictObject({
	earnings: accountMapSchema.default({}),
	deductions: accountMapSchema.default({}),
	employer_contributions: z
		.record(
			z.string(),
			z.strictObject({
				expense_account: z.string(),
				liability_account: z.string(),
			})
		)
		.default({}),
	payroll_payable_account: z.string(),
	bank_account: z.string().optional(),
});

const previewBodySchema = z.strictObject({
	operation: z.literal('preview'),
	month: z.string().trim().min(1),
	posting_date: z.string().trim().min(1),
	accounts: accountsSchema,
});

const generateBodySchema = z.strictObject({
	operation: z.literal('generate'),
	month: z.string().trim().min(1),
	posting_date: z.string().trim().min(1),
	accounts: accountsSchema,
	include_payment: z.boolean().default(false),
});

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

function journalFailure(error: FrappeJournalError) {
	return failure(error.status, error.message, error.code, {
		issues: error.issues,
	});
}

function validationFailure(error: z.ZodError) {
	return failure(400, 'Request body is invalid', 'invalid_input', {
		issues: error.issues.map(
			(issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`
		),
	});
}

interface JournalSlipRow {
	slipId: number;
	employeeId: number;
	employeeCode: string | null;
	snapshot: unknown;
	paymentStatus: string | null;
	paymentDate: string | null;
	journalable: boolean;
	exclusionReason: string | null;
}

const SLIP_SELECT = `
	SELECT ps.id AS slip_id, ps.employee_id,
	       e.employee_id AS employee_code,
	       ps.frappe_snapshot, ps.payment_status, ps.payment_date,
	       (ps.frappe_snapshot IS NOT NULL AND ps.frappe_submitted_at IS NOT NULL) AS journalable
	FROM payroll_slips ps
	JOIN employees e ON e.id = ps.employee_id
	WHERE ps.month = ?
	ORDER BY ps.id ASC`;

function toSlipInputs(rows: Record<string, unknown>[]): {
	inputs: FrappeJournalSlipInput[];
	paidInputs: FrappeJournalSlipInput[];
	excluded: { slip_id: number; employee_id: number; reason: string }[];
} {
	const inputs: FrappeJournalSlipInput[] = [];
	const paidInputs: FrappeJournalSlipInput[] = [];
	const excluded: JournalSlipRow[] = [];
	for (const row of rows) {
		const journalable =
			row.journalable === true || Number(row.journalable) === 1;
		const slip: JournalSlipRow = {
			slipId: Number(row.slip_id),
			employeeId: Number(row.employee_id),
			employeeCode: row.employee_code ? String(row.employee_code) : null,
			snapshot: row.frappe_snapshot,
			paymentStatus: row.payment_status ? String(row.payment_status) : null,
			paymentDate: row.payment_date
				? String(row.payment_date).slice(0, 10)
				: null,
			journalable,
			exclusionReason: journalable
				? null
				: row.frappe_snapshot === null || row.frappe_snapshot === undefined
					? 'legacy-priced slip without a Frappe snapshot'
					: 'Frappe-priced slip not submitted',
		};
		if (!journalable) {
			excluded.push(slip);
			continue;
		}
		const input: FrappeJournalSlipInput = {
			slipId: slip.slipId,
			employeeId: slip.employeeId,
			employeeCode: slip.employeeCode,
			snapshot: slip.snapshot,
		};
		inputs.push(input);
		if (slip.paymentStatus === 'paid' && slip.paymentDate) {
			paidInputs.push({ ...input, paymentDate: slip.paymentDate });
		}
	}
	return {
		inputs,
		paidInputs,
		excluded: excluded.map((s) => ({
			slip_id: s.slipId,
			employee_id: s.employeeId,
			reason: s.exclusionReason ?? 'not journalable',
		})),
	};
}

function toAccountMapping(
	accounts: z.infer<typeof accountsSchema>
): FrappeJournalAccountMapping {
	const employerContributions: FrappeJournalAccountMapping['employerContributions'] =
		{};
	for (const [name, pair] of Object.entries(accounts.employer_contributions)) {
		employerContributions[name] = {
			expenseAccount: pair.expense_account,
			liabilityAccount: pair.liability_account,
		};
	}
	return {
		earnings: accounts.earnings,
		deductions: accounts.deductions,
		employerContributions,
		payrollPayableAccount: accounts.payroll_payable_account,
		bankAccount: accounts.bank_account,
	};
}

interface LoadedMonthJournals {
	excluded: { slip_id: number; employee_id: number; reason: string }[];
	accrual: FrappeAccrualJournals;
	paymentJournals: FrappeJournalDto[];
	unpaidSlipIds: number[];
}

async function loadMonthJournals(
	db: FrappeJournalDb,
	month: string,
	accounts: FrappeJournalAccountMapping,
	postingDate: string,
	includePayment: boolean
): Promise<LoadedMonthJournals> {
	const [rows] = await db.execute(SLIP_SELECT, [month]);
	const { inputs, paidInputs, excluded } = toSlipInputs(
		(rows ?? []) as Record<string, unknown>[]
	);
	if (inputs.length === 0) {
		throw new FrappeJournalError(409, 'journal_no_submitted_slips', [
			`no submitted Frappe-priced Payroll Slips exist for ${month.slice(0, 7)}; nothing can be journalled`,
		]);
	}
	const accrual = buildFrappePayrollAccrualJournals({
		month,
		slips: inputs,
		accounts,
		postingDate,
	});
	let paymentJournals: FrappeJournalDto[] = [];
	let unpaidSlipIds: number[] = [];
	if (includePayment && paidInputs.length > 0) {
		const payment = buildFrappePayrollPaymentJournals({
			month,
			slips: paidInputs,
			accounts,
		});
		paymentJournals = payment.journals;
		unpaidSlipIds = payment.unpaidSlipIds;
	}
	return { excluded, accrual, paymentJournals, unpaidSlipIds };
}

export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return failure(400, 'Request body must be valid JSON', 'invalid_input');
	}
	if (body === null || typeof body !== 'object' || Array.isArray(body)) {
		return failure(400, 'Request body must be an object', 'invalid_input');
	}
	const operation = (body as Record<string, unknown>).operation;
	if (operation !== 'preview' && operation !== 'generate') {
		return failure(
			400,
			'operation must be preview or generate',
			'invalid_input'
		);
	}

	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		operation === 'generate' ? PERMISSIONS.UPDATE : PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return failure(401, 'Unauthorized', 'unauthorized');
	}

	try {
		if (operation === 'preview') {
			const parsed = previewBodySchema.safeParse(body);
			if (!parsed.success) return validationFailure(parsed.error);
			const period = payrollPeriod(parsed.data.month);
			if (!period)
				return failure(
					400,
					'Month is required (format: YYYY-MM or YYYY-MM-01)',
					'invalid_input'
				);
			const result = await withDb((db) =>
				loadMonthJournals(
					db,
					period.month,
					toAccountMapping(parsed.data.accounts),
					parsed.data.posting_date,
					true
				)
			);
			return NextResponse.json({
				success: true,
				data: {
					operation,
					persisted: false,
					month: period.month,
					excluded_slips: result.excluded,
					accrual: result.accrual.accrual,
					employer_contribution: result.accrual.employerContribution,
					payment_journals: result.paymentJournals,
					unpaid_slip_ids: result.unpaidSlipIds,
				},
			});
		}

		const parsed = generateBodySchema.safeParse(body);
		if (!parsed.success) return validationFailure(parsed.error);
		const period = payrollPeriod(parsed.data.month);
		if (!period)
			return failure(
				400,
				'Month is required (format: YYYY-MM or YYYY-MM-01)',
				'invalid_input'
			);
		const accounts = toAccountMapping(parsed.data.accounts);
		const outcome = await withTransaction(async (db) => {
			const [runRows] = await db.execute(
				`SELECT status FROM payroll_runs
          WHERE month = ? AND year = ? AND run_number = 1
          LIMIT 1 FOR UPDATE`,
				[period.monthNumber, period.year]
			);
			const run = (runRows as { status?: unknown }[])[0];
			if (!run) {
				return {
					status: 404,
					code: 'journal_run_not_found',
					message: `No Payroll Run exists for ${period.month.slice(0, 7)}; journals require a finalized run.`,
				} as const;
			}
			if (run.status !== 'finalized' && run.status !== 'paid') {
				return {
					status: 409,
					code: 'journal_run_not_finalized',
					message: `Payroll Run for ${period.month.slice(0, 7)} is ${String(run.status ?? 'unknown')}; journals require a finalized or paid run.`,
				} as const;
			}
			const loaded = await loadMonthJournals(
				db,
				period.month,
				accounts,
				parsed.data.posting_date,
				parsed.data.include_payment
			);
			const persisted = await persistFrappePayrollJournals(
				db,
				[
					loaded.accrual.accrual,
					loaded.accrual.employerContribution,
					...loaded.paymentJournals,
				],
				actorId
			);
			return { status: 200, loaded, persisted } as const;
		});
		if (outcome.status !== 200) {
			return failure(outcome.status, outcome.message, outcome.code);
		}
		return NextResponse.json({
			success: true,
			data: {
				operation,
				persisted: true,
				month: period.month,
				excluded_slips: outcome.loaded.excluded,
				results: outcome.persisted,
				accrual: outcome.loaded.accrual.accrual,
				employer_contribution: outcome.loaded.accrual.employerContribution,
				payment_journals: outcome.loaded.paymentJournals,
				unpaid_slip_ids: outcome.loaded.unpaidSlipIds,
			},
		});
	} catch (error) {
		if (error instanceof FrappeJournalError) return journalFailure(error);
		console.error('Error generating payroll journals:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}

/**
 * GET /api/payroll/journals?month=YYYY-MM|YYYY-MM-01&status=posted|cancelled|all
 *
 * Payroll-authorized read of persisted journal evidence for one month
 * (posted by default). Returns an empty list when nothing was generated.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;

	const url = new URL(request.url);
	const period = payrollPeriod(url.searchParams.get('month'));
	if (!period) {
		return failure(
			400,
			'Month is required (format: YYYY-MM or YYYY-MM-01)',
			'invalid_input'
		);
	}
	const statusParam = url.searchParams.get('status') ?? 'posted';
	if (
		statusParam !== 'posted' &&
		statusParam !== 'cancelled' &&
		statusParam !== 'all'
	) {
		return failure(
			400,
			'status must be posted, cancelled, or all',
			'invalid_input'
		);
	}
	try {
		const journals = await withDb((db) =>
			readFrappePayrollJournals(db, period.month, {
				status: statusParam,
			})
		);
		return NextResponse.json({
			success: true,
			data: { month: period.month, status: statusParam, journals },
		});
	} catch (error) {
		if (error instanceof FrappeJournalError) return journalFailure(error);
		console.error('Error reading payroll journals:', error);
		return failure(
			500,
			error instanceof Error ? error.message : 'Internal server error',
			'internal_error'
		);
	}
}
