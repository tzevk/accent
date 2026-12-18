/**
 * Server loader for payroll draft generation (issue #510).
 *
 * `loadPayrollDraftCalculation` reads one roster member's classified payroll
 * time (#505) on the caller's transaction executor — the employment and
 * HR-confirmation reads share the generation transaction held by the route —
 * then prices the draft through the pure core in `./calculate` from the
 * member's locked Salary Profile. A time-load failure becomes a named draft
 * blocker instead of aborting sibling employees in the same run. Office
 * Contract monthly pay (#518) is the calendar-only exception: the shared
 * `isOfficeContractPay` predicate skips the time load entirely and prices
 * from calendar coverage with no day evidence. Deputation (#520) resolves
 * before both: `readClientDeploymentForMonth` on the caller's executor
 * decides whether the month is a Client Deployment month, and an active
 * deployment prices confirmed client hours with no classified time load
 * at all (statutory, income-tax and traced-adjustment resolution are
 * unchanged). A deployment read that fails blocks by name — never priced
 * as a regular month.
 *
 * `loadStalePayrollEmployees` is the readiness/finalize seam (#514): it
 * recomputes each saved slip employee's current time and income-tax
 * fingerprints and pending-adjustment ids on the caller's executor and
 * hands the pure stale comparison in `./calculate` member terms plus
 * those fingerprints. A load that fails (for example a since-deleted
 * employee) simply leaves only that one check undone (a failed tax
 * read fingerprints as unavailable evidence); snapshot, agreement and
 * terms are still compared.
 */

import {
	loadPayrollTime,
	type PayrollTimeExecutor,
	type PayrollTimeReview,
} from '@/server/payroll-time';
import {
	readClientDeploymentForMonth,
	type ClientDeploymentMonth,
} from '@/server/client-deployments';
import { monthlyEarningComponentsOf } from '@/server/payroll-monthly';
import { readProjectManhoursDeputation } from './project-manhours';
import { payTermsOf } from '@/lib/salary-pay-terms';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { R, add, moneyOrNull, toNumber } from '@/lib/money';
import { payrollTaxOpenings } from './db-schema';
import { query as poolQuery } from '@/utils/database';
import {
	calculatePayrollDraft,
	findStalePayrollEmployees,
	incomeTaxEvidenceFingerprint,
	isDeputationSnapshot,
	isOfficeContractPay,
	isOfficeContractSnapshot,
	payrollTimeFingerprint,
	taxPeriodStartOf,
	type ExplicitTaxAmount,
	type PayrollDeputationEvidence,
	type PayrollDraftAdjustmentItem,
	type PayrollDraftInput,
	type PayrollDraftResult,
	type PayrollIncomeTaxEvidence,
	type PayrollStaleEmployee,
	type PayrollStaleMember,
	type PayrollStaleSlip,
} from './calculate';

export * from './calculate';

export interface PayrollDraftMember {
	employee_id: number;
	employee_code?: string | null;
	name?: string | null;
	employment_start?: string | null;
	employment_end?: string | null;
	profile_id?: number | null;
	profile_source?: string | null;
	salary_type?: string | null;
	salary_profile?: Record<string, unknown> | null;
	issue?: string | null;
}

function monthKeyOf(month: string): string {
	return month.slice(0, 7);
}

/**
 * The #519 contract read mapped onto the calculator's deputation evidence
 * (#520): deployment identity plus report state, normalized hours (null
 * only when missing; an explicit zero stays 0) and the report fingerprint
 * the slip freezes. No client rate crosses this seam.
 */
function deputationEvidenceOf(
	deployment: ClientDeploymentMonth,
	monthKey: string
): PayrollDeputationEvidence {
	return {
		deployment_id: deployment.deployment_id,
		project_id: deployment.project_id,
		state: deployment.state,
		hours: deployment.hours,
		report_id: deployment.report_id,
		report_fingerprint: deployment.fingerprint,
		work_month: `${monthKey}-01`,
	};
}

/** Fail-closed stale evidence for a deployment read that could not complete. */
function unavailableDeputationEvidence(
	monthKey: string
): PayrollDeputationEvidence {
	return {
		deployment_id: 0,
		project_id: 0,
		state: 'unavailable',
		hours: null,
		report_id: null,
		report_fingerprint: null,
		work_month: `${monthKey}-01`,
	};
}

type DbRow = Record<string, unknown>;

type TaxExecutor = PayrollTimeExecutor & {
	execute?: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
};

/** The HR-reviewed opening row for one tax period (`payroll_tax_openings`). */
export interface PayrollTaxOpeningRow {
	tax_slab_name: string | null;
	opening_taxable_earnings: number | null;
	opening_tax_deducted: number | null;
	other_incomes: number | null;
	/** Reviewed exemption from income tax for this period. */
	tds_exempt: boolean;
	opening_through_month: string | null;
	note: string | null;
	recorded_by: number | null;
}

export interface ResolvedPayrollIncomeTaxEvidence {
	/** Slab evidence to price, or null when no tax evidence is engaged. */
	evidence: PayrollIncomeTaxEvidence | null;
	opening: PayrollTaxOpeningRow | null;
	priorSlips: Array<{
		month: string;
		tds: number | null;
		taxable_earnings: number | null;
		method: string | null;
	}>;
	taxPeriodStart: string;
	missingHistoryMonths: string[];
	/** True when the evidence tables could not be read at all. */
	unavailable: boolean;
}

function figureFrom(value: unknown): ExplicitTaxAmount {
	if (value === null || value === undefined || String(value).trim() === '') {
		return { state: 'missing' };
	}
	const amount = moneyOrNull(value);
	return amount === null
		? { state: 'unavailable' }
		: { state: 'explicit', amount };
}

function monthKeyOrNull(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text =
		value instanceof Date
			? value.toISOString().slice(0, 7)
			: String(value).slice(0, 7);
	return /^\d{4}-\d{2}$/.test(text) ? text : null;
}

function nextMonthKey(monthKey: string): string {
	const year = Number(monthKey.slice(0, 4));
	const month = Number(monthKey.slice(5, 7));
	const nextYear = month === 12 ? year + 1 : year;
	const nextMonth = month === 12 ? 1 : month + 1;
	return `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
}

async function runSelect(
	executor: PayrollTimeExecutor | null | undefined,
	sql: string,
	params: unknown[]
): Promise<DbRow[]> {
	const taxExecutor = executor as TaxExecutor | null | undefined;
	const run = taxExecutor?.execute ?? taxExecutor?.query;
	const [rows] = run
		? await run.call(taxExecutor, sql, params)
		: await poolQuery(sql, params);
	return Array.isArray(rows) ? (rows as DbRow[]) : [];
}

function hasExplicitTaxPercentage(
	profile: Record<string, unknown> | null | undefined
): boolean {
	const rate = profile?.tds_percentage;
	return rate !== undefined && rate !== null && String(rate).trim() !== '';
}

/**
 * Resolve the income-tax evidence for one employee/month (#512): the
 * HR-reviewed opening row for the tax period plus every recorded Payroll
 * Slip in that period before this month. The opening row covers months
 * through `opening_through_month`; slips after it are summed into the
 * opening taxable earnings and tax deducted. A month in the period before
 * this draft with neither a slip nor opening cover is missing history.
 *
 * Evidence engages the slab method only when an opening row exists or a
 * prior slip was slab-priced or actually deducted tax. With no engagement
 * the pure core keeps its existing behaviour (explicit percentage, the
 * contract blocker, or no tax for a monthly agreement), so recording
 * evidence is always an explicit HR act — never inferred from history
 * alone. Query failures report `unavailable` instead of pricing zero.
 */
export async function resolvePayrollIncomeTaxEvidence(
	executor: PayrollTimeExecutor | null | undefined,
	employeeId: number,
	month: string,
	employmentStart?: string | null
): Promise<ResolvedPayrollIncomeTaxEvidence> {
	const monthKey = monthKeyOf(month);
	const taxPeriodStart = taxPeriodStartOf(`${monthKey}-01`);
	const periodMonth = monthKeyOf(taxPeriodStart);
	try {
		const openingRows = await runSelect(
			executor,
			`SELECT tax_slab_name,
			        opening_taxable_earnings, opening_tax_deducted,
			        other_incomes, tds_exempt,
			        DATE_FORMAT(opening_through_month, '%Y-%m-01') AS opening_through_month,
			        note, recorded_by
			 FROM payroll_tax_openings
			 WHERE employee_id = ? AND tax_period_start = ?`,
			[employeeId, taxPeriodStart]
		);
		const slipRows = await runSelect(
			executor,
			`SELECT DATE_FORMAT(month, '%Y-%m-01') AS month, tds,
			        calculation_snapshot
			 FROM payroll_slips
			 WHERE employee_id = ? AND month >= ? AND month < ?
			 ORDER BY month`,
			[employeeId, taxPeriodStart, `${monthKey}-01`]
		);

		const opening: PayrollTaxOpeningRow | null = openingRows[0]
			? {
					tax_slab_name:
						typeof openingRows[0].tax_slab_name === 'string' &&
						openingRows[0].tax_slab_name.trim() !== ''
							? openingRows[0].tax_slab_name
							: null,
					opening_taxable_earnings: moneyOrNull(
						openingRows[0].opening_taxable_earnings
					),
					opening_tax_deducted: moneyOrNull(
						openingRows[0].opening_tax_deducted
					),
					other_incomes: moneyOrNull(openingRows[0].other_incomes),
					tds_exempt:
						openingRows[0].tds_exempt === true ||
						openingRows[0].tds_exempt === 1 ||
						openingRows[0].tds_exempt === '1',
					opening_through_month: monthKeyOrNull(
						openingRows[0].opening_through_month
					),
					note:
						typeof openingRows[0].note === 'string'
							? openingRows[0].note
							: null,
					recorded_by:
						openingRows[0].recorded_by === null ||
						openingRows[0].recorded_by === undefined
							? null
							: Number(openingRows[0].recorded_by),
				}
			: null;

		const priorSlips = slipRows.flatMap((row) => {
			const slipMonth = monthKeyOrNull(row.month);
			if (!slipMonth || slipMonth < periodMonth || slipMonth >= monthKey) {
				return [];
			}
			let snapshotTax: Record<string, unknown> | null = null;
			const raw = row.calculation_snapshot;
			if (typeof raw === 'string' && raw.trim() !== '') {
				try {
					const parsed = JSON.parse(raw) as Record<string, unknown>;
					snapshotTax = (parsed?.income_tax ?? null) as Record<
						string,
						unknown
					> | null;
				} catch {
					snapshotTax = null;
				}
			} else if (raw && typeof raw === 'object') {
				snapshotTax = ((raw as Record<string, unknown>).income_tax ??
					null) as Record<string, unknown> | null;
			}
			return [
				{
					month: slipMonth,
					tds: moneyOrNull(row.tds),
					taxable_earnings: moneyOrNull(snapshotTax?.current_taxable_earnings),
					method:
						typeof snapshotTax?.method === 'string' ? snapshotTax.method : null,
				},
			];
		});

		const through = opening?.opening_through_month;
		const summedSlips = priorSlips.filter(
			(slip) => !through || slip.month > through
		);
		const engaged =
			opening !== null ||
			summedSlips.some((slip) => slip.method === 'slab' || (slip.tds ?? 0) > 0);
		if (!engaged) {
			return {
				evidence: null,
				opening,
				priorSlips,
				taxPeriodStart,
				missingHistoryMonths: [],
				unavailable: false,
			};
		}

		const employmentMonth = employmentStart
			? monthKeyOrNull(employmentStart)
			: null;
		const historyStart =
			employmentMonth && employmentMonth > periodMonth
				? employmentMonth
				: periodMonth;
		const coveredMonths = new Set(priorSlips.map((slip) => slip.month));
		const missingHistoryMonths: string[] = [];
		for (
			let cursor = historyStart;
			cursor < monthKey;
			cursor = nextMonthKey(cursor)
		) {
			if (through && cursor <= through) continue;
			if (!coveredMonths.has(cursor)) missingHistoryMonths.push(cursor);
		}

		const openingFigure = (
			openingFigureValue: number | null,
			slipFigure: (slip: (typeof priorSlips)[number]) => number | null
		): ExplicitTaxAmount => {
			if (opening && openingFigureValue === null) {
				// A null stored amount with a non-null raw value is invalid;
				// moneyOrNull already collapsed both, and the API validates
				// writes, so the stored-null case is the missing figure.
				return { state: 'missing' };
			}
			let total = R(openingFigureValue ?? 0);
			for (const slip of summedSlips) {
				const value = slipFigure(slip);
				if (value === null) return { state: 'unavailable' };
				total = add(total, value);
			}
			return {
				state: 'explicit',
				amount: toNumber(total.toDecimalPlaces(2)),
			};
		};

		const evidence: PayrollIncomeTaxEvidence = {
			openingTaxableEarnings: openingFigure(
				opening?.opening_taxable_earnings ?? null,
				(slip) => slip.taxable_earnings
			),
			openingTaxDeducted: openingFigure(
				opening?.opening_tax_deducted ?? null,
				(slip) => slip.tds
			),
			otherIncomes: opening
				? figureFrom(opening.other_incomes)
				: { state: 'explicit', amount: 0 },
			exempt: opening?.tds_exempt ?? false,
			taxSlabName: opening?.tax_slab_name ?? null,
			missingHistoryMonths,
			priorSlipMonths: summedSlips.map((slip) => slip.month),
		};
		return {
			evidence,
			opening,
			priorSlips,
			taxPeriodStart,
			missingHistoryMonths,
			unavailable: false,
		};
	} catch {
		return {
			evidence: {
				openingTaxableEarnings: { state: 'unavailable' },
				openingTaxDeducted: { state: 'unavailable' },
				otherIncomes: { state: 'explicit', amount: 0 },
			},
			opening: null,
			priorSlips: [],
			taxPeriodStart,
			missingHistoryMonths: [],
			unavailable: true,
		};
	}
}

export interface PayrollTaxOpeningInput {
	employee_id: number;
	tax_period_start: string;
	tax_slab_name: string | null;
	opening_taxable_earnings: number | null;
	opening_tax_deducted: number | null;
	other_incomes: number | null;
	tds_exempt: boolean;
	opening_through_month: string | null;
	note: string | null;
}

/** The stored HR opening row for one tax period, or null when none exists. */
export async function readPayrollTaxOpening(
	executor: PayrollTimeExecutor | null | undefined,
	employeeId: number,
	taxPeriodStart: string
): Promise<PayrollTaxOpeningRow | null> {
	const resolved = await resolvePayrollIncomeTaxEvidence(
		executor,
		employeeId,
		`${taxPeriodStart.slice(0, 4)}-04-01`,
		null
	);
	return resolved.opening;
}

/**
 * Upsert the HR opening row for one tax period through Drizzle over the
 * caller's shared-pool connection (#512). Amounts are full column
 * values: null stores a missing figure, explicit zero stores evidence.
 * The caller merges omitted fields with the stored row first and owns
 * the transaction, so the upsert rides the caller's connection.
 */
export async function savePayrollTaxOpening(
	executor: PayrollTimeExecutor,
	input: PayrollTaxOpeningInput,
	actorUserId: number
): Promise<void> {
	const db = drizzle({
		client: executor as unknown as PoolConnection,
	});
	const amount = (value: number | null): string | null =>
		value === null ? null : String(value);
	const opening = {
		taxSlabName: input.tax_slab_name,
		openingTaxableEarnings: amount(input.opening_taxable_earnings),
		openingTaxDeducted: amount(input.opening_tax_deducted),
		otherIncomes: amount(input.other_incomes),
		tdsExempt: input.tds_exempt ? 1 : 0,
		openingThroughMonth: input.opening_through_month,
		note: input.note,
		recordedBy: actorUserId,
	};
	await db
		.insert(payrollTaxOpenings)
		.values({
			employeeId: input.employee_id,
			taxPeriodStart: input.tax_period_start,
			...opening,
		})
		.onDuplicateKeyUpdate({ set: opening });
}

type AdjustmentExecutor = {
	execute?: (sql: string, params?: unknown[]) => Promise<unknown>;
	query?: (sql: string, params?: unknown[]) => Promise<unknown>;
};

/**
 * Run one adjustment read on the caller's executor. Transaction connections
 * expose both `execute` and `query`; the executor type only promises
 * `query`, so `execute` wins when present and a missing result reads as no
 * rows rather than an error.
 */
async function adjustmentRows(
	executor: AdjustmentExecutor,
	sql: string,
	params: unknown[]
): Promise<Array<Record<string, unknown>>> {
	const run =
		typeof executor.execute === 'function'
			? executor.execute.bind(executor)
			: typeof executor.query === 'function'
				? executor.query.bind(executor)
				: null;
	if (!run) return [];
	const result = await run(sql, params);
	const rows = Array.isArray(result) ? result[0] : undefined;
	return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

const PENDING_ADJUSTMENTS_SQL = `
	SELECT id, original_slip_id, target_month, amount, reason, created_by
	  FROM payroll_adjustments
	 WHERE employee_id = ? AND target_month = ? AND applied_slip_id IS NULL
	 ORDER BY id ASC`;

/**
 * The traced adjustments still waiting for this employee's slip in this
 * month (#515): rows a generation prices once, then marks applied to the
 * slip it inserted in the same transaction. Read-only; marking is the
 * writer's job. A null executor (no connection, nothing to read on) reads
 * as no pending adjustments.
 */
export async function loadPendingPayrollAdjustments(
	executor: PayrollTimeExecutor | AdjustmentExecutor | null | undefined,
	employeeId: number,
	month: string
): Promise<PayrollDraftAdjustmentItem[]> {
	if (!executor || !Number.isInteger(employeeId) || employeeId <= 0) {
		return [];
	}
	const rows = await adjustmentRows(
		executor as AdjustmentExecutor,
		PENDING_ADJUSTMENTS_SQL,
		[employeeId, `${monthKeyOf(month)}-01`]
	);
	return rows.map((row) => ({
		code: 'payroll_adjustment',
		label: 'Payroll adjustment',
		amount: Number(row.amount ?? 0),
		adjustment_id: Number(row.id),
		original_slip_id: Number(row.original_slip_id),
		target_month:
			row.target_month instanceof Date
				? row.target_month.toISOString().slice(0, 10)
				: String(row.target_month ?? '').slice(0, 10),
		reason: row.reason == null ? null : String(row.reason),
		created_by: row.created_by == null ? null : Number(row.created_by),
	}));
}

/**
 * Load and price one employee's draft for a month. `member` is the locked
 * roster member; `executor` is the caller's generation transaction (or
 * undefined for a standalone read). Options carry the #511/#512/#515 seams
 * plus the bonus flag through to the pure core.
 */
export async function loadPayrollDraftCalculation(
	executor: PayrollTimeExecutor | null | undefined,
	member: PayrollDraftMember,
	month: string,
	options: {
		includeBonus?: boolean;
		statutory?: PayrollDraftInput['statutory'];
		incomeTax?: PayrollDraftInput['incomeTax'];
		income_tax?: PayrollDraftInput['income_tax'];
		incomeTaxEvidence?: PayrollDraftInput['incomeTaxEvidence'];
		adjustments?: PayrollDraftInput['adjustments'];
	} = {}
): Promise<PayrollDraftResult> {
	const monthKey = monthKeyOf(month);

	// Deputation resolves before every time-based branch (#520): on the
	// caller's executor (the generation transaction holds the run and
	// employee locks, so the #519 lock order keeps this read from racing
	// an hours entry or confirmation), an active deployment prices the
	// confirmed report alone. No executor means no read is possible and
	// the draft prices as a regular month, exactly as a standalone read.
	let deployment: ClientDeploymentMonth | null = null;
	if (executor) {
		try {
			deployment = await readClientDeploymentForMonth(
				executor,
				member.employee_id,
				monthKey
			);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: 'Client deployment could not be loaded';
			const payTerms = payTermsOf(member.salary_profile);
			return {
				status: 'blocked',
				blockers: [
					{
						code: 'client_deployment_unavailable',
						message: `The client deployment for this employee could not be loaded: ${message}`,
						action:
							'Reload the preview; if it persists, report the unavailable client deployment.',
					},
				],
				pay_terms: payTerms,
				pay_basis: payTerms.pay_basis,
				slip: null,
				calculation_snapshot: null,
			};
		}
	}
	let deputation: PayrollDeputationEvidence | null = deployment
		? deputationEvidenceOf(deployment, monthKey)
		: null;
	if (!deputation && executor) {
		try {
			deputation = await readProjectManhoursDeputation(
				executor,
				member.employee_id,
				monthKey
			);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: 'Project manhours could not be loaded';
			const payTerms = payTermsOf(member.salary_profile);
			return {
				status: 'blocked',
				blockers: [
					{
						code: 'project_manhours_unavailable',
						message: `Project manhours for this employee could not be loaded: ${message}`,
						action:
							'Reload the preview; if it persists, report the unavailable project manhours.',
					},
				],
				pay_terms: payTerms,
				pay_basis: payTerms.pay_basis,
				slip: null,
				calculation_snapshot: null,
			};
		}
	}

	// #515 seam: a supplied adjustment list (including an explicit empty
	// one) is priced untouched; otherwise the traced pending rows for this
	// employee/month resolve on the caller's executor, independently of the
	// statutory/income-tax options. A failed read blocks by name instead
	// of silently dropping a correction.
	let adjustments: PayrollDraftAdjustmentItem[];
	if (options.adjustments !== undefined && options.adjustments !== null) {
		adjustments = options.adjustments;
	} else if (executor) {
		try {
			adjustments = await loadPendingPayrollAdjustments(
				executor,
				member.employee_id,
				`${monthKey}-01`
			);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: 'Payroll adjustments could not be loaded';
			const payTerms = payTermsOf(member.salary_profile);
			return {
				status: 'blocked',
				blockers: [
					{
						code: 'payroll_adjustments_unavailable',
						message: `Payroll adjustments for this employee could not be loaded: ${message}`,
						action:
							'Reload the preview; if it persists, report the unavailable payroll adjustments.',
					},
				],
				pay_terms: payTerms,
				pay_basis: payTerms.pay_basis,
				slip: null,
				calculation_snapshot: null,
			};
		}
	} else {
		adjustments = [];
	}

	// Office Contract monthly pay (#518) is calendar-only: the shared
	// predicate decides, classified time is never loaded for it, and an
	// empty day list prices coverage without inventing attendance. An
	// unavailable time load therefore cannot fail or skip these drafts;
	// terms, agreement-date, statutory and income-tax blockers still
	// surface through the calculator below. Every other basis keeps the
	// named `payroll_time_unavailable` blocker on a failed load.
	// Deputation (#520) skips the time load the same way: the confirmed
	// report already decided before this branch, and no internal time is
	// ever read for a deployed month.
	const calendarOnly =
		deputation !== null ||
		isOfficeContractPay({
			salaryType: member.salary_type,
			profile: member.salary_profile ?? null,
			payBasis: payTermsOf(member.salary_profile).pay_basis,
		});
	let time: PayrollTimeReview | null = null;
	if (!calendarOnly) {
		try {
			time = await loadPayrollTime(
				member.employee_id,
				monthKey,
				executor ?? undefined
			);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: 'Payroll time could not be loaded';
			const payTerms = payTermsOf(member.salary_profile);
			return {
				status: 'blocked',
				blockers: [
					{
						code: 'payroll_time_unavailable',
						message: `Payroll time for this employee could not be loaded: ${message}`,
						action:
							'Reload the preview; if it persists, report the unavailable payroll time.',
					},
				],
				pay_terms: payTerms,
				pay_basis: payTerms.pay_basis,
				slip: null,
				calculation_snapshot: null,
			};
		}
	}

	// Income-tax evidence (#512), resolved independently through the
	// supplied options: a supplied `incomeTax`/`income_tax` result wins
	// untouched, supplied `incomeTaxEvidence` is used as given, and only
	// otherwise is period evidence resolved from the executor's recorded
	// slips plus the HR opening row. An explicit profile percentage needs
	// no DB read (the pure core prices it ahead of slab evidence).
	const suppliedIncomeTax = options.incomeTax ?? options.income_tax;
	let incomeTaxEvidence = options.incomeTaxEvidence ?? null;
	if (
		suppliedIncomeTax === undefined &&
		incomeTaxEvidence === null &&
		!hasExplicitTaxPercentage(member.salary_profile)
	) {
		const resolved = await resolvePayrollIncomeTaxEvidence(
			executor,
			member.employee_id,
			monthKey,
			member.employment_start ?? null
		);
		incomeTaxEvidence = resolved.evidence;
	}

	return calculatePayrollDraft({
		month: `${monthKey}-01`,
		employee_id: member.employee_id,
		employee_code: member.employee_code ?? null,
		employee_name: member.name ?? null,
		profile_id: member.profile_id ?? null,
		profile_source: member.profile_source ?? null,
		salary_type: member.salary_type ?? null,
		employment_start: member.employment_start ?? null,
		employment_end: member.employment_end ?? null,
		employmentInvalid:
			time !== null
				? time.employment.invalid === true
				: member.issue === 'employment_dates_invalid' ||
					member.issue === 'employment_dates_missing',
		profile: member.salary_profile ?? null,
		monthlyComponents: monthlyEarningComponentsOf(member.salary_profile),
		days: time?.days ?? [],
		includeBonus: options.includeBonus === true,
		statutory: options.statutory ?? null,
		incomeTax: suppliedIncomeTax ?? null,
		incomeTaxEvidence,
		adjustments,
		deputation,
	});
}

/**
 * Stale saved slips for a month, with current time fingerprints loaded on
 * the caller's executor. Used by readiness (live drafts) and by Finalize
 * under the Payroll Run lock (#514).
 */
export async function loadStalePayrollEmployees(
	executor: PayrollTimeExecutor | null | undefined,
	month: string,
	members: readonly PayrollStaleMember[],
	slips: readonly PayrollStaleSlip[]
): Promise<PayrollStaleEmployee[]> {
	const monthKey = monthKeyOf(month);
	const memberById = new Map(
		members.map((member) => [Number(member.employee_id), member])
	);
	const timeFingerprints = new Map<number, string>();
	const incomeTaxFingerprints = new Map<number, string>();

	// Current deputation evidence (#520): resolved per slip employee on
	// the caller's executor — for Finalize that is inside the transaction
	// already holding the Payroll Run lock and the sorted Employee locks,
	// so the #519 lock order (run -> employee -> deployments -> reports)
	// guards the pending race: an hours entry, confirmation or new
	// deployment blocks on those locks first (and creation refuses a
	// locked run), so the evidence compared here cannot move between the
	// check and the close. Only slip employees are read, so other staff
	// and historical/finalized months are untouched. A failed read is
	// fail-closed unavailable evidence, never a silent pass. A successful
	// read with no covering deployment stores an explicit `null`, which
	// keeps an unstamped slip on its regular rules; with no executor the
	// map stays empty, so only stamped slips fail closed for that missing
	// context.
	const deputationByEmployee = new Map<
		number,
		PayrollDeputationEvidence | null
	>();
	if (executor) {
		const employeeIds = [
			...new Set(
				slips
					.map((slip) => Number(slip.employee_id))
					.filter((id) => Number.isInteger(id) && id > 0)
			),
		];
		for (const employeeId of employeeIds) {
			try {
				const deployment = await readClientDeploymentForMonth(
					executor,
					employeeId,
					monthKey
				);
				const projectManhours = deployment
					? null
					: await readProjectManhoursDeputation(executor, employeeId, monthKey);
				deputationByEmployee.set(
					employeeId,
					deployment
						? deputationEvidenceOf(deployment, monthKey)
						: projectManhours
				);
			} catch {
				deputationByEmployee.set(
					employeeId,
					unavailableDeputationEvidence(monthKey)
				);
			}
		}
	}

	for (const slip of slips) {
		const employeeId = Number(slip.employee_id);
		if (!Number.isInteger(employeeId) || timeFingerprints.has(employeeId)) {
			continue;
		}
		// Office Contract snapshots (#518) are priced from calendar
		// coverage, never classified time: load none and supply no time
		// fingerprint, so an unavailable/broken time source can neither
		// stale nor skip them. The pure comparison still applies the
		// agreement, terms, statutory, income-tax and adjustment checks
		// and the moved-employment-window `time_changed` rule.
		// Deputation slips (#520) and slips whose employee is currently
		// deployed load no classified time either: their current evidence
		// is the deployment read above, and a time fingerprint could only
		// stale them for a change that prices nothing.
		if (
			isOfficeContractSnapshot(slip) ||
			isDeputationSnapshot(slip) ||
			deputationByEmployee.get(employeeId)
		) {
			continue;
		}
		try {
			const time = await loadPayrollTime(
				employeeId,
				monthKey,
				executor ?? undefined
			);
			const member = memberById.get(employeeId);
			timeFingerprints.set(
				employeeId,
				payrollTimeFingerprint(
					time.days as unknown as Record<string, unknown>[],
					{
						month: `${monthKey}-01`,
						employmentStart:
							(member as PayrollDraftMember | undefined)?.employment_start ??
							time.employment.start,
						employmentEnd:
							(member as PayrollDraftMember | undefined)?.employment_end ??
							time.employment.end,
					}
				)
			);
		} catch (error) {
			// #514: evidence that cannot be loaded cannot prove the draft
			// current. Fingerprint the failure so the comparison names the
			// slip `time_changed` instead of silently passing it.
			const message =
				error instanceof Error ? error.message : 'Payroll time unavailable';
			timeFingerprints.set(employeeId, `unavailable:${message}`);
		}
	}

	// Current income-tax evidence fingerprints (#512): resolved per slip
	// employee on the same executor. Employees outside the roster members
	// keep only the snapshot checks. A failed evidence read is itself
	// evidence: its unavailable fingerprint differs from any priced
	// snapshot, so the draft reads stale instead of silently passing.
	for (const slip of slips) {
		const employeeId = Number(slip.employee_id);
		if (
			!Number.isInteger(employeeId) ||
			incomeTaxFingerprints.has(employeeId)
		) {
			continue;
		}
		const member = memberById.get(employeeId) as PayrollDraftMember | undefined;
		if (!member) continue;
		try {
			let evidence: PayrollIncomeTaxEvidence | null = null;
			if (!hasExplicitTaxPercentage(member.salary_profile)) {
				const resolved = await resolvePayrollIncomeTaxEvidence(
					executor,
					employeeId,
					monthKey,
					member.employment_start ?? null
				);
				evidence = resolved.evidence;
			}
			incomeTaxFingerprints.set(
				employeeId,
				incomeTaxEvidenceFingerprint({
					month: `${monthKey}-01`,
					profile: member.salary_profile ?? {},
					salaryType: member.salary_type ?? null,
					evidence,
				})
			);
		} catch {
			// #514: a failed evidence read fingerprints as unavailable, so the
			// draft reads `income_tax_changed` instead of silently passing.
			// (The resolver normally returns unavailable evidence itself; this
			// covers a throw before it can.)
			incomeTaxFingerprints.set(employeeId, 'payroll_tax_evidence_unavailable');
		}
	}

	// Pending adjustments are part of the current evidence: a correction
	// recorded after a draft was priced makes that draft stale until it is
	// explicitly regenerated with the adjustment priced once (#515).
	const pendingAdjustmentIdsByEmployee = new Map<number, readonly number[]>();
	if (executor) {
		const employeeIds = [
			...new Set(
				slips
					.map((slip) => Number(slip.employee_id))
					.filter((id) => Number.isInteger(id) && id > 0)
			),
		];
		for (const employeeId of employeeIds) {
			try {
				const pending = await loadPendingPayrollAdjustments(
					executor,
					employeeId,
					`${monthKey}-01`
				);
				pendingAdjustmentIdsByEmployee.set(
					employeeId,
					pending
						.map((item) => item.adjustment_id ?? 0)
						.filter((id) => Number.isInteger(id) && id > 0)
				);
			} catch {
				// #514: a failed adjustment read cannot prove the traced items
				// current — the sentinel id matches no priced item, so the
				// draft reads `adjustments_changed` (paid slips stay exempt).
				pendingAdjustmentIdsByEmployee.set(employeeId, [-1]);
			}
		}
	}

	return findStalePayrollEmployees({
		members,
		slips,
		timeFingerprints,
		incomeTaxFingerprints,
		pendingAdjustmentIdsByEmployee,
		deputationByEmployee,
	});
}
