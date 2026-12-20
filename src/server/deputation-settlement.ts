/**
 * Deputation Settlement (#522, ADR 0041): full client payment receipts and
 * the separate deputation payout.
 *
 * Finance records ONE full receipt per project and work month
 * (`client_payment_receipts`, unique on project/work year/work month).
 * Receipt is a separate event from billing close (ADR 0041): Finance may
 * record it before or after billing closes — including while a client
 * rate is still missing — and eligibility at payout time is decided by
 * the slip's stamp plus this exact project/month receipt under a
 * finalized run, never by a billing close. The receipt row is append-only: money
 * movement is never proved by editing it, so an exact retry (same receipt
 * date and reference) returns the recorded row with its original actor and
 * timestamp, and a different date or reference is a conflict. Recording a
 * receipt never marks any Payroll Slip paid — it only makes the slips whose
 * recorded deputation stamp names that exact project and work month
 * eligible for the separate HR payout below. A receipt for another month
 * or project releases nothing.
 *
 * Eligible deputation payout is decided solely from each slip's recorded
 * `calculation_snapshot.deputation` stamp (`src/lib/payroll-deputation.ts`)
 * read under the Payroll Run lock:
 *
 * - the stamp must parse (`deputationOfSnapshot`) and its `work_month` must
 *   be the slip's own month. A slip whose stamp is present but malformed
 *   or mismatched is fail-closed everywhere: regular payment already
 *   refuses it on stamp presence, and this module never offers it for
 *   payout — it is reported as unpayable, never silently regular.
 * - confirmed zero hours need no receipt (ADR 0041 explicit zero bypass);
 *   positive hours need a receipt for the stamp's exact project and month.
 * - regular slips (no stamp, including every legacy slip) are never in any
 *   payout bucket.
 *
 * The payout POST is an exact-list acknowledgement: HR names the eligible
 * slips it saw and the server pays exactly that set, re-derived under the
 * run lock in the same transaction. A list that no longer matches the
 * eligible set (stale consent, a newly eligible slip, a slip that lost or
 * never had eligibility) is refused 409 `deputation_payout_stale` and the
 * caller re-reads. The one replay exception is the repeated all-paid
 * request: when nothing is eligible any more and every acknowledged id is
 * already a paid deputation slip of the month, it answers success without
 * touching recorded payment dates, references or audit history.
 *
 * ## Lock ordering (shared with #519/#520/#521)
 *
 * Every writer here acquires locks inside the caller's transaction in the
 * order the billing module documents (`deputation-billing.ts` header):
 *
 * 0. the month's `payroll_runs` row (`SELECT ... FOR UPDATE`, when one
 *    exists; the payout refuses a missing or unfinalized run);
 * 1. the canonical `projects` row, for receipt writes only, via
 *    `lockDeputationBillingProjectRow` — this serializes receipt writers
 *    for the same project (and proves the project exists) under the same
 *    lock billing writes take; the receipt itself does not depend on any
 *    billing close.
 *
 * Because a receipt writer must take the run lock before it can insert,
 * receipts are stable while a payout holds the run lock: no receipt can
 * commit between the payout's eligibility reads and its guarded update.
 * The payout update itself is guarded by slip id, month, unpaid status and
 * an `EXISTS` finalized-run subquery (the mark-paid pattern), and each
 * newly paid slip gets a required `payroll_audit_logs` entry in the same
 * transaction, so a payout without its audit trail rolls back whole.
 *
 * This module never edits slips outside the deputation payout and never
 * reprices a slip: `net_pay` in every projection is the slip's recorded
 * figure.
 */

import {
	date,
	index,
	int,
	mysqlTable,
	timestamp,
	tinyint,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

import {
	deputationOfSnapshot,
	hasDeputationStamp,
} from '@/lib/payroll-deputation';
import { slipFigures } from '@/lib/payroll';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import {
	parseClientDeploymentMonth,
	type ClientDeploymentExecutor,
	type ParsedClientDeploymentMonth,
} from '@/server/client-deployments';
import {
	DeputationBillingError,
	lockDeputationBillingProjectRow,
} from '@/server/deputation-billing';
import {
	createDeputationRunRows,
	requireDeputationMonth,
	requireDeputationPositiveId,
	rowNumber,
	rowText,
	rowTimestamp,
	type DeputationDomainErrorFactory,
} from './deputation-rows';

export type DeputationSettlementExecutor = ClientDeploymentExecutor;

export class DeputationSettlementError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'DeputationSettlementError';
		this.status = status;
		this.code = code;
	}
}

/**
 * Drizzle mapping for the receipts table. Partial schema: the table is
 * authored by the custom forward migration
 * (`drizzle/*_deputation_receipts`), not generated from this file.
 */
export const clientPaymentReceipts = mysqlTable(
	'client_payment_receipts',
	{
		id: int('id').primaryKey().autoincrement(),
		/** Canonical numeric projects row key (see module header/migration). */
		projectId: int('project_id').notNull(),
		workYear: int('work_year').notNull(),
		workMonth: int('work_month').notNull(),
		/** Work month, YYYY-MM-01 — the same month payroll_slips.month uses. */
		month: date('month', { mode: 'string' }).notNull(),
		/** Full client payment date as recorded by Finance. */
		receiptDate: date('receipt_date', { mode: 'string' }).notNull(),
		/** Client payment reference; the receipt is full, never partial. */
		reference: varchar('reference', { length: 255 }).notNull(),
		recordedBy: int('recorded_by').notNull(),
		recordedAt: timestamp('recorded_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		isDelete: tinyint('isDelete').notNull().default(0),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [
		uniqueIndex('uk_client_payment_receipt_project_month').on(
			table.projectId,
			table.workYear,
			table.workMonth,
			table.isDelete
		),
		index('idx_client_payment_receipts_project_month').on(
			table.projectId,
			table.month,
			table.isDelete
		),
	]
);

/** One recorded full client receipt, in the wire shape the receipt route returns. */
export interface ClientPaymentReceipt {
	project_id: number;
	/** Work month, YYYY-MM. */
	month: string;
	/** Full receipt date, YYYY-MM-DD. */
	receipt_date: string;
	reference: string;
	recorded_by: number;
	recorded_at: string | null;
}

/** One slip in a payout projection: who is unpaid, and the recorded net. */
export interface DeputationPayoutSlip {
	id: number;
	name: string | null;
	employee_code: string | null;
	net_pay: number;
	/** Present for awaiting-receipt slips so Finance knows which receipt is missing. */
	project_id?: number;
	project_name?: string | null;
}

/**
 * The payout buckets for one month. `eligible` may be paid by the separate
 * payout; `awaiting_receipt` holds positive-hours slips whose exact
 * project/month has no receipt yet; `unpayable` holds stamped slips that
 * cannot prove eligibility now (malformed stamp, a work month that is not
 * the slip's own month, or no finalized Payroll Run for the month) — no
 * receipt alone can release them.
 */
export interface DeputationPayoutState {
	eligible: DeputationPayoutSlip[];
	awaiting_receipt: DeputationPayoutSlip[];
	unpayable: DeputationPayoutSlip[];
	paid_count: number;
}

export interface ReadDeputationPayoutInput {
	month: string;
}

export interface RecordDeputationPayoutInput {
	month: string;
	paymentDate: string;
	paymentReference?: string | null;
	acknowledged: boolean;
	slipIds: number[];
	actorId: number;
}

export interface DeputationPayoutResult {
	/** Work month, YYYY-MM-01 — the normalized slip month. */
	month: string;
	updated: number;
	already_paid: number;
	paid_count: number;
	is_paid: boolean;
	/** Slips this request newly paid; empty on an idempotent replay. */
	slip_ids: number[];
}

const MAX_REFERENCE_LENGTH = 255;

const deputationSettlementError: DeputationDomainErrorFactory = (
	status,
	code,
	message
) => new DeputationSettlementError(status, code, message);

const runRows = createDeputationRunRows(deputationSettlementError);

async function runStatement(
	executor: DeputationSettlementExecutor,
	sqlText: string,
	params: unknown[]
): Promise<{ affectedRows: number }> {
	const run = executor.query ?? executor.execute;
	if (!run) {
		throw new DeputationSettlementError(
			500,
			'executor_unavailable',
			'A database executor is required'
		);
	}
	const [result] = await run.call(executor, sqlText, params);
	const affected =
		result && typeof result === 'object' && 'affectedRows' in result
			? Number(result.affectedRows)
			: NaN;
	return { affectedRows: Number.isFinite(affected) ? affected : 0 };
}

function requirePositiveId(value: number, field: string): number {
	return requireDeputationPositiveId(value, field, deputationSettlementError);
}

function requireMonth(input: string): ParsedClientDeploymentMonth {
	return requireDeputationMonth(
		input,
		deputationSettlementError,
		parseClientDeploymentMonth
	);
}

/**
 * A real `YYYY-MM-DD` calendar date, or null. The date reaches a DATE
 * column, so `2026-02-31` must be refused here rather than coerced.
 */
function realCalendarDate(value: unknown): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const dateText = match[0];
	const parsed = new Date(`${dateText}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== dateText
		? null
		: dateText;
}

/** Lock step 0: the month's Payroll Run row, without refusing its status. */
async function lockPayrollRunForMonth(
	executor: DeputationSettlementExecutor,
	parsed: ParsedClientDeploymentMonth
): Promise<void> {
	await runRows(
		executor,
		`SELECT id FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1 FOR UPDATE`,
		[parsed.month, parsed.year]
	);
}

const RECEIPT_COLUMNS = `project_id,
       DATE_FORMAT(month, '%Y-%m-%d') AS month,
       DATE_FORMAT(receipt_date, '%Y-%m-%d') AS receipt_date,
       reference, recorded_by, recorded_at`;

async function readReceiptRow(
	executor: DeputationSettlementExecutor,
	projectId: number,
	parsed: ParsedClientDeploymentMonth
): Promise<ClientPaymentReceipt | null> {
	const rows = await runRows(
		executor,
		`SELECT ${RECEIPT_COLUMNS}
		 FROM client_payment_receipts
		 WHERE project_id = ? AND work_year = ? AND work_month = ?
		   AND isDelete = 0 LIMIT 1`,
		[projectId, parsed.year, parsed.month]
	);
	if (!rows[0]) return null;
	return {
		project_id: rowNumber(rows[0], 'project_id'),
		month: parsed.key,
		receipt_date: rowText(rows[0], 'receipt_date') ?? '',
		reference: rowText(rows[0], 'reference') ?? '',
		recorded_by: rowNumber(rows[0], 'recorded_by'),
		recorded_at: rowTimestamp(rows[0], 'recorded_at'),
	};
}

export interface ReadClientPaymentReceiptInput {
	projectId: number;
	month: string;
}

/**
 * The recorded full receipt for one project and work month, or null when
 * Finance has recorded none. Plain same-transaction read: it matches that
 * exact project and month only, so another month's receipt never answers
 * for this one.
 */
export async function readClientPaymentReceipt(
	executor: DeputationSettlementExecutor,
	input: ReadClientPaymentReceiptInput
): Promise<ClientPaymentReceipt | null> {
	const project = requirePositiveId(input.projectId, 'project_id');
	const parsed = requireMonth(input.month);
	return readReceiptRow(executor, project, parsed);
}

export interface RecordClientPaymentReceiptInput {
	projectId: number;
	month: string;
	receiptDate: string;
	reference: string;
	actorId: number;
	projectKeyColumn?: 'id' | 'project_id';
}

/**
 * Record the full client receipt for one project and work month. The
 * caller owns the transaction (the salary-write isolation the billing
 * close uses). Receipt is independent of billing close: no close is
 * required (or read) here, so Finance can record full payment even while
 * billing is still open, e.g. blocked on a missing client rate. The
 * project lock still proves the project exists and serializes receipt
 * writers. The receipt is appended once. An exact retry — same receipt
 * date and reference — returns the recorded row with its original actor;
 * a different date or reference is refused 409 `receipt_conflict` and the
 * recorded receipt stands.
 */
export async function recordClientPaymentReceipt(
	executor: DeputationSettlementExecutor,
	input: RecordClientPaymentReceiptInput
): Promise<ClientPaymentReceipt> {
	const project = requirePositiveId(input.projectId, 'project_id');
	const parsed = requireMonth(input.month);
	const actorId = requirePositiveId(input.actorId, 'actor_id');
	const receiptDate = realCalendarDate(input.receiptDate);
	if (!receiptDate) {
		throw new DeputationSettlementError(
			400,
			'invalid_receipt_date',
			'receipt_date must be a real calendar date (format: YYYY-MM-DD)'
		);
	}
	const reference = String(input.reference ?? '').trim();
	if (reference === '') {
		throw new DeputationSettlementError(
			400,
			'invalid_reference',
			'reference is required for a full client receipt'
		);
	}
	if (reference.length > MAX_REFERENCE_LENGTH) {
		throw new DeputationSettlementError(
			400,
			'invalid_reference',
			`reference must be at most ${MAX_REFERENCE_LENGTH} characters`
		);
	}

	await lockPayrollRunForMonth(executor, parsed);
	try {
		await lockDeputationBillingProjectRow(
			executor,
			project,
			input.projectKeyColumn === 'project_id' ? 'project_id' : 'id'
		);
	} catch (error) {
		// Callers of this module map one error type; the billing helpers'
		// refusal (missing project, unavailable executor) keeps its
		// status, code and message under the settlement name.
		if (error instanceof DeputationBillingError) {
			throw new DeputationSettlementError(
				error.status,
				error.code,
				error.message
			);
		}
		throw error;
	}

	const existing = await readReceiptRow(executor, project, parsed);
	if (existing) {
		if (
			existing.receipt_date === receiptDate &&
			existing.reference === reference
		) {
			return existing;
		}
		throw new DeputationSettlementError(
			409,
			'receipt_conflict',
			`Full client receipt for ${parsed.key} is already recorded with a different date or reference.`
		);
	}

	try {
		await runStatement(
			executor,
			`INSERT INTO client_payment_receipts
			   (project_id, work_year, work_month, month,
			    receipt_date, reference, recorded_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[
				project,
				parsed.year,
				parsed.month,
				parsed.date,
				receiptDate,
				reference,
				actorId,
			]
		);
	} catch (error) {
		// The unique key is the last guard if two writers ever race past the
		// project lock: an exact duplicate re-reads as the recorded receipt.
		const errorCode =
			error && typeof error === 'object' && 'code' in error
				? error.code
				: undefined;
		if (errorCode === 'ER_DUP_ENTRY') {
			const raced = await readReceiptRow(executor, project, parsed);
			if (
				raced &&
				raced.receipt_date === receiptDate &&
				raced.reference === reference
			) {
				return raced;
			}
			throw new DeputationSettlementError(
				409,
				'receipt_conflict',
				`Full client receipt for ${parsed.key} is already recorded with a different date or reference.`
			);
		}
		throw error;
	}

	const recorded = await readReceiptRow(executor, project, parsed);
	if (!recorded) {
		throw new DeputationSettlementError(
			500,
			'receipt_record_failed',
			'Client payment receipt could not be recorded'
		);
	}
	return recorded;
}

interface MonthSlipRow {
	id: number;
	employee_id: number;
	payment_status: string | null;
	payment_date: unknown;
	payment_reference: string | null;
	calculation_snapshot: unknown;
	name: string | null;
	employee_code: string | null;
	/** Raw row for `slipFigures`, whose net is the recorded figure. */
	figuresRow: Record<string, unknown>;
}

const SLIP_COLUMNS = `ps.id, ps.employee_id, ps.payment_status,
       ps.payment_date, ps.payment_reference, ps.calculation_snapshot,
       ps.net_pay, ps.total_earnings, ps.gross, ps.total_deductions,
       ps.basic, ps.da, ps.da_used,
       e.employee_id AS employee_code,
       CONCAT(e.first_name, ' ', e.last_name) AS name`;

/** Every slip of the month with its recorded stamp and employee identity. */
async function readMonthSlips(
	executor: DeputationSettlementExecutor,
	parsed: ParsedClientDeploymentMonth
): Promise<MonthSlipRow[]> {
	const rows = await runRows(
		executor,
		`SELECT ${SLIP_COLUMNS}
		 FROM payroll_slips ps
		 LEFT JOIN employees e ON e.id = ps.employee_id
		 WHERE ps.month = ?
		 ORDER BY ps.id`,
		[parsed.date]
	);
	return rows.map((row) => ({
		id: rowNumber(row, 'id'),
		employee_id: rowNumber(row, 'employee_id'),
		payment_status:
			row['payment_status'] === null || row['payment_status'] === undefined
				? null
				: String(row['payment_status']),
		payment_date: row['payment_date'],
		payment_reference:
			row['payment_reference'] === null ||
			row['payment_reference'] === undefined
				? null
				: String(row['payment_reference']),
		calculation_snapshot: row['calculation_snapshot'],
		name: rowText(row, 'name'),
		employee_code: rowText(row, 'employee_code'),
		figuresRow: row,
	}));
}

interface ClassifiedSlips {
	eligible: MonthSlipRow[];
	awaitingReceipt: MonthSlipRow[];
	unpayable: MonthSlipRow[];
	/** Paid slips carrying a deputation stamp (present, parseable or not). */
	paidStamped: MonthSlipRow[];
	/** Project from each parseable deputation stamp, keyed by slip id. */
	projectBySlipId: Map<number, number>;
}

/**
 * Bucket the month's stamped slips by recorded provenance alone. The stamp
 * must parse and name this slip's own month; positive hours then need the
 * exact project/month receipt, zero hours need none. Regular slips (no
 * stamp at all) fall in no bucket. A slip that would otherwise be eligible
 * still cannot be offered for payout while its Payroll Run is missing or
 * not finalized: with `runFinalized` false those slips land in
 * `unpayable`, never `eligible`, so a projection never advertises a payout
 * the POST would refuse.
 */
async function classifyDeputationSlips(
	executor: DeputationSettlementExecutor,
	parsed: ParsedClientDeploymentMonth,
	slips: MonthSlipRow[],
	runFinalized: boolean
): Promise<ClassifiedSlips> {
	const eligible: MonthSlipRow[] = [];
	const awaitingReceipt: MonthSlipRow[] = [];
	const unpayable: MonthSlipRow[] = [];
	const paidStamped: MonthSlipRow[] = [];
	const projectBySlipId = new Map<number, number>();
	const needsReceipt = new Map<number, MonthSlipRow[]>(); // project_id -> slips

	for (const slip of slips) {
		if (!hasDeputationStamp(slip.calculation_snapshot)) continue;
		const paid = slip.payment_status === 'paid';
		if (paid) paidStamped.push(slip);
		const stamp = deputationOfSnapshot(slip.calculation_snapshot);
		if (!stamp || stamp.work_month !== parsed.date) {
			// Fail closed: a stamped slip whose provenance cannot be parsed
			// or does not belong to this month can never be paid here, and
			// regular payment already refuses it — it stays unpaid, named.
			if (!paid) unpayable.push(slip);
			continue;
		}
		projectBySlipId.set(slip.id, stamp.project_id);
		if (paid) continue;
		if (stamp.confirmed_hours === 0) {
			if (runFinalized) {
				eligible.push(slip);
			} else {
				unpayable.push(slip);
			}
		} else {
			const group = needsReceipt.get(stamp.project_id) ?? [];
			group.push(slip);
			needsReceipt.set(stamp.project_id, group);
		}
	}

	for (const [projectId, group] of needsReceipt) {
		const receipt = await readReceiptRow(executor, projectId, parsed);
		if (receipt && runFinalized) {
			eligible.push(...group);
		} else if (receipt) {
			unpayable.push(...group);
		} else {
			awaitingReceipt.push(...group);
		}
	}

	const byId = (a: MonthSlipRow, b: MonthSlipRow) => a.id - b.id;
	eligible.sort(byId);
	awaitingReceipt.sort(byId);
	unpayable.sort(byId);
	paidStamped.sort(byId);
	return {
		eligible,
		awaitingReceipt,
		unpayable,
		paidStamped,
		projectBySlipId,
	};
}

function projectionOf(
	slip: MonthSlipRow,
	project?: { project_id: number; project_name: string | null }
): DeputationPayoutSlip {
	return {
		id: slip.id,
		name: slip.name,
		employee_code: slip.employee_code,
		net_pay: slipFigures(slip.figuresRow).net,
		...(project
			? { project_id: project.project_id, project_name: project.project_name }
			: {}),
	};
}

async function readProjectNames(
	executor: DeputationSettlementExecutor,
	projectIds: number[]
): Promise<Map<number, string | null>> {
	const names = new Map<number, string | null>();
	if (projectIds.length === 0) return names;
	const rows = await runRows(
		executor,
		`SELECT project_id, name FROM projects
		  WHERE project_id IN (${projectIds.map(() => '?').join(', ')})`,
		projectIds
	);
	for (const row of rows) {
		names.set(rowNumber(row, 'project_id'), rowText(row, 'name'));
	}
	return names;
}

/**
 * The payout buckets for one month, read from the slips' recorded stamps
 * and the exact project/month receipts. Plain reads (the receipt route's
 * append-only writer cannot delete a receipt, so a raced read can only
 * lag a just-recorded receipt by one refresh, never invent eligibility).
 * Eligibility additionally requires the month's Payroll Run to exist and
 * be finalized — the same gate the payout POST enforces under the run
 * lock — so a missing, draft or otherwise unfinalized run never projects
 * a slip as eligible, receipt or confirmed zero hours notwithstanding.
 */
export async function readDeputationPayoutState(
	executor: DeputationSettlementExecutor,
	input: ReadDeputationPayoutInput
): Promise<DeputationPayoutState> {
	const parsed = requireMonth(input.month);
	const runRowsForMonth = await runRows(
		executor,
		`SELECT status FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1`,
		[parsed.month, parsed.year]
	);
	const runFinalized =
		!!runRowsForMonth[0] &&
		String(runRowsForMonth[0]['status'] ?? '') === 'finalized';
	const slips = await readMonthSlips(executor, parsed);
	const classified = await classifyDeputationSlips(
		executor,
		parsed,
		slips,
		runFinalized
	);
	const awaitingProjectIds = [
		...new Set(
			classified.awaitingReceipt
				.map((slip) => classified.projectBySlipId.get(slip.id))
				.filter((id): id is number => id !== undefined)
		),
	];
	const projectNames = await readProjectNames(executor, awaitingProjectIds);
	return {
		eligible: classified.eligible.map((slip) => projectionOf(slip)),
		awaiting_receipt: classified.awaitingReceipt.map((slip) => {
			const projectId = classified.projectBySlipId.get(slip.id);
			return projectionOf(
				slip,
				projectId === undefined
					? undefined
					: {
							project_id: projectId,
							project_name: projectNames.get(projectId) ?? null,
						}
			);
		}),
		unpayable: classified.unpayable.map((slip) => projectionOf(slip)),
		paid_count: classified.paidStamped.length,
	};
}

function sameIdSet(a: number[], b: number[]): boolean {
	if (a.length !== b.length) return false;
	const sortedA = [...a].sort((x, y) => x - y);
	const sortedB = [...b].sort((x, y) => x - y);
	return sortedA.every((value, index) => value === sortedB[index]);
}

/** "Asha Rao (EMP011), Ravi Kumar (EMP012)" — the people a refusal names. */
function nameList(slips: MonthSlipRow[]): string {
	return slips
		.map(
			(slip) => `${slip.name ?? 'Unknown'} (${slip.employee_code ?? slip.id})`
		)
		.join(', ');
}

/**
 * Record the deputation payout for exactly the acknowledged eligible
 * slips. The caller owns the transaction; this module takes the month's
 * Payroll Run lock first (the existing run lock every payment path holds),
 * refuses a missing or unfinalized run, re-derives eligibility from the
 * recorded stamps and exact receipts under that lock, and pays only when
 * the acknowledged list still equals the eligible set. The guarded update
 * and the per-slip required audits commit together or not at all; slips
 * already paid keep their recorded dates and references untouched.
 */
export async function recordDeputationPayout(
	executor: DeputationSettlementExecutor,
	input: RecordDeputationPayoutInput
): Promise<DeputationPayoutResult> {
	const parsed = requireMonth(input.month);
	const paidOn = realCalendarDate(input.paymentDate);
	if (!paidOn) {
		throw new DeputationSettlementError(
			400,
			'invalid_payment_date',
			'payment_date must be a real calendar date (format: YYYY-MM-DD)'
		);
	}
	const actorId = requirePositiveId(input.actorId, 'actor_id');
	const referenceText = String(input.paymentReference ?? '').trim();
	const reference = referenceText === '' ? null : referenceText;

	if (input.acknowledged !== true) {
		throw new DeputationSettlementError(
			400,
			'acknowledgement_required',
			'Explicit acknowledgement of the outstanding deputation payout batch is required.'
		);
	}
	if (!Array.isArray(input.slipIds) || input.slipIds.length === 0) {
		throw new DeputationSettlementError(
			400,
			'invalid_input',
			'slip_ids must be a non-empty list of Payroll Slip ids'
		);
	}
	const requested: number[] = [];
	for (const raw of input.slipIds) {
		const id = requirePositiveId(raw, 'slip_ids');
		if (!requested.includes(id)) requested.push(id);
	}

	const runRowsResult = await runRows(
		executor,
		`SELECT id, status FROM payroll_runs
		 WHERE month = ? AND year = ? AND run_number = 1
		 LIMIT 1 FOR UPDATE`,
		[parsed.month, parsed.year]
	);
	const run = runRowsResult[0];
	if (!run) {
		throw new DeputationSettlementError(
			404,
			'payroll_run_not_found',
			`No Payroll Run exists for ${parsed.key}.`
		);
	}
	if (String(run['status'] ?? '') !== 'finalized') {
		throw new DeputationSettlementError(
			409,
			'payroll_run_not_finalized',
			`Deputation payout for ${parsed.key} cannot be recorded until its Payroll Run is finalized.`
		);
	}

	const slips = await readMonthSlips(executor, parsed);
	// The run lock above already proved this run finalized, so the POST
	// classification keeps the exact behavior it had before the GET gained
	// the same gate.
	const classified = await classifyDeputationSlips(
		executor,
		parsed,
		slips,
		true
	);
	const eligibleIds = classified.eligible.map((slip) => slip.id);
	const paidIds = new Set(classified.paidStamped.map((slip) => slip.id));
	const paidNow = slips.filter((slip) => slip.payment_status === 'paid').length;

	if (!sameIdSet(requested, eligibleIds)) {
		// The repeated all-paid request: nothing is eligible any more and
		// every acknowledged slip is already paid, so the payout already
		// recorded stands exactly as it was. Any other mismatch — a subset,
		// a newly eligible slip, an awaiting/unpayable/regular id — is
		// stale consent and must be re-acknowledged from a fresh read.
		const repeatedAllPaid =
			eligibleIds.length === 0 && requested.every((id) => paidIds.has(id));
		if (!repeatedAllPaid) {
			throw new DeputationSettlementError(
				409,
				'deputation_payout_stale',
				eligibleIds.length > 0
					? `The deputation payout list has changed. Eligible now: ${nameList(classified.eligible)}. Re-read the payout batch and acknowledge it again.`
					: `No deputation Payroll Slips are eligible for payout for ${parsed.key} yet — a positive-hours slip needs the full client receipt for its project and month first.`
			);
		}
		return {
			month: parsed.date,
			updated: 0,
			already_paid: requested.length,
			paid_count: classified.paidStamped.length,
			is_paid: slips.length > 0 && paidNow === slips.length,
			slip_ids: [],
		};
	}

	const changed = classified.eligible;
	const placeholders = changed.map(() => '?').join(', ');
	const update = await runStatement(
		executor,
		`UPDATE payroll_slips ps
		    SET ps.payment_status = 'paid',
		        ps.payment_date = ?,
		        ps.payment_reference = COALESCE(?, ps.payment_reference)
		  WHERE ps.month = ?
		    AND ps.id IN (${placeholders})
		    AND (ps.payment_status IS NULL OR ps.payment_status <> 'paid')
		    AND EXISTS (
		      SELECT 1 FROM payroll_runs r
		       WHERE r.month = MONTH(ps.month) AND r.year = YEAR(ps.month)
		         AND r.run_number = 1 AND r.status = 'finalized'
		    )`,
		[paidOn, reference, parsed.date, ...changed.map((slip) => slip.id)]
	);
	if (update.affectedRows !== changed.length) {
		// Nothing landed as acknowledged: the run stopped being finalized
		// between the check above and this write, so nothing is attributed.
		throw new DeputationSettlementError(
			409,
			'payroll_run_not_finalized',
			`Deputation payout for ${parsed.key} cannot be recorded until its Payroll Run is finalized.`
		);
	}

	// Per-slip audit in this same transaction, required: a payout whose
	// audit row cannot be written rolls back rather than paying untraced.
	// The audit helper speaks `execute`; adapt the caller's executor to it
	// so query-only executors audit on the same connection.
	const auditExecutor = {
		execute: async (sqlText: string, params?: unknown[]) => {
			const run = executor.query ?? executor.execute;
			if (!run) throw new Error('A database executor is required');
			return run.call(executor, sqlText, params);
		},
	};
	for (const slip of changed) {
		await recordPayrollAudit(auditExecutor, {
			entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
			entityId: slip.id,
			action: PAYROLL_AUDIT_ACTION.UPDATE,
			employeeId: slip.employee_id,
			month: parsed.month,
			year: parsed.year,
			performedBy: actorId,
			required: true,
			oldValues: auditSnapshot({
				payment_status: slip.payment_status,
				payment_date: slip.payment_date,
				payment_reference: slip.payment_reference,
			}),
			newValues: auditSnapshot({
				payment_status: 'paid',
				payment_date: paidOn,
				payment_reference: reference ?? slip.payment_reference,
			}),
		});
	}

	return {
		month: parsed.date,
		updated: changed.length,
		already_paid: 0,
		paid_count: classified.paidStamped.length + changed.length,
		is_paid: slips.length > 0 && paidNow + changed.length === slips.length,
		slip_ids: changed.map((slip) => slip.id),
	};
}
