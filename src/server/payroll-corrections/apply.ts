import type { PoolConnection } from 'mysql2/promise';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import { R, toNumber } from '@/lib/money';
import {
	ADDITIONAL_SALARY_SETTLEMENT,
	ADDITIONAL_SALARY_STATUS,
	additionalSalarySnapshot,
	additionalSalaryTotals,
	correctionSettlement,
	pricedFromWithAdditionalSalaries,
	type AdditionalSalaryLine,
	type AdditionalSalaryTotals,
} from '@/lib/payroll-corrections';
import { slipComponentTotals } from '@/lib/payroll-slip-lines';
import {
	parsePricedFrom,
	type PricedAdditionalSalary,
	type PricedFrom,
} from '@/lib/payroll-slip-provenance';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { payrollSlipAdjustments } from './db-schema';

/**
 * Additional Salary application (#496, ADR-0039).
 *
 * A Payroll Correction's line is reserved by the draft that prices it and
 * applied by that slip's submission at most once. The reservation is the
 * exactly-once claim: two drafts cannot reserve the same line, and the unique
 * `payroll_slip_adjustments.additional_salary_id` is the database backstop.
 *
 * Draft generation and recalculation call `syncDraftAdditionalSalaries`, which
 * rebuilds the slip's totals from its component columns plus its current lines.
 * That makes a retry, a reprice, or a released line idempotent: the totals are
 * derived, never incremented in place. Submission calls
 * `applyAdditionalSalariesOnSubmission` inside the slip's savepoint.
 */

type Db = PoolConnection;
type Row = Record<string, unknown>;

const rowsOf = (result: unknown): Row[] => {
	if (Array.isArray(result)) {
		if (Array.isArray(result[0])) return result[0] as Row[];
		return result as Row[];
	}
	if (
		result &&
		typeof result === 'object' &&
		'rows' in result &&
		Array.isArray(result.rows)
	) {
		return result.rows as Row[];
	}
	return [];
};

const dateText = (value: unknown): string => {
	if (value === null || value === undefined || value === '') return '';
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}
	return String(value).slice(0, 10);
};

const idOrNull = (value: unknown): number | null => {
	const number = Number(value);
	return Number.isInteger(number) && number > 0 ? number : null;
};

function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

const LINE_SELECT = sql`
	SELECT a.id, a.payroll_correction_id, a.employee_id,
	       DATE_FORMAT(a.destination_month, '%Y-%m-%d') AS destination_month,
	       a.component, a.component_kind, a.amount, a.currency, a.status,
	       a.settlement_state, a.settlement_reason, a.reserved_slip_id,
	       a.applied_slip_id,
	       DATE_FORMAT(c.source_month, '%Y-%m-%d') AS source_month,
	       c.reason,
	       CONCAT(e.first_name, ' ', e.last_name) AS employee_name,
	       e.employee_id AS employee_code
	  FROM payroll_additional_salaries a
	  JOIN payroll_corrections c ON c.id = a.payroll_correction_id
	  JOIN employees e ON e.id = a.employee_id
`;

function mapLine(row: Row): AdditionalSalaryLine {
	return {
		id: Number(row.id),
		payroll_correction_id: Number(row.payroll_correction_id),
		employee_id: Number(row.employee_id),
		employee_name: row.employee_name ? String(row.employee_name) : null,
		employee_code: row.employee_code ? String(row.employee_code) : null,
		destination_month: dateText(row.destination_month),
		component: String(row.component ?? ''),
		component_kind:
			row.component_kind === 'deduction' ? 'deduction' : 'earning',
		amount: String(row.amount ?? '0.00'),
		currency: String(row.currency ?? 'INR'),
		status: String(row.status ?? ADDITIONAL_SALARY_STATUS.PENDING),
		settlement_state: String(
			row.settlement_state ?? ADDITIONAL_SALARY_SETTLEMENT.PAYROLL
		),
		settlement_reason: row.settlement_reason
			? String(row.settlement_reason)
			: null,
		reserved_slip_id: idOrNull(row.reserved_slip_id),
		applied_slip_id: idOrNull(row.applied_slip_id),
		source_month: dateText(row.source_month),
		reason: row.reason ? String(row.reason) : null,
	};
}

async function linesWhere(
	db: Db,
	where: SQL,
	forUpdate = false
): Promise<AdditionalSalaryLine[]> {
	const result = await drizzle({ client: db }).execute(
		sql`${LINE_SELECT}
		  WHERE ${where}
		  ORDER BY a.id${forUpdate ? sql` FOR UPDATE` : sql``}`
	);
	return rowsOf(result).map(mapLine);
}

/** A bound SQL list for `IN (...)`; callers own the non-empty guard. */
const sqlList = (values: readonly unknown[]): SQL =>
	sql.join(
		values.map((value) => sql`${value}`),
		sql`, `
	);

const numericIds = (values: readonly unknown[]): number[] => [
	...new Set(
		values
			.map((value) => idOrNull(value))
			.filter((value): value is number => value !== null)
	),
];

const snapshotIds = (recorded: PricedFrom | null): number[] =>
	(recorded?.additional_salaries ?? [])
		.map((line) => idOrNull(line.additional_salary_id))
		.filter((id): id is number => id !== null);

/** The Additional Salary lines a draft or submitted slip priced. */
export async function loadAdditionalSalaryLinesForSlips(
	db: Db,
	slips: readonly Row[]
): Promise<Map<number, AdditionalSalaryLine[]>> {
	const slipIds = numericIds(slips.map((slip) => slip.id));
	const bySlip = new Map<number, AdditionalSalaryLine[]>();
	const snapshotByLine = new Map<number, number>();
	const recordedIds: number[] = [];
	for (const slip of slips) {
		const slipId = idOrNull(slip.id);
		if (slipId === null) continue;
		for (const lineId of snapshotIds(parsePricedFrom(slip.priced_from))) {
			recordedIds.push(lineId);
			if (!snapshotByLine.has(lineId)) snapshotByLine.set(lineId, slipId);
		}
	}
	if (slipIds.length === 0) return bySlip;

	const clauses: SQL[] = [];
	if (recordedIds.length > 0) {
		clauses.push(sql`a.id IN (${sqlList(recordedIds)})`);
	}
	clauses.push(sql`a.reserved_slip_id IN (${sqlList(slipIds)})`);
	clauses.push(sql`a.applied_slip_id IN (${sqlList(slipIds)})`);

	const lines = await linesWhere(db, sql.join(clauses, sql` OR `));
	for (const line of lines) {
		const direct =
			line.applied_slip_id !== null
				? line.applied_slip_id
				: line.reserved_slip_id;
		const slipId =
			direct !== null && slipIds.includes(direct)
				? direct
				: (snapshotByLine.get(Number(line.id)) ?? null);
		if (slipId === null) continue;
		const list = bySlip.get(slipId) ?? [];
		list.push(line);
		bySlip.set(slipId, list);
	}
	for (const list of bySlip.values()) {
		list.sort((left, right) => left.id - right.id);
	}
	return bySlip;
}

/** One slip's priced lines, including a released line its snapshot still holds. */
export async function loadAdditionalSalaryLinesForSlip(
	db: Db,
	slip: Row
): Promise<AdditionalSalaryLine[]> {
	const loaded = await loadAdditionalSalaryLinesForSlips(db, [slip]);
	return loaded.get(Number(slip.id)) ?? [];
}

/** The lines that could price these Employees' destination month. */
export async function loadAdditionalSalaryLinesForMonth(
	db: Db,
	employeeIds: readonly unknown[],
	month: string
): Promise<Map<number, AdditionalSalaryLine[]>> {
	const ids = numericIds(employeeIds);
	const byEmployee = new Map<number, AdditionalSalaryLine[]>();
	if (ids.length === 0) return byEmployee;
	const lines = await linesWhere(
		db,
		sql`a.employee_id IN (${sqlList(ids)})
		  AND a.destination_month = ${month}
		  AND a.status IN ('pending','reserved','applied')`
	);
	for (const line of lines) {
		const list = byEmployee.get(line.employee_id) ?? [];
		list.push(line);
		byEmployee.set(line.employee_id, list);
	}
	return byEmployee;
}

export interface AdditionalSalaryEligibility {
	eligible: boolean;
	settlement_state: string;
	settlement_reason: string | null;
}

/** The active-employee guard applied every time a line is priced or applied. */
async function currentSettlement(
	db: Db,
	employeeId: number,
	month: string
): Promise<AdditionalSalaryEligibility> {
	const result = await drizzle({ client: db }).execute(
		sql`SELECT status, exit_date, isDelete FROM employees WHERE id = ${employeeId} LIMIT 1`
	);
	const employee = rowsOf(result)[0];
	if (!employee) {
		return {
			eligible: false,
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: 'former_employee',
		};
	}
	const settlement = correctionSettlement(employee, month);
	return {
		eligible:
			settlement.settlement_state === ADDITIONAL_SALARY_SETTLEMENT.PAYROLL,
		settlement_state: settlement.settlement_state,
		settlement_reason: settlement.settlement_reason,
	};
}

export interface DraftAdditionalSalarySync {
	lines: AdditionalSalaryLine[];
	snapshot: PricedAdditionalSalary[];
	totals: AdditionalSalaryTotals;
	priced_from: unknown;
	changed: boolean;
}

/**
 * Rebuild one draft's Additional Salary lines and totals exactly once.
 *
 * Existing reservations for this slip are released and the eligible lines are
 * reserved again, then totals are derived from the slip's component columns.
 * A retry therefore cannot double-add; a line added after generation is picked
 * up by the next recalculation; and an Employee who is no longer active has
 * their pending line moved to finance settlement instead of being paid.
 */
export async function syncDraftAdditionalSalaries(
	db: Db,
	input: {
		slipId: number;
		employeeId: number;
		month: string;
		slip?: Row;
		now?: Date;
	}
): Promise<DraftAdditionalSalarySync> {
	const now = databaseDateTime(input.now ?? new Date());
	let slip = input.slip ?? null;
	if (!slip) {
		const slipResult = await drizzle({ client: db }).execute(
			sql`SELECT * FROM payroll_slips WHERE id = ${input.slipId} LIMIT 1 FOR UPDATE`
		);
		slip = rowsOf(slipResult)[0] ?? null;
		if (!slip) {
			throw new Error(`Payroll Slip ${input.slipId} not found`);
		}
	}
	const recorded = parsePricedFrom(slip.priced_from);
	const recordedRows = recorded?.additional_salaries ?? [];
	const current = await linesWhere(
		db,
		sql`a.employee_id = ${input.employeeId}
		  AND a.destination_month = ${input.month}
		  AND a.status IN ('pending','reserved','applied')`,
		true
	);
	if (recordedRows.length === 0 && current.length === 0) {
		return {
			lines: [],
			snapshot: [],
			totals: additionalSalaryTotals(slipComponentTotals(slip), []),
			priced_from: slip.priced_from,
			changed: false,
		};
	}
	const settlement = await currentSettlement(db, input.employeeId, input.month);
	const reservedToSlip = current.filter(
		(line) =>
			line.status === ADDITIONAL_SALARY_STATUS.RESERVED &&
			Number(line.reserved_slip_id) === Number(input.slipId)
	);
	const applicable = settlement.eligible
		? current.filter(
				(line) =>
					line.settlement_state === ADDITIONAL_SALARY_SETTLEMENT.PAYROLL &&
					(line.status === ADDITIONAL_SALARY_STATUS.PENDING ||
						(line.status === ADDITIONAL_SALARY_STATUS.RESERVED &&
							Number(line.reserved_slip_id) === Number(input.slipId)))
			)
		: [];
	const changed =
		applicable.length > 0 ||
		recordedRows.length > 0 ||
		reservedToSlip.length > 0 ||
		(!settlement.eligible &&
			current.some(
				(line) =>
					line.settlement_state === ADDITIONAL_SALARY_SETTLEMENT.PAYROLL &&
					line.status === ADDITIONAL_SALARY_STATUS.PENDING
			));

	const base = slipComponentTotals(slip);
	if (!changed) {
		return {
			lines: [],
			snapshot: [],
			totals: additionalSalaryTotals(base, []),
			priced_from: slip.priced_from,
			changed: false,
		};
	}

	if (!settlement.eligible) {
		await drizzle({ client: db }).execute(
			sql`UPDATE payroll_additional_salaries
			    SET status = 'pending',
			        reserved_slip_id = NULL,
			        reserved_at = NULL,
			        settlement_state = ${ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT},
			        settlement_reason = ${settlement.settlement_reason}
			  WHERE employee_id = ${input.employeeId}
			    AND destination_month = ${input.month}
			    AND status IN ('pending','reserved')
			    AND settlement_state = 'payroll'`
		);
	} else {
		await drizzle({ client: db }).execute(
			sql`UPDATE payroll_additional_salaries
			    SET status = 'pending',
			        reserved_slip_id = NULL,
			        reserved_at = NULL
			  WHERE reserved_slip_id = ${input.slipId}
			    AND status = 'reserved'`
		);
		for (const line of applicable) {
			const [updated] = await drizzle({ client: db }).execute(
				sql`UPDATE payroll_additional_salaries
				    SET status = 'reserved',
				        reserved_slip_id = ${input.slipId},
				        reserved_at = ${now}
				  WHERE id = ${line.id}
				    AND settlement_state = 'payroll'
				    AND status IN ('pending','reserved')
				    AND (reserved_slip_id IS NULL OR reserved_slip_id = ${input.slipId})`
			);
			if (
				Number((updated as { affectedRows?: number })?.affectedRows ?? 0) !== 1
			) {
				throw new Error(
					`Additional Salary line ${line.id} could not be reserved by Payroll Slip ${input.slipId}`
				);
			}
		}
	}

	const snapshot = additionalSalarySnapshot(applicable);
	const totals = additionalSalaryTotals(base, applicable);
	const pricedFrom = pricedFromWithAdditionalSalaries(
		slip.priced_from,
		applicable
	);
	await drizzle({ client: db }).execute(
		sql`UPDATE payroll_slips
		    SET total_earnings = ${R(totals.total_earnings).toFixed(2)},
		        total_deductions = ${R(totals.total_deductions).toFixed(2)},
		        net_pay = ${R(totals.net_pay).toFixed(2)},
		        employer_cost = ${R(totals.employer_cost).toFixed(2)},
		        priced_from = ${pricedFrom}
		  WHERE id = ${input.slipId}`
	);
	return {
		lines: applicable,
		snapshot,
		totals,
		priced_from: pricedFrom,
		changed: true,
	};
}

export type AdditionalSalaryApplyResult =
	| { ok: true; lines: AdditionalSalaryLine[] }
	| { ok: false; code: string; label: string };

const applyFailure = (
	code: string,
	label: string
): AdditionalSalaryApplyResult => ({
	ok: false,
	code,
	label,
});

const lineDescription = (line: { component: string; source_month: string }) =>
	`${line.component || 'Additional Salary'} from ${line.source_month || 'the source month'}`;

/**
 * Reserve and apply exactly the lines the draft priced, in the slip savepoint.
 *
 * Any new pending line, missing line, inactive Employee, or figure mismatch is
 * a named refusal so submission cannot silently skip a correction or pay one
 * twice. The caller rolls the savepoint back on refusal.
 */
export async function applyAdditionalSalariesOnSubmission(
	db: Db,
	input: {
		slip: Row;
		month: string;
		actorId: number | null;
		payrollRunId?: number | null;
		period?: { monthNumber: number; year: number } | null;
		now?: Date;
	}
): Promise<AdditionalSalaryApplyResult> {
	const slipId = Number(input.slip.id);
	const employeeId = Number(input.slip.employee_id);
	const historical = parsePricedFrom(input.slip.priced_from);
	const recorded = historical?.additional_salaries ?? [];
	const recordedIds = new Set(snapshotIds(historical));
	const current = await linesWhere(
		db,
		sql`a.employee_id = ${employeeId}
		  AND a.destination_month = ${input.month}
		  AND a.status IN ('pending','reserved','applied')`,
		true
	);
	const byId = new Map(current.map((line) => [Number(line.id), line]));
	const added = current.filter(
		(line) =>
			line.settlement_state === ADDITIONAL_SALARY_SETTLEMENT.PAYROLL &&
			line.status === ADDITIONAL_SALARY_STATUS.PENDING &&
			!recordedIds.has(Number(line.id))
	);
	const unrecordedReserved = current.filter(
		(line) =>
			line.status === ADDITIONAL_SALARY_STATUS.RESERVED &&
			Number(line.reserved_slip_id) === slipId &&
			!recordedIds.has(Number(line.id))
	);
	const unrecorded = [...added, ...unrecordedReserved];
	// The inactive-Employee refusal belongs to the correction this slip would
	// actually pay. A normal final slip for a leaver with no recorded line must
	// still submit; only lines the draft included (or should have) are gated.
	if (recorded.length === 0 && unrecorded.length === 0) {
		return { ok: true, lines: [] };
	}
	const settlement = await currentSettlement(db, employeeId, input.month);
	if (!settlement.eligible) {
		return applyFailure(
			'additional_salary_employee_ineligible',
			`${input.slip.name ?? 'The Employee'} is no longer active, so the Additional Salary line stays pending for finance settlement.`
		);
	}
	if (unrecorded.length > 0) {
		return applyFailure(
			'additional_salary_added',
			`An Additional Salary line was added after this draft was priced (${unrecorded
				.map(lineDescription)
				.join('; ')}). Recalculate the draft before submitting.`
		);
	}

	const lines: AdditionalSalaryLine[] = [];
	for (const snapshotLine of recorded) {
		const line = byId.get(Number(snapshotLine.additional_salary_id));
		if (
			!line ||
			line.settlement_state !== ADDITIONAL_SALARY_SETTLEMENT.PAYROLL ||
			line.status === ADDITIONAL_SALARY_STATUS.APPLIED ||
			(line.status === ADDITIONAL_SALARY_STATUS.RESERVED &&
				Number(line.reserved_slip_id) !== slipId)
		) {
			return applyFailure(
				'additional_salary_unavailable',
				`The Additional Salary line ${lineDescription(
					snapshotLine
				)} the draft priced is no longer available. Recalculate the draft.`
			);
		}
		lines.push(line);
	}

	const totals = additionalSalaryTotals(slipComponentTotals(input.slip), lines);
	if (
		!R(Number(input.slip.total_earnings ?? 0)).eq(R(totals.total_earnings)) ||
		!R(Number(input.slip.total_deductions ?? 0)).eq(
			R(totals.total_deductions)
		) ||
		!R(Number(input.slip.net_pay ?? 0)).eq(R(totals.net_pay)) ||
		!R(Number(input.slip.employer_cost ?? 0)).eq(R(totals.employer_cost))
	) {
		return applyFailure(
			'additional_salary_stale',
			'The Payroll Slip figures do not match its Additional Salary lines. Recalculate the draft before submitting.'
		);
	}

	const now = databaseDateTime(input.now ?? new Date());
	for (const line of lines) {
		if (line.status === ADDITIONAL_SALARY_STATUS.PENDING) {
			const [reserved] = await drizzle({ client: db }).execute(
				sql`UPDATE payroll_additional_salaries
				    SET status = 'reserved',
				        reserved_slip_id = ${slipId},
				        reserved_at = ${now}
				  WHERE id = ${line.id}
				    AND status = 'pending'
				    AND settlement_state = 'payroll'`
			);
			if (
				Number((reserved as { affectedRows?: number })?.affectedRows ?? 0) !== 1
			) {
				return applyFailure(
					'additional_salary_unavailable',
					`The Additional Salary line ${lineDescription(
						line
					)} could not be reserved. Recalculate the draft.`
				);
			}
		}

		await drizzle({ client: db }).insert(payrollSlipAdjustments).values({
			payrollSlipId: slipId,
			additionalSalaryId: line.id,
			component: line.component,
			componentKind: line.component_kind,
			amount: line.amount,
			sourceMonth: line.source_month,
			appliedAt: now,
		});
		const [applied] = await drizzle({ client: db }).execute(
			sql`UPDATE payroll_additional_salaries
			    SET status = 'applied',
			        applied_slip_id = ${slipId},
			        applied_at = ${now}
			  WHERE id = ${line.id}
			    AND status = 'reserved'
			    AND reserved_slip_id = ${slipId}`
		);
		if (
			Number((applied as { affectedRows?: number })?.affectedRows ?? 0) !== 1
		) {
			return applyFailure(
				'additional_salary_unavailable',
				`The Additional Salary line ${lineDescription(
					line
				)} changed while the Payroll Slip was being submitted. Refresh the run and submit it again.`
			);
		}
		const [corrected] = await drizzle({ client: db }).execute(
			sql`UPDATE payroll_corrections
			    SET status = 'applied',
			        applied_at = ${now}
			  WHERE id = ${line.payroll_correction_id}
			    AND status = 'pending'`
		);
		if (
			Number((corrected as { affectedRows?: number })?.affectedRows ?? 0) !== 1
		) {
			return applyFailure(
				'additional_salary_unavailable',
				`The Payroll Correction behind ${lineDescription(
					line
				)} is no longer pending. Recalculate the draft.`
			);
		}
		await recordPayrollAudit(db, {
			entityType: PAYROLL_AUDIT_ENTITY.ADDITIONAL_SALARY,
			entityId: line.id,
			action: PAYROLL_AUDIT_ACTION.APPLY_ADDITIONAL_SALARY,
			employeeId,
			payrollRunId: input.payrollRunId ?? null,
			month: input.period?.monthNumber ?? null,
			year: input.period?.year ?? null,
			performedBy: input.actorId,
			oldValues: {
				status: line.status,
				reserved_slip_id: line.reserved_slip_id,
				applied_slip_id: line.applied_slip_id,
			},
			newValues: {
				status: ADDITIONAL_SALARY_STATUS.APPLIED,
				applied_slip_id: slipId,
				payroll_correction_id: line.payroll_correction_id,
				source_month: line.source_month,
				component: line.component,
				component_kind: line.component_kind,
				amount: line.amount,
			},
			required: true,
		});
	}
	return { ok: true, lines };
}

/** Return a slip's reservations to the pending queue after a refused submission. */
export async function releaseAdditionalSalaryReservations(
	db: Db,
	slipId: number
): Promise<void> {
	await drizzle({ client: db }).execute(
		sql`UPDATE payroll_additional_salaries
		    SET status = 'pending',
		        reserved_slip_id = NULL,
		        reserved_at = NULL
		  WHERE reserved_slip_id = ${slipId}
		    AND status = 'reserved'`
	);
}

/**
 * Release the Additional Salary links of slips a reopen removes.
 *
 * Called inside the reopen transaction before the destination slips are
 * deleted, so the applied line returns to pending and its correction is open
 * for the redone month instead of pointing at a deleted slip.
 */
export async function releaseReopenedAdditionalSalaries(
	db: Db,
	slipIds: readonly unknown[]
): Promise<AdditionalSalaryLine[]> {
	const ids = numericIds(slipIds);
	if (ids.length === 0) return [];
	const list = sqlList(ids);
	const result = await drizzle({ client: db }).execute(
		sql`SELECT DISTINCT a.id
		   FROM payroll_additional_salaries a
		   LEFT JOIN payroll_slip_adjustments adj
		     ON adj.additional_salary_id = a.id
		  WHERE a.status IN ('reserved','applied')
		    AND (a.reserved_slip_id IN (${list})
		      OR a.applied_slip_id IN (${list})
		      OR adj.payroll_slip_id IN (${list}))
		  FOR UPDATE`
	);
	const lineIds = numericIds(rowsOf(result).map((row) => row.id));
	if (lineIds.length === 0) return [];
	const lines = await linesWhere(db, sql`a.id IN (${sqlList(lineIds)})`);
	const corrections = numericIds(
		lines.map((line) => line.payroll_correction_id)
	);
	await drizzle({ client: db }).execute(
		sql`UPDATE payroll_additional_salaries
		    SET status = 'pending',
		        reserved_slip_id = NULL,
		        reserved_at = NULL,
		        applied_slip_id = NULL,
		        applied_at = NULL
		  WHERE id IN (${sqlList(lineIds)})`
	);
	if (corrections.length > 0) {
		await drizzle({ client: db }).execute(
			sql`UPDATE payroll_corrections
			    SET status = 'pending',
			        applied_at = NULL
			  WHERE id IN (${sqlList(corrections)})
			    AND status = 'applied'`
		);
	}
	await drizzle({ client: db }).execute(
		sql`DELETE FROM payroll_slip_adjustments
		  WHERE payroll_slip_id IN (${list})
		     OR additional_salary_id IN (${sqlList(lineIds)})`
	);
	return lines;
}

/** The net effect and source months an export needs for one slip's lines. */
export function additionalSalarySummary(
	lines: readonly AdditionalSalaryLine[]
): { net_effect: number; source_months: string[] } {
	return {
		net_effect: toNumber(
			R(
				lines.reduce(
					(sum, line) =>
						sum +
						(line.component_kind === 'deduction'
							? -Number(line.amount)
							: Number(line.amount)),
					0
				)
			).toDecimalPlaces(2)
		),
		source_months: [
			...new Set(lines.map((line) => line.source_month).filter(Boolean)),
		].sort(),
	};
}

/** The active-Employee guard for a batch of Employees and one month. */
export async function loadAdditionalSalaryEligibility(
	db: Db,
	employeeIds: readonly unknown[],
	month: string
): Promise<Map<number, AdditionalSalaryEligibility>> {
	const ids = numericIds(employeeIds);
	const outcome = new Map<number, AdditionalSalaryEligibility>();
	if (ids.length === 0) return outcome;
	const result = await drizzle({ client: db }).execute(
		sql`SELECT id, status, exit_date, isDelete
		   FROM employees
		  WHERE id IN (${sqlList(ids)})`
	);
	const byId = new Map(
		rowsOf(result).map((row) => [Number(row.id), row] as const)
	);
	for (const id of ids) {
		const employee = byId.get(id);
		if (!employee) {
			outcome.set(id, {
				eligible: false,
				settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
				settlement_reason: 'former_employee',
			});
			continue;
		}
		const settlement = correctionSettlement(employee, month);
		outcome.set(id, {
			eligible:
				settlement.settlement_state === ADDITIONAL_SALARY_SETTLEMENT.PAYROLL,
			settlement_state: settlement.settlement_state,
			settlement_reason: settlement.settlement_reason,
		});
	}
	return outcome;
}

/** Whether any pending payroll-settled line targets these Employees' month. */
export async function hasPendingAdditionalSalaries(
	db: Db,
	employeeIds: readonly unknown[],
	month: string
): Promise<boolean> {
	const ids = numericIds(employeeIds);
	if (ids.length === 0) return false;
	const result = await drizzle({ client: db }).execute(
		sql`SELECT 1 AS found
		   FROM payroll_additional_salaries
		  WHERE employee_id IN (${sqlList(ids)})
		    AND destination_month = ${month}
		    AND status = 'pending'
		    AND settlement_state = 'payroll'
		  LIMIT 1`
	);
	return rowsOf(result).length > 0;
}
