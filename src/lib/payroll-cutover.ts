/**
 * The explicit payroll agreed-pay cutover (#486 story 12, ADR-0039).
 *
 * Payroll starts pricing from reviewed agreed terms only from one operator-
 * selected, unused month. With no cutover set every month keeps the historical
 * CTC × Logged Hours formula, so enabling the new rules cannot reprice earlier
 * payroll or infer terms from legacy labels. From the cutover month onward the
 * covering agreement must carry an explicit Pay Basis and agreed amount; a
 * legacy agreement is a named blocker, never a silent CTC fallback.
 *
 * The selection is one persistent singleton row so a write can lock exactly one
 * record. Every change is appended to `payroll_cutover_history` with its reason
 * and reviewer. `loadPayrollRunRoster` reads the boundary through this module,
 * so the Generate, Run readiness, Submit, and draft-review paths all price a
 * month from one rule.
 */

import { istDate } from '@/lib/work-periods';

export interface PayrollCutoverDb {
	execute(
		sql: string,
		params?: Array<string | number | boolean | null>
	): Promise<[unknown, unknown]>;
}

export type PayrollPricingRule = 'agreed' | 'legacy';

export interface PayrollCutoverSettings {
	configured: boolean;
	/** Normalized first-of-month `YYYY-MM-01`; null when not enabled. */
	month: string | null;
	reviewed_by: number | null;
	reviewed_at: string | null;
	reason: string | null;
}

export interface PayrollCutoverHistoryEntry {
	previous_month: string | null;
	cutover_month: string | null;
	reason: string;
	reviewed_by: number | null;
	reviewed_at: string | null;
}

export interface PayrollCutoverUsage {
	/** Normalized first-of-month `YYYY-MM-01`. */
	month: string;
	source: 'run' | 'slips';
}

export interface PayrollCutoverBlocker {
	code: string;
	message: string;
}

export interface PayrollCutoverReview {
	month: string | null;
	ok: boolean;
	blockers: PayrollCutoverBlocker[];
	usage_after: PayrollCutoverUsage | null;
}

export interface PayrollCutoverSaveResult {
	ok: boolean;
	status: number;
	code: string | null;
	error: string | null;
	changed: boolean;
	settings: PayrollCutoverSettings;
	review: PayrollCutoverReview | null;
}

const CUTOVER_MONTH_PATTERN = /^(\d{4})-(\d{2})(?:-01)?$/;
const MONTH_PATTERN = /^(\d{4})-(\d{2})-01$/;

function firstRow(value: unknown): Record<string, unknown> | null {
	const rows = Array.isArray(value) ? value : [];
	const row = rows[0];
	return row && typeof row === 'object' && !Array.isArray(row)
		? (row as Record<string, unknown>)
		: null;
}

function integer(value: unknown): number | null {
	const parsed = Number(value);
	return Number.isInteger(parsed) ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
	const parsed = integer(value);
	return parsed !== null && parsed > 0 ? parsed : null;
}

function text(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = String(value).trim();
	return trimmed ? trimmed : null;
}

/** A DATE column as `YYYY-MM-DD`, never a locale-formatted string. */
function dateText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
	return match ? match[1] : null;
}

/** A DATETIME column as `YYYY-MM-DD HH:MM:SS` for the JSON boundary. */
function dateTimeText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 19).replace('T', ' ');
	}
	const match = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(
		String(value).trim()
	);
	return match ? match[1].replace('T', ' ') : null;
}

function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** `YYYY-MM-DD` → `YYYY-MM` for messages that never need the day. */
export function payrollMonthLabel(month: string | null): string {
	return month ? month.slice(0, 7) : '—';
}

/**
 * Accept `YYYY-MM` or `YYYY-MM-01` and normalize to the first of the month.
 * Empty input means "not enabled". A value that is not a calendar month throws,
 * so a typo is a caller error rather than a silently ignored setting.
 */
export function normalizePayrollCutoverMonth(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = String(value).trim();
	if (!trimmed) return null;
	const match = CUTOVER_MONTH_PATTERN.exec(trimmed);
	const monthNumber = Number(match?.[2]);
	if (!match || monthNumber < 1 || monthNumber > 12) {
		throw new RangeError(
			`Invalid payroll cutover month "${trimmed}" — expected YYYY-MM or YYYY-MM-01`
		);
	}
	return `${match[1]}-${match[2]}-01`;
}

/** The first day of the month `count` months after `month`. */
export function addPayrollMonths(month: string, count: number): string {
	const match = MONTH_PATTERN.exec(month);
	if (!match) {
		throw new RangeError(
			`Invalid payroll month "${month}" — expected YYYY-MM-01`
		);
	}
	const index = Number(match[1]) * 12 + (Number(match[2]) - 1) + count;
	const year = Math.floor(index / 12);
	const monthNumber = (index % 12) + 1;
	return `${String(year).padStart(4, '0')}-${String(monthNumber).padStart(
		2,
		'0'
	)}-01`;
}

/**
 * True when the selected cutover month governs `month`. A null cutover turns
 * the new rules off for every month; equality is inclusive, so the selected
 * month itself is the first agreed-terms month.
 */
export function cutoverApplies(
	cutoverMonth: string | null,
	month: string
): boolean {
	const cutover = dateText(cutoverMonth);
	const target = dateText(month);
	return cutover !== null && target !== null && target >= cutover;
}

/** The pricing rule a month must use: reviewed terms or the legacy formula. */
export function payrollPricingRule(
	cutoverMonth: string | null,
	month: string
): PayrollPricingRule {
	return cutoverApplies(cutoverMonth, month) ? 'agreed' : 'legacy';
}

/** Map the singleton row to the settings DTO. */
function cutoverSettings(row: Record<string, unknown>): PayrollCutoverSettings {
	const rawMonth = row.cutover_month;
	const month = dateText(rawMonth);
	if (rawMonth !== null && rawMonth !== undefined && month === null) {
		throw new Error(
			'payroll_cutover.cutover_month is not a valid date — correct the cutover setting before running payroll'
		);
	}
	return {
		configured: month !== null,
		month,
		reviewed_by: positiveInteger(row.reviewed_by),
		reviewed_at: dateTimeText(row.reviewed_at),
		reason: text(row.reason),
	};
}

const CUTOVER_COLUMNS = `cutover_month, reviewed_by, reviewed_at, reason`;

/** Read the current cutover without locking it. */
export async function loadPayrollCutover(
	db: PayrollCutoverDb
): Promise<PayrollCutoverSettings> {
	const [rows] = await db.execute(
		`SELECT ${CUTOVER_COLUMNS}
       FROM payroll_cutover
      WHERE id = 1
      LIMIT 1`
	);
	const row = firstRow(rows);
	if (!row) {
		throw new Error(
			'payroll_cutover is not initialized — apply the payroll cutover migration before running payroll'
		);
	}
	return cutoverSettings(row);
}

/**
 * Read and lock the singleton cutover row.
 *
 * Write transactions that price a month take the shared lock before the
 * Payroll Run row, so a cutover change either lands before they read the rule
 * or waits for them. The cutover command takes the exclusive lock and then
 * validates the unused month under SERIALIZABLE, which blocks a concurrent
 * first Generate from inserting a run in the selected month.
 */
export async function lockPayrollCutover(
	db: PayrollCutoverDb,
	options: { shared?: boolean } = {}
): Promise<PayrollCutoverSettings> {
	const [rows] = await db.execute(
		`SELECT ${CUTOVER_COLUMNS}
       FROM payroll_cutover
      WHERE id = 1
      LIMIT 1 ${options.shared ? 'LOCK IN SHARE MODE' : 'FOR UPDATE'}`
	);
	const row = firstRow(rows);
	if (!row) {
		throw new Error(
			'payroll_cutover is not initialized — apply the payroll cutover migration before running payroll'
		);
	}
	return cutoverSettings(row);
}

/** The latest first, bounded so the read cannot grow without limit. */
export async function loadPayrollCutoverHistory(
	db: PayrollCutoverDb,
	limit = 10
): Promise<PayrollCutoverHistoryEntry[]> {
	const bounded = Math.max(1, Math.min(50, Math.trunc(limit) || 10));
	const [rows] = await db.execute(
		`SELECT previous_month, cutover_month, reason, reviewed_by, reviewed_at
       FROM payroll_cutover_history
      ORDER BY id DESC
      LIMIT ${bounded}`
	);
	return (Array.isArray(rows) ? rows : []).flatMap((value) => {
		if (!value || typeof value !== 'object') return [];
		const row = value as Record<string, unknown>;
		const reviewedAt = dateTimeText(row.reviewed_at);
		if (reviewedAt === null) return [];
		return [
			{
				previous_month: dateText(row.previous_month),
				cutover_month: dateText(row.cutover_month),
				reason: text(row.reason) ?? '',
				reviewed_by: positiveInteger(row.reviewed_by),
				reviewed_at: reviewedAt,
			},
		];
	});
}

/** Whether the month already carries an Accent financial close. */
async function isPayrollMonthClosed(
	db: PayrollCutoverDb,
	month: string
): Promise<boolean> {
	const [rows] = await db.execute(
		`SELECT 1
       FROM financial_close_snapshots
      WHERE month = ? AND status = 'closed' AND isDelete = 0
      LIMIT 1`,
		[month]
	);
	return Array.isArray(rows) && rows.length > 0;
}

/**
 * The earliest Payroll Run or Payroll Slip at or after `month`, or null.
 * A run and a slip in the same month report the run first.
 */
export async function findPayrollUsageAtOrAfter(
	db: PayrollCutoverDb,
	month: string
): Promise<PayrollCutoverUsage | null> {
	const match = MONTH_PATTERN.exec(month);
	if (!match) {
		throw new RangeError(
			`Invalid payroll month "${month}" — expected YYYY-MM-01`
		);
	}
	const year = Number(match[1]);
	const monthNumber = Number(match[2]);

	const [runRows] = await db.execute(
		`SELECT year, month
       FROM payroll_runs
      WHERE year > ? OR (year = ? AND month >= ?)
      ORDER BY year ASC, month ASC
      LIMIT 1`,
		[year, year, monthNumber]
	);
	const run = firstRow(runRows);
	const runMonth =
		run &&
		Number.isInteger(Number(run.year)) &&
		Number(run.month) >= 1 &&
		Number(run.month) <= 12
			? `${String(run.year).padStart(4, '0')}-${String(
					Number(run.month)
				).padStart(2, '0')}-01`
			: null;

	const [slipRows] = await db.execute(
		`SELECT month
       FROM payroll_slips
      WHERE month >= ?
      ORDER BY month ASC
      LIMIT 1`,
		[month]
	);
	const slipMonth = dateText(firstRow(slipRows)?.month);

	if (runMonth && slipMonth) {
		return slipMonth < runMonth
			? { month: slipMonth, source: 'slips' }
			: { month: runMonth, source: 'run' };
	}
	if (runMonth) return { month: runMonth, source: 'run' };
	if (slipMonth) return { month: slipMonth, source: 'slips' };
	return null;
}

/** The latest month that has any Payroll Run or Payroll Slip, or null. */
export async function latestPayrollUsageMonth(
	db: PayrollCutoverDb
): Promise<string | null> {
	const [runRows] = await db.execute(
		`SELECT year, month
       FROM payroll_runs
      ORDER BY year DESC, month DESC
      LIMIT 1`
	);
	const run = firstRow(runRows);
	const runMonth =
		run &&
		Number.isInteger(Number(run.year)) &&
		Number(run.month) >= 1 &&
		Number(run.month) <= 12
			? `${String(run.year).padStart(4, '0')}-${String(
					Number(run.month)
				).padStart(2, '0')}-01`
			: null;

	const [slipRows] = await db.execute(
		`SELECT month
       FROM payroll_slips
      ORDER BY month DESC
      LIMIT 1`
	);
	const slipMonth = dateText(firstRow(slipRows)?.month);

	if (runMonth && slipMonth) return slipMonth > runMonth ? slipMonth : runMonth;
	return runMonth ?? slipMonth;
}

/**
 * The month after the latest payroll usage — the operator's suggested first
 * unused month. With no payroll yet, the current IST month is the first month
 * that could start the new rules once it has ended.
 */
export async function firstUnusedPayrollMonth(
	db: PayrollCutoverDb,
	now: number = Date.now()
): Promise<string> {
	const latest = await latestPayrollUsageMonth(db);
	if (latest) return addPayrollMonths(latest, 1);
	return `${istDate(now).slice(0, 7)}-01`;
}

/**
 * Validate a candidate cutover month without writing it.
 *
 * The selected month must have no Payroll Run and no Payroll Slip, must not be
 * financially closed, and no later month may carry payroll usage. The last rule
 * is what makes the month the *first* unused one: records before it keep their
 * recorded figures and the historical formula, and no later month is repriced
 * by moving the boundary behind it.
 */
export async function reviewPayrollCutoverMonth(
	db: PayrollCutoverDb,
	month: string
): Promise<PayrollCutoverReview> {
	const normalized = normalizePayrollCutoverMonth(month);
	if (normalized === null) {
		throw new RangeError('A payroll cutover month is required');
	}
	const label = payrollMonthLabel(normalized);
	const blockers: PayrollCutoverBlocker[] = [];

	const [runRows] = await db.execute(
		`SELECT id, status
       FROM payroll_runs
      WHERE month = ? AND year = ?
      LIMIT 1`,
		[Number(normalized.slice(5, 7)), Number(normalized.slice(0, 4))]
	);
	const run = firstRow(runRows);
	if (run) {
		const status = text(run.status);
		blockers.push({
			code: 'payroll_cutover_month_used',
			message: `${label} already has a Payroll Run${
				status ? ` (${status})` : ''
			}; choose the first month with no payroll history.`,
		});
	} else {
		const [slipRows] = await db.execute(
			`SELECT COUNT(*) AS total
         FROM payroll_slips
        WHERE month = ?`,
			[normalized]
		);
		const total = Number(firstRow(slipRows)?.total ?? 0);
		if (total > 0) {
			blockers.push({
				code: 'payroll_cutover_month_has_slips',
				message: `${label} already has ${total} Payroll Slip${
					total === 1 ? '' : 's'
				}; choose the first month with no payroll history.`,
			});
		}
	}

	if (await isPayrollMonthClosed(db, normalized)) {
		blockers.push({
			code: 'payroll_cutover_month_closed',
			message: `${label} is financially closed, so payroll cannot start there.`,
		});
	}

	const usageAfter = await findPayrollUsageAtOrAfter(
		db,
		addPayrollMonths(normalized, 1)
	);
	if (usageAfter) {
		const usageLabel = payrollMonthLabel(usageAfter.month);
		blockers.push({
			code: 'payroll_cutover_later_history',
			message: `${usageLabel} already has payroll ${
				usageAfter.source === 'run' ? 'runs' : 'slips'
			}; the cutover month must come after every month with payroll history.`,
		});
	}

	return {
		month: normalized,
		ok: blockers.length === 0,
		blockers,
		usage_after: usageAfter,
	};
}

function saveFailure(
	status: number,
	code: string,
	error: string,
	settings: PayrollCutoverSettings,
	review: PayrollCutoverReview | null
): PayrollCutoverSaveResult {
	return {
		ok: false,
		status,
		code,
		error,
		changed: false,
		settings,
		review,
	};
}

/**
 * Select, move, or clear the cutover month.
 *
 * The caller owns the transaction and the exclusive row lock (see
 * `lockPayrollCutover`) and runs it under SERIALIZABLE so the unused-month
 * checks and the write cannot interleave with a first Generate. A change always
 * records the reviewer, the reason, and the superseded month in the append-only
 * history; re-selecting the same month is a no-op, not a new review.
 */
export async function savePayrollCutover(
	db: PayrollCutoverDb,
	input: {
		month: string | null;
		reason: string;
		actorId: number;
		now?: Date;
	}
): Promise<PayrollCutoverSaveResult> {
	const current = await lockPayrollCutover(db);
	const reason = String(input.reason ?? '').trim();
	const actorId = positiveInteger(input.actorId);
	if (actorId === null) {
		throw new Error('A payroll cutover review requires a User Account');
	}
	if (!reason) {
		return saveFailure(
			422,
			'payroll_cutover_reason_required',
			'A reason is required when selecting, moving, or clearing the payroll cutover month.',
			current,
			null
		);
	}

	const reviewedAt = databaseDateTime(input.now ?? new Date());
	const desired = normalizePayrollCutoverMonth(input.month);

	if (desired === null) {
		if (!current.configured) {
			return {
				ok: true,
				status: 200,
				code: null,
				error: null,
				changed: false,
				settings: current,
				review: null,
			};
		}
		// Clearing turns every future month back to the historical formula.
		// Refuse while any month from the current boundary carries payroll:
		// those runs and slips were reviewed under agreed terms.
		const usage = await findPayrollUsageAtOrAfter(db, current.month as string);
		if (usage) {
			return saveFailure(
				409,
				'payroll_cutover_in_use',
				`Payroll already has ${
					usage.source === 'run' ? 'a run' : 'slips'
				} in ${payrollMonthLabel(
					usage.month
				)}; the cutover cannot be cleared while a month from it carries payroll.`,
				current,
				{
					month: null,
					ok: false,
					blockers: [
						{
							code: 'payroll_cutover_in_use',
							message: `${payrollMonthLabel(
								usage.month
							)} already has payroll recorded under the agreed-terms boundary.`,
						},
					],
					usage_after: usage,
				}
			);
		}

		await db.execute(
			`UPDATE payroll_cutover
          SET cutover_month = NULL,
              reviewed_by = ?,
              reviewed_at = ?,
              reason = ?
        WHERE id = 1`,
			[actorId, reviewedAt, reason]
		);
		await recordCutoverHistory(db, {
			previous: current.month,
			next: null,
			reason,
			actorId,
			reviewedAt,
		});
		return {
			ok: true,
			status: 200,
			code: null,
			error: null,
			changed: true,
			settings: {
				configured: false,
				month: null,
				reviewed_by: actorId,
				reviewed_at: reviewedAt,
				reason,
			},
			review: null,
		};
	}

	const review = await reviewPayrollCutoverMonth(db, desired);
	if (!review.ok) {
		return saveFailure(
			409,
			'payroll_cutover_refused',
			`The payroll cutover month cannot be ${payrollMonthLabel(
				desired
			)}: ${review.blockers.map((blocker) => blocker.message).join(' ')}`,
			current,
			review
		);
	}

	if (current.month === desired) {
		return {
			ok: true,
			status: 200,
			code: null,
			error: null,
			changed: false,
			settings: current,
			review,
		};
	}

	await db.execute(
		`UPDATE payroll_cutover
        SET cutover_month = ?,
            reviewed_by = ?,
            reviewed_at = ?,
            reason = ?
      WHERE id = 1`,
		[desired, actorId, reviewedAt, reason]
	);
	await recordCutoverHistory(db, {
		previous: current.month,
		next: desired,
		reason,
		actorId,
		reviewedAt,
	});

	return {
		ok: true,
		status: 200,
		code: null,
		error: null,
		changed: true,
		settings: {
			configured: true,
			month: desired,
			reviewed_by: actorId,
			reviewed_at: reviewedAt,
			reason,
		},
		review,
	};
}

async function recordCutoverHistory(
	db: PayrollCutoverDb,
	input: {
		previous: string | null;
		next: string | null;
		reason: string;
		actorId: number;
		reviewedAt: string;
	}
): Promise<void> {
	await db.execute(
		`INSERT INTO payroll_cutover_history
        (previous_month, cutover_month, reason, reviewed_by, reviewed_at)
       VALUES (?, ?, ?, ?, ?)`,
		[input.previous, input.next, input.reason, input.actorId, input.reviewedAt]
	);
}
