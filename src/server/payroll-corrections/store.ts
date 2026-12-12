import type { PoolConnection } from 'mysql2/promise';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import {
	findPayrollRun,
	isSlipPublished,
	payrollPeriod,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import { isMonthClosed } from '@/lib/company-expenditure/close';
import {
	ADDITIONAL_SALARY_STATUS,
	CORRECTION_STATUS,
	DESTINATION_MONTH_LOOKAHEAD,
	MAX_CORRECTION_EVIDENCE,
	MAX_CORRECTION_REASON,
	correctionComponent,
	correctionMonth,
	correctionSettlement,
	isOpenCorrectionMonth,
	nextCorrectionMonth,
	parseCorrectionAmount,
} from '@/lib/payroll-corrections';
import { payrollAdditionalSalaries, payrollCorrections } from './db-schema';

/**
 * Payroll Correction persistence (#495, ADR-0039).
 *
 * A correction is recorded against one **published, paid** Payroll Slip and one
 * supported earning/deduction component. Payment is required because an unpaid
 * submitted slip can still be withdrawn by reopening its run; a correction
 * linked to it would make that revert refuse or fail on the source foreign key.
 * It inserts the `payroll_corrections`
 * row plus the linked `payroll_additional_salaries` line in one transaction; the
 * source slip row is only read (and locked) and is never updated. The line
 * targets the first later payroll month that has no run or a draft run and no
 * financial close, and a former/inactive Employee's line is marked
 * `finance_settlement` so #496 can never attach it to a later slip.
 *
 * `idempotency_key` is unique: replaying the same key returns the original
 * correction and line instead of creating a second one.
 */

type Db = PoolConnection;
type Row = Record<string, unknown>;

export type CorrectionProblem =
	| 'invalid_slip'
	| 'invalid_component'
	| 'invalid_amount'
	| 'missing_reason'
	| 'missing_evidence'
	| 'invalid_idempotency_key'
	| 'missing_performer'
	| 'slip_not_found'
	| 'slip_not_published'
	| 'slip_not_paid'
	| 'no_open_payroll_month';

export interface CorrectionRefusal {
	ok: false;
	problem: CorrectionProblem;
	detail: string;
	status: number;
}

export interface AdditionalSalaryRecord {
	id: number;
	status: string;
	settlement_state: string;
	settlement_reason: string | null;
	destination_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string;
	currency: string;
	reserved_slip_id: number | null;
	applied_slip_id: number | null;
	created_at: string | null;
	applied_at: string | null;
	cancelled_at: string | null;
}

export interface CorrectionRecord {
	id: number;
	payroll_slip_id: number;
	employee_id: number;
	employee_name: string | null;
	employee_code: string | null;
	source_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string;
	currency: string;
	reason: string;
	evidence: string;
	status: string;
	destination_month: string;
	created_by: number;
	created_at: string | null;
	applied_at: string | null;
	cancelled_at: string | null;
	cancelled_reason: string | null;
	additional_salary: AdditionalSalaryRecord | null;
}

function rowsOf(result: unknown): Row[] {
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
}

/** mysql2's INSERT result carries the AUTO_INCREMENT id under `insertId`. */
function insertIdOf(result: unknown): number {
	if (result && typeof result === 'object' && 'insertId' in result) {
		const id = Number(result.insertId);
		return Number.isSafeInteger(id) && id > 0 ? id : 0;
	}
	return 0;
}

const text = (value: unknown): string =>
	value === null || value === undefined ? '' : String(value).trim();

const dateText = (value: unknown): string | null => {
	if (value === null || value === undefined || value === '') return null;
	return String(value).slice(0, 10);
};

const dateTimeText = (value: unknown): string | null => {
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 19).replace('T', ' ');
	}
	return String(value).replace('T', ' ').slice(0, 19);
};

/** `DATETIME` bind for an explicit clock; the column default is the fallback. */
function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

function idOrNull(value: unknown): number | null {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function isDuplicateKey(error: unknown): boolean {
	if (error === null || typeof error !== 'object') return false;
	const record = error as Record<string, unknown>;
	return record.code === 'ER_DUP_ENTRY' || record.errno === 1062;
}

const CORRECTION_SELECT = sql`
	SELECT c.id, c.payroll_slip_id, c.employee_id,
	       DATE_FORMAT(c.source_month, '%Y-%m-%d') AS source_month,
	       c.component, c.component_kind, c.amount, c.currency, c.reason,
	       c.evidence, c.status,
	       DATE_FORMAT(c.destination_month, '%Y-%m-%d') AS destination_month,
	       c.created_by,
	       DATE_FORMAT(c.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
	       DATE_FORMAT(c.applied_at, '%Y-%m-%d %H:%i:%s') AS applied_at,
	       DATE_FORMAT(c.cancelled_at, '%Y-%m-%d %H:%i:%s') AS cancelled_at,
	       c.cancelled_reason,
	       CONCAT(e.first_name, ' ', e.last_name) AS employee_name,
	       e.employee_id AS employee_code,
	       a.id AS additional_salary_id,
	       a.status AS additional_salary_status,
	       a.settlement_state AS additional_salary_settlement_state,
	       a.settlement_reason AS additional_salary_settlement_reason,
	       DATE_FORMAT(a.destination_month, '%Y-%m-%d') AS additional_salary_destination_month,
	       a.component AS additional_salary_component,
	       a.component_kind AS additional_salary_component_kind,
	       a.amount AS additional_salary_amount,
	       a.currency AS additional_salary_currency,
	       a.reserved_slip_id AS additional_salary_reserved_slip_id,
	       a.applied_slip_id AS additional_salary_applied_slip_id,
	       DATE_FORMAT(a.created_at, '%Y-%m-%d %H:%i:%s') AS additional_salary_created_at,
	       DATE_FORMAT(a.applied_at, '%Y-%m-%d %H:%i:%s') AS additional_salary_applied_at,
	       DATE_FORMAT(a.cancelled_at, '%Y-%m-%d %H:%i:%s') AS additional_salary_cancelled_at
	  FROM payroll_corrections c
	  LEFT JOIN payroll_additional_salaries a ON a.payroll_correction_id = c.id
	  JOIN employees e ON e.id = c.employee_id
`;

function mapCorrectionRow(row: Row): CorrectionRecord {
	const additionalSalaryId = idOrNull(row.additional_salary_id);
	return {
		id: Number(row.id),
		payroll_slip_id: Number(row.payroll_slip_id),
		employee_id: Number(row.employee_id),
		employee_name: row.employee_name ? String(row.employee_name) : null,
		employee_code: row.employee_code ? String(row.employee_code) : null,
		source_month: dateText(row.source_month) ?? '',
		component: String(row.component ?? ''),
		component_kind:
			row.component_kind === 'deduction' ? 'deduction' : 'earning',
		amount: String(row.amount ?? '0.00'),
		currency: String(row.currency ?? 'INR'),
		reason: String(row.reason ?? ''),
		evidence: String(row.evidence ?? ''),
		status: String(row.status ?? CORRECTION_STATUS.PENDING),
		destination_month: dateText(row.destination_month) ?? '',
		created_by: Number(row.created_by),
		created_at: dateTimeText(row.created_at),
		applied_at: dateTimeText(row.applied_at),
		cancelled_at: dateTimeText(row.cancelled_at),
		cancelled_reason: row.cancelled_reason
			? String(row.cancelled_reason)
			: null,
		additional_salary:
			additionalSalaryId === null
				? null
				: {
						id: additionalSalaryId,
						status: String(
							row.additional_salary_status ?? ADDITIONAL_SALARY_STATUS.PENDING
						),
						settlement_state: String(
							row.additional_salary_settlement_state ?? 'payroll'
						),
						settlement_reason: row.additional_salary_settlement_reason
							? String(row.additional_salary_settlement_reason)
							: null,
						destination_month:
							dateText(row.additional_salary_destination_month) ?? '',
						component: String(row.additional_salary_component ?? ''),
						component_kind:
							row.additional_salary_component_kind === 'deduction'
								? 'deduction'
								: 'earning',
						amount: String(row.additional_salary_amount ?? '0.00'),
						currency: String(row.additional_salary_currency ?? 'INR'),
						reserved_slip_id: idOrNull(row.additional_salary_reserved_slip_id),
						applied_slip_id: idOrNull(row.additional_salary_applied_slip_id),
						created_at: dateTimeText(row.additional_salary_created_at),
						applied_at: dateTimeText(row.additional_salary_applied_at),
						cancelled_at: dateTimeText(row.additional_salary_cancelled_at),
					},
	};
}

export type ListCorrectionsStatus = 'pending' | 'applied' | 'cancelled' | 'all';

export interface ListCorrectionsOptions {
	status?: ListCorrectionsStatus;
	destinationMonth?: string | null;
}

/**
 * Finance's list of corrections, oldest first. Defaults to `pending`, which is
 * the settlement queue; `status: 'all'` includes applied and cancelled history.
 */
export async function listPayrollCorrections(
	db: Db,
	options: ListCorrectionsOptions = {}
): Promise<CorrectionRecord[]> {
	const status = options.status ?? 'pending';
	const conditions: SQL[] = [];
	if (status !== 'all') conditions.push(sql`c.status = ${status}`);
	const destination = correctionMonth(options.destinationMonth);
	if (destination) {
		conditions.push(sql`c.destination_month = ${destination}`);
	}
	const where =
		conditions.length > 0
			? sql`WHERE ${sql.join(conditions, sql` AND `)}`
			: sql``;
	const result = await drizzle({ client: db }).execute(
		sql`${CORRECTION_SELECT} ${where} ORDER BY c.created_at ASC, c.id ASC`
	);
	return rowsOf(result).map(mapCorrectionRow);
}

/** The corrections recorded against each of the given Payroll Slips. */
export async function loadSlipCorrections(
	db: Db,
	slipIds: readonly unknown[]
): Promise<Map<number, CorrectionRecord[]>> {
	const ids = [
		...new Set(
			slipIds
				.map((value) => idOrNull(value))
				.filter((value): value is number => value !== null)
		),
	];
	const bySlip = new Map<number, CorrectionRecord[]>();
	if (ids.length === 0) return bySlip;

	const result = await drizzle({ client: db }).execute(
		sql`${CORRECTION_SELECT}
		  WHERE c.payroll_slip_id IN (${sql.join(
				ids.map((id) => sql`${id}`),
				sql`, `
			)})
		  ORDER BY c.id ASC`
	);
	for (const row of rowsOf(result)) {
		const correction = mapCorrectionRow(row);
		const list = bySlip.get(correction.payroll_slip_id) ?? [];
		list.push(correction);
		bySlip.set(correction.payroll_slip_id, list);
	}
	return bySlip;
}

async function loadCorrectionByKey(
	db: Db,
	idempotencyKey: string
): Promise<CorrectionRecord | null> {
	const result = await drizzle({ client: db }).execute(
		sql`${CORRECTION_SELECT} WHERE c.idempotency_key = ${idempotencyKey} LIMIT 1`
	);
	const row = rowsOf(result)[0];
	return row ? mapCorrectionRow(row) : null;
}

async function loadCorrectionById(
	db: Db,
	id: number
): Promise<CorrectionRecord | null> {
	const result = await drizzle({ client: db }).execute(
		sql`${CORRECTION_SELECT} WHERE c.id = ${id} LIMIT 1`
	);
	const row = rowsOf(result)[0];
	return row ? mapCorrectionRow(row) : null;
}

const openMonthNotFound = (): CorrectionRefusal => ({
	ok: false,
	problem: 'no_open_payroll_month',
	detail:
		'No later payroll month is open for an Additional Salary line. Every following month has a submitted run or a financial close.',
	status: 409,
});

/**
 * The earliest calendar month strictly after `sourceMonth` with no Payroll Run
 * row or a draft run, and no financial close. Run statuses other than `draft`
 * (including `processing`, `finalized`, `paid`, and `cancelled`) move on.
 */
export async function selectCorrectionDestinationMonth(
	db: Db,
	sourceMonth: string
): Promise<string | null> {
	let cursor = nextCorrectionMonth(sourceMonth);
	for (
		let attempt = 0;
		cursor && attempt < DESTINATION_MONTH_LOOKAHEAD;
		attempt += 1
	) {
		const closed = await isMonthClosed(db, cursor.slice(0, 7));
		if (!closed) {
			const period = payrollPeriod(cursor);
			const run = period ? await findPayrollRun(db, period) : null;
			if (
				isOpenCorrectionMonth({
					closed,
					has_run: !!run,
					run_status: run?.status ?? null,
				})
			) {
				return cursor;
			}
		}
		cursor = nextCorrectionMonth(cursor);
	}
	return null;
}

export interface RecordPayrollCorrectionInput {
	db: Db;
	slipId: unknown;
	component: unknown;
	amount: unknown;
	reason: unknown;
	evidence: unknown;
	idempotencyKey: unknown;
	performedBy: unknown;
	now?: Date;
}

export type RecordPayrollCorrectionResult =
	| {
			ok: true;
			correction: CorrectionRecord;
			additional_salary: AdditionalSalaryRecord;
			duplicate: boolean;
	  }
	| CorrectionRefusal;

/**
 * Record one Payroll Correction and its linked Additional Salary line.
 *
 * The caller owns the transaction: the source slip is locked `FOR UPDATE`,
 * checked against the shared publication predicate, and never written. The
 * audit row is `required`, so a correction cannot commit without the reason and
 * evidence it was recorded under.
 */
export async function recordPayrollCorrection(
	input: RecordPayrollCorrectionInput
): Promise<RecordPayrollCorrectionResult> {
	const db = input.db;
	const slipId = idOrNull(input.slipId);
	if (slipId === null) {
		return {
			ok: false,
			problem: 'invalid_slip',
			detail: 'A Payroll Slip id is required.',
			status: 400,
		};
	}

	const component = correctionComponent(input.component);
	if (!component) {
		return {
			ok: false,
			problem: 'invalid_component',
			detail:
				'The correction must name one supported earning or deduction component.',
			status: 400,
		};
	}

	const parsedAmount = parseCorrectionAmount(input.amount);
	if (!parsedAmount.ok) {
		return {
			ok: false,
			problem: 'invalid_amount',
			detail: parsedAmount.error,
			status: 400,
		};
	}

	const reason = text(input.reason);
	if (reason === '') {
		return {
			ok: false,
			problem: 'missing_reason',
			detail: 'A reason is required for a Payroll Correction.',
			status: 400,
		};
	}
	if (reason.length > MAX_CORRECTION_REASON) {
		return {
			ok: false,
			problem: 'missing_reason',
			detail: `The reason must be ${MAX_CORRECTION_REASON} characters or less.`,
			status: 400,
		};
	}

	const evidence =
		typeof input.evidence === 'object' && input.evidence !== null
			? JSON.stringify(input.evidence)
			: text(input.evidence);
	if (evidence === '') {
		return {
			ok: false,
			problem: 'missing_evidence',
			detail: 'Evidence is required for a Payroll Correction.',
			status: 400,
		};
	}
	if (evidence.length > MAX_CORRECTION_EVIDENCE) {
		return {
			ok: false,
			problem: 'missing_evidence',
			detail: `The evidence must be ${MAX_CORRECTION_EVIDENCE} characters or less.`,
			status: 400,
		};
	}

	const idempotencyKey = text(input.idempotencyKey);
	if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
		return {
			ok: false,
			problem: 'invalid_idempotency_key',
			detail:
				'An idempotency key of 8–128 letters, digits, or . _ : - is required.',
			status: 400,
		};
	}

	const performedBy = idOrNull(input.performedBy);
	if (performedBy === null) {
		return {
			ok: false,
			problem: 'missing_performer',
			detail: 'A signed-in payroll operator is required.',
			status: 401,
		};
	}

	// Replay of a completed request: the unique key is the duplicate guard, and
	// the original response is returned instead of creating a second correction.
	const existing = await loadCorrectionByKey(db, idempotencyKey);
	if (existing) {
		if (!existing.additional_salary) {
			throw new Error(
				`Payroll Correction ${existing.id} has no Additional Salary line`
			);
		}
		return {
			ok: true,
			correction: existing,
			additional_salary: existing.additional_salary,
			duplicate: true,
		};
	}

	// Lock only the source slip. The Employee row is read separately and is never
	// locked, so a correction does not join the Employee lock order used by
	// generation/finalization.
	const slipResult = await drizzle({ client: db }).execute(
		sql`SELECT id, month, employee_id, submitted_at, payment_status
		   FROM payroll_slips
		  WHERE id = ${slipId}
		  LIMIT 1
		  FOR UPDATE`
	);
	const slip = rowsOf(slipResult)[0];
	if (!slip) {
		return {
			ok: false,
			problem: 'slip_not_found',
			detail: 'Payroll Slip not found',
			status: 404,
		};
	}

	const sourceMonth = correctionMonth(dateText(slip.month));
	const period = payrollPeriod(sourceMonth);
	if (!sourceMonth || !period) {
		throw new Error(`Payroll Slip ${slipId} has an invalid month`);
	}

	const run = await findPayrollRun(db, period);
	if (!isSlipPublished(slip, run)) {
		return {
			ok: false,
			problem: 'slip_not_published',
			detail:
				'A Payroll Correction can only be recorded against a published Payroll Slip; this slip is still a draft.',
			status: 409,
		};
	}
	// An unpaid submitted slip is still withdrawable: its run can be reopened
	// while no slip is paid, and the reopen deletes the slip. The correction's
	// source foreign key is RESTRICT, so recording it here would either block
	// that revert or fail it. A paid month is the permanent, correctable state;
	// an unpaid mistake is fixed by reopening and redoing the run.
	if (slip.payment_status !== 'paid') {
		return {
			ok: false,
			problem: 'slip_not_paid',
			detail:
				'A Payroll Correction can only be recorded against a paid Payroll Slip. This slip is recorded but not paid yet — reopen and redo the unpaid month instead.',
			status: 409,
		};
	}

	const employeeId = Number(slip.employee_id);
	const employeeResult = await drizzle({ client: db }).execute(
		sql`SELECT status, exit_date, isDelete FROM employees WHERE id = ${employeeId} LIMIT 1`
	);
	const employee = rowsOf(employeeResult)[0];
	if (!employee) {
		throw new Error(
			`Employee ${employeeId} for Payroll Slip ${slipId} not found`
		);
	}

	const destinationMonth = await selectCorrectionDestinationMonth(
		db,
		sourceMonth
	);
	if (!destinationMonth) return openMonthNotFound();

	const settlement = correctionSettlement(employee, destinationMonth);
	const now = databaseDateTime(input.now ?? new Date());

	let correctionId: number;
	try {
		const [inserted] = await drizzle({ client: db })
			.insert(payrollCorrections)
			.values({
				payrollSlipId: slipId,
				employeeId,
				sourceMonth,
				component: component.key,
				componentKind: component.kind,
				amount: parsedAmount.amount,
				currency: 'INR',
				reason,
				evidence,
				status: CORRECTION_STATUS.PENDING,
				destinationMonth,
				idempotencyKey,
				createdBy: performedBy,
				createdAt: now,
			});
		correctionId = insertIdOf(inserted);
	} catch (error) {
		if (!isDuplicateKey(error)) throw error;
		const replay = await loadCorrectionByKey(db, idempotencyKey);
		if (!replay || !replay.additional_salary) throw error;
		return {
			ok: true,
			correction: replay,
			additional_salary: replay.additional_salary,
			duplicate: true,
		};
	}

	const [salaryInserted] = await drizzle({ client: db })
		.insert(payrollAdditionalSalaries)
		.values({
			payrollCorrectionId: correctionId,
			employeeId,
			destinationMonth,
			component: component.key,
			componentKind: component.kind,
			amount: parsedAmount.amount,
			currency: 'INR',
			status: ADDITIONAL_SALARY_STATUS.PENDING,
			settlementState: settlement.settlement_state,
			settlementReason: settlement.settlement_reason,
			createdAt: now,
		});
	const additionalSalaryId = insertIdOf(salaryInserted);

	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_CORRECTION,
		entityId: correctionId,
		action: PAYROLL_AUDIT_ACTION.CREATE,
		employeeId,
		month: period.monthNumber,
		year: period.year,
		performedBy,
		newValues: {
			correction_id: correctionId,
			payroll_slip_id: slipId,
			source_month: sourceMonth,
			component: component.key,
			component_kind: component.kind,
			amount: parsedAmount.amount,
			currency: 'INR',
			reason,
			evidence,
			status: CORRECTION_STATUS.PENDING,
			destination_month: destinationMonth,
			additional_salary_id: additionalSalaryId,
			settlement_state: settlement.settlement_state,
			settlement_reason: settlement.settlement_reason,
		},
		required: true,
	});

	const correction = await loadCorrectionById(db, correctionId);
	if (!correction || !correction.additional_salary) {
		throw new Error(
			`Payroll Correction ${correctionId} was not readable after insert`
		);
	}
	return {
		ok: true,
		correction,
		additional_salary: correction.additional_salary,
		duplicate: false,
	};
}
