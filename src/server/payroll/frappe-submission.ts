/**
 * Per-slip Frappe submission and cancellation (ADR-0039, ADR-0040).
 *
 * A Frappe-priced Payroll Slip is submitted by stamping
 * `payroll_slips.frappe_submitted_at` (DATETIME(3) NULL); NULL is also the
 * draft marker, so no slip status column is needed. Cancellation is the
 * Accent equivalent of Frappe's docstatus-2 cancel: the marker is cleared
 * and the slip returns to the draft pool, where the existing
 * delete/generate writers can replace it (those writers must refuse a
 * still-submitted row — that guard lives in their routes, not here).
 *
 * Every attempt runs under its own SAVEPOINT on the caller's transaction
 * connection. A negative net pay, a failed marker write, or a failed
 * required audit rolls back to that savepoint only: the slip stays
 * unsubmitted with a named reason while the other slips submit. Callers
 * decide completion — Finalize returns 409 without throwing so the
 * transaction commits the intended partial result, and Reopen rethrows so
 * a failed cancellation audit undoes the whole reopen.
 *
 * Allocation freezing is deliberately NOT done here: `freezeMonthAllocations`
 * freezes the whole month in the completing finalize transaction, once.
 * Partial submissions post no allocation and record no salary use.
 *
 * Queries use the caller's mysql2 `execute` surface (the Payroll routes'
 * fixture mocks are execute-shaped, and savepoints/audits must run on the
 * same transaction connection), with every value bound as a parameter.
 */

import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import type { SalaryStoreDb } from '@/lib/salary-profile-store';
import {
	consumeFrappePayrollCorrections,
	detachConsumedFrappePayrollCorrections,
} from './frappe-corrections';

export type FrappeSubmissionDb = SalaryStoreDb;

export interface FrappeSlipCandidate {
	id: number;
	employee_id: number;
	employee_code?: string | null;
	name?: string | null;
	net_pay?: string | number | null;
	gross?: string | number | null;
	total_earnings?: string | number | null;
	total_deductions?: string | number | null;
	total_employer_contributions?: string | number | null;
	payment_status?: string | null;
	/** Already-stamped marker when the caller's read selected it. */
	frappe_submitted_at?: string | null;
	/** Pricing snapshot when the caller's read selected it (`correctionIds` inside). */
	frappe_snapshot?: unknown;
	/** Correction ids already extracted from the snapshot by the caller. */
	correctionIds?: readonly number[];
}

export interface FrappeSubmittedSlip {
	slip_id: number;
	employee_id: number;
	employee_code: string | null;
	name: string | null;
	frappe_submitted_at: string;
	already_submitted: boolean;
}

export interface FrappeUnsubmittedSlip {
	slip_id: number | null;
	employee_id: number;
	employee_code: string | null;
	name: string | null;
	reason: string;
	reason_label: string;
	net_pay?: number;
}

export interface FrappeCancelledSlip {
	slip_id: number;
	employee_id: number;
	employee_code: string | null;
	name: string | null;
	net_pay: number | null;
	frappe_submitted_at: string;
}

interface SubmissionRejection {
	reason: string;
	reasonLabel: string;
}

class FrappeSubmissionError extends Error {
	constructor(
		readonly rejection: SubmissionRejection,
		message: string
	) {
		super(message);
	}
}

/** `YYYY-MM-DD HH:mm:ss.SSS` in server-local time, for DATETIME(3). */
export function frappeTimestamp(now = new Date()): string {
	const pad = (value: number, length = 2) =>
		String(value).padStart(length, '0');
	return (
		`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
		`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
		`.${pad(now.getMilliseconds(), 3)}`
	);
}

function affectedRowsOf(result: [unknown, unknown]): number {
	const head = result[0] as { affectedRows?: unknown } | undefined;
	const value = Number(head?.affectedRows ?? 0);
	return Number.isFinite(value) ? value : 0;
}

function savepointName(prefix: string, slipId: number): string {
	if (!Number.isInteger(slipId) || slipId <= 0) {
		throw new Error(`Invalid Payroll Slip id for savepoint: ${slipId}`);
	}
	return `${prefix}_${slipId}`;
}

/** The figures a required audit preserves, exactly as stored (never repriced). */
function slipFiguresOf(
	slip: Partial<Record<keyof FrappeSlipCandidate, unknown>>
) {
	const figures: Record<string, unknown> = {
		id: slip.id,
		employee_id: slip.employee_id,
	};
	for (const column of [
		'gross',
		'total_earnings',
		'total_deductions',
		'net_pay',
		'total_employer_contributions',
		'payment_status',
	] as const) {
		if (slip[column] !== undefined) figures[column] = slip[column];
	}
	return figures;
}

/** Snapshot `correctionIds` (absent = none priced into this draft). */
function correctionIdsOf(value: unknown): number[] {
	const parsed = parseSnapshot(value);
	if (!parsed || typeof parsed !== 'object' || !('correctionIds' in parsed)) {
		return [];
	}
	const ids = parsed.correctionIds;
	if (!Array.isArray(ids)) return [];
	const seen = new Set<number>();
	const result: number[] = [];
	for (const id of ids) {
		const numeric = Number(id);
		if (Number.isInteger(numeric) && numeric > 0 && !seen.has(numeric)) {
			seen.add(numeric);
			result.push(numeric);
		}
	}
	return result;
}

function parseSnapshot(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		return JSON.parse(value.toString('utf8')) as unknown;
	}
	if (typeof value === 'string') {
		try {
			return JSON.parse(value) as unknown;
		} catch {
			return value;
		}
	}
	return value;
}

export interface SubmitFrappeSlipsOptions {
	/** First-of-month date (`YYYY-MM-01`) the slips belong to. */
	month: string;
	/** Ready slips only — completeness gaps are the caller's to name. */
	slips: readonly FrappeSlipCandidate[];
	runId: number;
	monthNumber: number;
	year: number;
	performedBy: number | null;
	now?: () => Date;
}

/**
 * Submit each ready slip under its own savepoint. Already-submitted slips
 * are skipped (idempotent re-finalize) and reported with their stored
 * marker; failures roll back to their savepoint and are named, never
 * thrown, so the caller's transaction can commit the good submissions.
 */
export async function submitFrappeSlips(
	db: FrappeSubmissionDb,
	{
		month,
		slips,
		runId,
		monthNumber,
		year,
		performedBy,
		now,
	}: SubmitFrappeSlipsOptions
): Promise<{
	submitted: FrappeSubmittedSlip[];
	unsubmitted: FrappeUnsubmittedSlip[];
}> {
	const submitted: FrappeSubmittedSlip[] = [];
	const unsubmitted: FrappeUnsubmittedSlip[] = [];
	if (slips.length === 0) return { submitted, unsubmitted };

	const [markerRows] = await db.execute(
		`SELECT id, frappe_submitted_at, frappe_snapshot FROM payroll_slips
      WHERE month = ? ORDER BY id`,
		[month]
	);
	const markers = new Map<
		number,
		{ submittedAt: string | null; correctionIds: number[] }
	>();
	for (const row of Array.isArray(markerRows)
		? (markerRows as Record<string, unknown>[])
		: []) {
		const marker = row.frappe_submitted_at;
		markers.set(Number(row.id), {
			submittedAt: marker == null ? null : String(marker),
			correctionIds: correctionIdsOf(row.frappe_snapshot),
		});
	}

	for (const slip of slips) {
		const identity = {
			slip_id: Number(slip.id),
			employee_id: Number(slip.employee_id),
			employee_code: slip.employee_code ?? null,
			name: slip.name ?? null,
		};
		const existing =
			markers.get(Number(slip.id))?.submittedAt ??
			slip.frappe_submitted_at ??
			null;
		if (existing != null) {
			submitted.push({
				...identity,
				frappe_submitted_at: String(existing),
				already_submitted: true,
			});
			continue;
		}

		const savepoint = savepointName('frappe_submit', Number(slip.id));
		try {
			await db.execute(`SAVEPOINT ${savepoint}`);
			const net = Number(slip.net_pay);
			if (Number.isFinite(net) && net < 0) {
				throw new FrappeSubmissionError(
					{
						reason: 'negative_net_pay',
						reasonLabel: `negative net pay ${slip.net_pay} cannot be submitted`,
					},
					'negative net pay'
				);
			}
			const stampedAt = frappeTimestamp(now ? now() : new Date());
			const [updateResult] = await db.execute(
				`UPDATE payroll_slips
          SET frappe_submitted_at = ?
        WHERE id = ? AND frappe_submitted_at IS NULL`,
				[stampedAt, Number(slip.id)]
			);
			if (affectedRowsOf([updateResult, undefined]) !== 1) {
				throw new FrappeSubmissionError(
					{
						reason: 'submission_conflict',
						reasonLabel: 'was submitted or changed by another request',
					},
					'submission conflict'
				);
			}
			// Corrections priced into this slip are consumed in the same
			// savepoint, after the mark: a consumption conflict rolls the
			// mark back and names this slip, others still submit.
			const snapshotIds = correctionIdsOf(slip.frappe_snapshot);
			await consumeFrappePayrollCorrections(db, {
				employeeId: Number(slip.employee_id),
				targetMonth: month,
				slipId: Number(slip.id),
				correctionIds:
					slip.correctionIds ??
					(snapshotIds.length > 0
						? snapshotIds
						: (markers.get(Number(slip.id))?.correctionIds ?? [])),
			});
			const figures = slipFiguresOf(slip);
			await recordPayrollAudit(db, {
				entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
				entityId: Number(slip.id),
				action: PAYROLL_AUDIT_ACTION.UPDATE,
				employeeId: Number(slip.employee_id),
				payrollRunId: runId,
				month: monthNumber,
				year,
				performedBy,
				oldValues: { ...figures, frappe_submitted_at: null },
				newValues: { ...figures, frappe_submitted_at: stampedAt },
				required: true,
			});
			await db.execute(`RELEASE SAVEPOINT ${savepoint}`);
			submitted.push({
				...identity,
				frappe_submitted_at: stampedAt,
				already_submitted: false,
			});
		} catch (error) {
			// A deadlock or a failed rollback can destroy the transaction
			// boundary. Do not continue unless this attempt is isolated.
			await db.execute(`ROLLBACK TO SAVEPOINT ${savepoint}`);
			await db.execute(`RELEASE SAVEPOINT ${savepoint}`);
			const rejection: SubmissionRejection =
				error instanceof FrappeSubmissionError
					? error.rejection
					: {
							reason: 'submission_failed',
							reasonLabel:
								error instanceof Error ? error.message : 'submission failed',
						};
			const entry: FrappeUnsubmittedSlip = {
				...identity,
				reason: rejection.reason,
				reason_label: rejection.reasonLabel,
			};
			const net = Number(slip.net_pay);
			if (Number.isFinite(net)) entry.net_pay = net;
			unsubmitted.push(entry);
		}
	}
	return { submitted, unsubmitted };
}

export interface CancelFrappeSlipsOptions {
	/** First-of-month date (`YYYY-MM-01`) the slips belong to. */
	month: string;
	runId: number;
	monthNumber: number;
	year: number;
	performedBy: number | null;
}

/**
 * Cancel every submitted Frappe slip of the month: required audit first
 * (exact stored figures and parsed `frappe_snapshot` provenance), then the
 * marker is cleared — the slip row, allocations, salary-use evidence and
 * saved rosters all survive for the route and audit history to reason
 * about. Any failure rolls back to the slip's savepoint and rethrows, so
 * the caller's transaction undoes the whole reopen rather than leaving a
 * draft run holding half-cancelled slips.
 */
export async function cancelFrappeSubmittedSlips(
	db: FrappeSubmissionDb,
	{ month, runId, monthNumber, year, performedBy }: CancelFrappeSlipsOptions
): Promise<FrappeCancelledSlip[]> {
	const [rows] = await db.execute(
		`SELECT ps.id, ps.employee_id, ps.gross, ps.total_earnings,
              ps.total_deductions, ps.net_pay, ps.total_employer_contributions,
              ps.payment_status, ps.frappe_snapshot, ps.frappe_submitted_at,
              e.employee_id AS employee_code,
              CONCAT(e.first_name, ' ', e.last_name) AS name
       FROM payroll_slips ps
       LEFT JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?
        AND ps.frappe_snapshot IS NOT NULL
        AND ps.frappe_submitted_at IS NOT NULL
      ORDER BY ps.id`,
		[month]
	);
	const slips = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
	const cancelled: FrappeCancelledSlip[] = [];

	for (const slip of slips) {
		const slipId = Number(slip.id);
		const savepoint = savepointName('frappe_cancel', slipId);
		try {
			await db.execute(`SAVEPOINT ${savepoint}`);
			await recordPayrollAudit(db, {
				entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
				entityId: slipId,
				action: PAYROLL_AUDIT_ACTION.CANCEL,
				employeeId: Number(slip.employee_id),
				payrollRunId: runId,
				month: monthNumber,
				year,
				performedBy,
				oldValues: {
					...slipFiguresOf(slip),
					employee_code: slip.employee_code ?? null,
					name: slip.name ?? null,
					frappe_snapshot: parseSnapshot(slip.frappe_snapshot),
					frappe_submitted_at:
						slip.frappe_submitted_at == null
							? null
							: String(slip.frappe_submitted_at),
				},
				newValues: { frappe_submitted_at: null, status: 'cancelled' },
				required: true,
			});
			// Detach consumed corrections before the marker clears, inside the
			// same savepoint: a failed detach keeps the slip submitted.
			await detachConsumedFrappePayrollCorrections(db, { slipId });
			const [updateResult] = await db.execute(
				`UPDATE payroll_slips
          SET frappe_submitted_at = NULL
        WHERE id = ? AND frappe_submitted_at IS NOT NULL`,
				[slipId]
			);
			if (affectedRowsOf([updateResult, undefined]) !== 1) {
				throw new Error(
					`Payroll Slip ${slipId} was not submitted when its cancellation landed`
				);
			}
			await db.execute(`RELEASE SAVEPOINT ${savepoint}`);
		} catch (error) {
			try {
				await db.execute(`ROLLBACK TO SAVEPOINT ${savepoint}`);
				await db.execute(`RELEASE SAVEPOINT ${savepoint}`);
			} catch {
				// See submitFrappeSlips: the caller still owns the outcome.
			}
			throw error;
		}
		const net = Number(slip.net_pay);
		cancelled.push({
			slip_id: slipId,
			employee_id: Number(slip.employee_id),
			employee_code:
				slip.employee_code == null ? null : String(slip.employee_code),
			name: slip.name == null ? null : String(slip.name),
			net_pay: Number.isFinite(net) ? net : null,
			frappe_submitted_at: String(slip.frappe_submitted_at),
		});
	}
	return cancelled;
}
