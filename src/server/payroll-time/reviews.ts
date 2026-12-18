/**
 * HR payroll-time confirmation persistence.
 *
 * One row per employee/month/day records who confirmed fallback minutes or
 * a genuine zero, the minutes accepted, and the fingerprint of the inputs
 * the confirmation was made against. Re-confirming a day after its inputs
 * changed replaces the row; clearing a day removes it. The classifier
 * (`classify.ts`) decides whether a stored confirmation is still valid.
 */

import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { query as poolQuery } from '@/utils/database';
import { payrollTimeReviews } from './db-schema';
import {
	payrollDaysConfirmable,
	type PayrollTimeConfirmation,
	type PayrollTimeDay,
	type PayrollTimeOutcome,
} from './classify';

export class PayrollTimeError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'PayrollTimeError';
		this.status = status;
		this.code = code;
	}
}

/** Minimal executor surface shared by the pool helper and a transaction. */
export interface PayrollTimeExecutor {
	query(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
}

type DbRow = Record<string, unknown>;

function rowText(row: DbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	return String(value);
}

function rowNumber(row: DbRow, key: string): number {
	const value = row[key];
	const num = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(num) ? num : 0;
}

async function runQuery(
	executor: PayrollTimeExecutor | null | undefined,
	sql: string,
	params: unknown[]
): Promise<DbRow[]> {
	const [rows] = executor
		? await executor.query(sql, params)
		: await poolQuery(sql, params);
	return rows as DbRow[];
}

/** Stored confirmations for one employee/month, keyed by work date. */
export async function readPayrollTimeConfirmations(
	executor: PayrollTimeExecutor | null | undefined,
	employeeId: number,
	month: string
): Promise<Record<string, PayrollTimeConfirmation>> {
	const rows = await runQuery(
		executor,
		`SELECT DATE_FORMAT(r.work_date, '%Y-%m-%d') AS work_date,
		        r.outcome, r.minutes, r.input_fingerprint,
		        r.confirmed_by, r.confirmed_at, r.note,
		        u.username AS confirmed_by_name
		 FROM payroll_time_reviews r
		 LEFT JOIN users u ON u.id = r.confirmed_by
		 WHERE r.employee_id = ? AND r.month = ?
		 ORDER BY r.work_date`,
		[employeeId, `${month}-01`]
	);

	const byDate: Record<string, PayrollTimeConfirmation> = {};
	for (const row of rows) {
		const date = rowText(row, 'work_date');
		const outcome = rowText(row, 'outcome');
		if (!date || (outcome !== 'fallback' && outcome !== 'zero')) continue;
		const confirmedAt = row['confirmed_at'];
		byDate[date] = {
			outcome,
			minutes: rowNumber(row, 'minutes'),
			input_fingerprint: rowText(row, 'input_fingerprint') ?? '',
			confirmed_by: rowNumber(row, 'confirmed_by'),
			confirmed_by_name: rowText(row, 'confirmed_by_name'),
			confirmed_at:
				confirmedAt instanceof Date
					? confirmedAt.toISOString()
					: String(confirmedAt ?? ''),
			note: rowText(row, 'note'),
		};
	}
	return byDate;
}

export interface ConfirmPayrollTimeInput {
	employeeId: number;
	month: string;
	actorUserId: number;
	outcome: PayrollTimeOutcome;
	/** One YYYY-MM-DD day, or undefined to confirm every eligible day. */
	date?: string;
	note?: string | null;
}

/**
 * The minutes a confirmation accepts for a classified day: the fallback
 * candidate for `fallback`, zero for `zero`. Callers must only pass days
 * `payrollDaysConfirmable` accepts for the outcome.
 */
export function confirmationMinutes(
	candidateMinutes: number | null,
	outcome: PayrollTimeOutcome
): number {
	return outcome === 'fallback' ? (candidateMinutes ?? 0) : 0;
}

/**
 * Resolve which classified days a confirmation applies to, or throw the
 * route-facing error naming the problem. Pure over the classified month so
 * the write path and its tests share one rule. A dated request may target
 * any confirmable day; an undated zero confirmation applies only to days
 * whose time is missing, so a bulk action can never zero fallback time.
 */
export function selectConfirmationTargets(
	days: PayrollTimeDay[],
	outcome: PayrollTimeOutcome,
	date: string | undefined
): PayrollTimeDay[] {
	const eligible = days
		.filter((day) => payrollDaysConfirmable(day, outcome))
		// Bulk zero means "zero the missing days". Zeroing an attendance
		// fallback day stays a deliberate per-day decision, never bulk.
		.filter(
			(day) =>
				date !== undefined || outcome !== 'zero' || day.source === 'missing'
		);
	if (date !== undefined) {
		const target = eligible.find((day) => day.date === date);
		if (!target) {
			throw new PayrollTimeError(
				422,
				'day_not_confirmable',
				`${date} cannot be confirmed as ${outcome === 'fallback' ? 'fallback time' : 'zero time'} in its current state`
			);
		}
		return [target];
	}
	if (eligible.length === 0) {
		throw new PayrollTimeError(
			422,
			'nothing_to_confirm',
			`No days are waiting to be confirmed as ${outcome === 'fallback' ? 'fallback time' : 'zero time'}`
		);
	}
	return eligible;
}

/**
 * Upsert one day's confirmation through Drizzle over the caller's
 * shared-pool connection. The caller owns transaction boundaries.
 */
export async function writePayrollTimeConfirmation(
	executor: PayrollTimeExecutor,
	input: {
		employeeId: number;
		month: string;
		date: string;
		outcome: PayrollTimeOutcome;
		minutes: number;
		inputFingerprint: string;
		actorUserId: number;
		note: string | null;
	}
): Promise<void> {
	const db = drizzle({
		client: executor as unknown as PoolConnection,
	});
	const confirmation = {
		outcome: input.outcome,
		minutes: input.minutes,
		inputFingerprint: input.inputFingerprint,
		confirmedBy: input.actorUserId,
		note: input.note,
	};
	await db
		.insert(payrollTimeReviews)
		.values({
			employeeId: input.employeeId,
			month: `${input.month}-01`,
			workDate: input.date,
			...confirmation,
		})
		.onDuplicateKeyUpdate({
			set: {
				...confirmation,
				confirmedAt: sql`CURRENT_TIMESTAMP`,
				updatedAt: sql`CURRENT_TIMESTAMP`,
			},
		});
}

/** Remove one day's confirmation (HR undo). Idempotent. */
export async function clearPayrollTimeConfirmation(
	executor: PayrollTimeExecutor,
	employeeId: number,
	month: string,
	date: string
): Promise<void> {
	const db = drizzle({
		client: executor as unknown as PoolConnection,
	});
	await db
		.delete(payrollTimeReviews)
		.where(
			and(
				eq(payrollTimeReviews.employeeId, employeeId),
				eq(payrollTimeReviews.month, `${month}-01`),
				eq(payrollTimeReviews.workDate, date)
			)
		);
}
