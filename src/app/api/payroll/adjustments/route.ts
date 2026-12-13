import { NextResponse } from 'next/server';
import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { R, toNumber } from '@/lib/money';
import {
	payrollPeriod,
	findPayrollRun,
	isRunLocked,
} from '@/app/api/payroll/_lib/payroll-run';

/**
 * Signed payroll adjustments (#515): a traced correction recorded against
 * an existing PAID Payroll Slip for the same employee, destined for a
 * later open month. The original slip is never rewritten; the adjustment
 * row starts pending and the generation transaction that prices it into
 * the target month's slip marks it applied (see payroll-calculator).
 *
 * POST (payroll:create, actor from the session) body:
 *   { original_slip_id, target_month (YYYY-MM or YYYY-MM-01), amount
 *     (signed, non-zero), reason, employee_id? (must match the original),
 *     idempotency_key? }
 * A replayed idempotency key returns the original row (200, replayed)
 * instead of writing a second correction; the unique key keeps that true
 * when two submissions race. The destination (later month still open and
 * the employee still employed in it) is reported on every row — an
 * unavailable destination keeps the trace for HR resolution rather than
 * dropping the correction.
 *
 * GET (payroll:read) lists traced adjustments, newest first, with the
 * same destination verdict per row. Filters: employee_id, target_month,
 * status=pending|applied.
 */

const MAX_AMOUNT = 9999999999.99;

interface DbExecutor {
	execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
	release: () => void;
}

interface AdjustmentRow {
	id: number;
	original_slip_id: number;
	employee_id: number;
	target_month: string | Date;
	amount: string | number;
	reason: string;
	created_by: number | null;
	idempotency_key: string | null;
	applied_slip_id: number | null;
	applied_at: string | null;
	created_at: string | null;
	employee_name?: string | null;
	employee_code?: string | null;
	original_month?: string | Date | null;
}

interface OriginalSlipRow {
	id: number;
	employee_id: number;
	month: string | Date;
	payment_status: string;
}

interface EmployeeRow {
	id: number;
	isDelete: number | string | boolean | null;
	joining_date: string | Date | null;
	hire_date: string | Date | null;
	exit_date: string | Date | null;
}

interface DestinationSlipRow {
	id: number;
	payment_status: string;
}

interface AdjustmentDestination {
	status: 'available' | 'unavailable';
	code: string | null;
	message: string | null;
}

interface DestinationCaches {
	employees: Map<number, EmployeeRow | null>;
	runs: Map<string, unknown>;
	slips: Map<string, DestinationSlipRow | null>;
}

interface AdjustmentPostBody {
	original_slip_id?: unknown;
	employee_id?: unknown;
	amount?: unknown;
	reason?: unknown;
	target_month?: unknown;
	idempotency_key?: unknown;
}

interface AdjustmentPayload {
	originalSlipId: number;
	employeeId: number;
	targetMonth: string;
	amount: number;
	reason: string;
	actorId: number;
}

function refusal(
	status: number,
	code: string,
	message: string
): NextResponse {
	return NextResponse.json(
		{ success: false, error: message, code },
		{ status }
	);
}

function dateText(value: string | Date | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value).slice(0, 10);
}

function isDeleted(value: unknown): boolean {
	return value === true || value === 1 || value === '1' || value === 'true';
}

function monthEndOf(targetMonth: string): string {
	const [year, monthNumber] = targetMonth
		.slice(0, 7)
		.split('-')
		.map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return `${targetMonth.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
}

/**
 * Whether the target month can still receive this employee's adjustment:
 * the employee's employment covers part of the month, its Payroll Run is
 * not locked, and no paid slip already closed the destination. An
 * existing unpaid draft slip is available — explicit regeneration prices
 * the pending adjustment into it.
 */
async function loadDestination(
	db: DbExecutor,
	employeeId: number,
	targetMonth: string,
	caches: DestinationCaches | null = null
): Promise<AdjustmentDestination> {
	let employeeRow: EmployeeRow | null;
	if (caches?.employees.has(employeeId)) {
		employeeRow = caches.employees.get(employeeId) ?? null;
	} else {
		const [rows] = (await db.execute(
			`SELECT id, isDelete, joining_date, hire_date, exit_date
			   FROM employees WHERE id = ? LIMIT 1`,
			[employeeId]
		)) as [EmployeeRow[], unknown];
		employeeRow = rows[0] ?? null;
		caches?.employees.set(employeeId, employeeRow);
	}
	if (!employeeRow || isDeleted(employeeRow.isDelete)) {
		return {
			status: 'unavailable',
			code: 'employee_unavailable',
			message:
				'The employee record is unavailable, so no later Payroll Slip can carry this adjustment.',
		};
	}
	const startText = dateText(employeeRow.joining_date || employeeRow.hire_date);
	const endText = dateText(employeeRow.exit_date);
	if (endText && endText < targetMonth) {
		return {
			status: 'unavailable',
			code: 'employee_departed',
			message: `The employee left on ${endText}, before the target month ${targetMonth}, so no later Payroll Slip can carry this adjustment.`,
		};
	}
	if (startText && startText > monthEndOf(targetMonth)) {
		return {
			status: 'unavailable',
			code: 'employee_not_yet_employed',
			message: `The employee joined on ${startText}, after the target month ${targetMonth}, so no Payroll Slip for that month can carry this adjustment.`,
		};
	}

	const period = payrollPeriod(targetMonth);
	let run: unknown;
	if (caches?.runs.has(targetMonth)) {
		run = caches.runs.get(targetMonth);
	} else {
		run = period ? await findPayrollRun(db, period) : null;
		caches?.runs.set(targetMonth, run);
	}
	if (isRunLocked(run)) {
		return {
			status: 'unavailable',
			code: 'target_month_locked',
			message: `The target month ${targetMonth} is locked by its finalized Payroll Run, so its Payroll Slips cannot take this adjustment yet.`,
		};
	}

	const slipKey = `${employeeId}|${targetMonth}`;
	let destinationSlip: DestinationSlipRow | null;
	if (caches?.slips.has(slipKey)) {
		destinationSlip = caches.slips.get(slipKey) ?? null;
	} else {
		const [rows] = (await db.execute(
			`SELECT id, payment_status FROM payroll_slips
			  WHERE employee_id = ? AND month = ? LIMIT 1`,
			[employeeId, targetMonth]
		)) as [DestinationSlipRow[], unknown];
		destinationSlip = rows[0] ?? null;
		caches?.slips.set(slipKey, destinationSlip);
	}
	if (destinationSlip?.payment_status === 'paid') {
		return {
			status: 'unavailable',
			code: 'destination_paid',
			message: `The target month's Payroll Slip for this employee is already paid, so this adjustment cannot be priced into it.`,
		};
	}

	return { status: 'available', code: null, message: null };
}

function serialize(
	row: AdjustmentRow,
	destination: AdjustmentDestination
): Record<string, unknown> {
	return {
		id: Number(row.id),
		original_slip_id: Number(row.original_slip_id),
		employee_id: Number(row.employee_id),
		target_month: dateText(row.target_month),
		original_month: row.original_month ? dateText(row.original_month) : null,
		employee_name: row.employee_name ?? null,
		employee_code: row.employee_code ?? null,
		amount: Number(row.amount),
		reason: row.reason,
		created_by: row.created_by == null ? null : Number(row.created_by),
		idempotency_key: row.idempotency_key ?? null,
		applied_slip_id:
			row.applied_slip_id == null ? null : Number(row.applied_slip_id),
		applied_at: row.applied_at ?? null,
		created_at: row.created_at ?? null,
		destination,
	};
}

const KEY_SELECT = `
	SELECT pa.id, pa.original_slip_id, pa.employee_id, pa.target_month,
	       pa.amount, pa.reason, pa.created_by, pa.idempotency_key,
	       pa.applied_slip_id, pa.applied_at, pa.created_at
	  FROM payroll_adjustments pa
	 WHERE pa.idempotency_key = ?
	 LIMIT 1`;

function matchesPayload(row: AdjustmentRow, payload: AdjustmentPayload): boolean {
	return (
		Number(row.original_slip_id) === payload.originalSlipId &&
		Number(row.employee_id) === payload.employeeId &&
		dateText(row.target_month) === payload.targetMonth &&
		Number(row.amount) === payload.amount &&
		String(row.reason) === payload.reason &&
		Number(row.created_by) === payload.actorId
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function POST(request: Request): Promise<NextResponse> {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.CREATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return refusal(
			401,
			'payroll_adjustment_actor_missing',
			'A signed-in payroll operator is required to record an adjustment.'
		);
	}

	let body: AdjustmentPostBody;
	try {
		body = (await request.json()) as AdjustmentPostBody;
	} catch {
		return refusal(
			400,
			'payroll_adjustment_body_invalid',
			'Request body must be JSON.'
		);
	}

	const originalSlipId = Number(body.original_slip_id);
	if (!Number.isInteger(originalSlipId) || originalSlipId <= 0) {
		return refusal(
			422,
			'payroll_adjustment_original_invalid',
			'Original paid Payroll Slip is required.'
		);
	}

	const suppliedEmployeeId =
		body.employee_id === undefined ||
		body.employee_id === null ||
		body.employee_id === ''
			? null
			: Number(body.employee_id);
	if (
		suppliedEmployeeId !== null &&
		(!Number.isInteger(suppliedEmployeeId) || suppliedEmployeeId <= 0)
	) {
		return refusal(
			422,
			'payroll_adjustment_employee_invalid',
			'Employee must be a valid employee id.'
		);
	}

	let amount: number | null = null;
	const rawAmount =
		typeof body.amount === 'number' || typeof body.amount === 'string'
			? body.amount
			: null;
	try {
		if (rawAmount !== null && String(rawAmount).trim() !== '') {
			amount = toNumber(R(rawAmount).toDecimalPlaces(2));
		}
	} catch {
		amount = null;
	}
	if (
		amount === null ||
		!Number.isFinite(amount) ||
		amount === 0 ||
		Math.abs(amount) > MAX_AMOUNT
	) {
		return refusal(
			422,
			'payroll_adjustment_amount_invalid',
			'Adjustment amount is required and must be a signed non-zero amount.'
		);
	}

	const reason = String(body.reason ?? '').trim();
	if (!reason) {
		return refusal(
			422,
			'payroll_adjustment_reason_missing',
			'A reason for the adjustment is required.'
		);
	}
	if (reason.length > 500) {
		return refusal(
			422,
			'payroll_adjustment_reason_invalid',
			'Adjustment reason must be at most 500 characters.'
		);
	}

	const period =
		typeof body.target_month === 'string'
			? payrollPeriod(body.target_month)
			: null;
	if (!period) {
		return refusal(
			422,
			'payroll_adjustment_month_invalid',
			'Target month is required (format: YYYY-MM or YYYY-MM-01).'
		);
	}
	const targetMonth: string = period.month;

	let idempotencyKey: string | null = null;
	if (body.idempotency_key !== undefined && body.idempotency_key !== null) {
		const trimmed = String(body.idempotency_key).trim();
		if (trimmed !== '') {
			if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(trimmed)) {
				return refusal(
					422,
					'payroll_adjustment_key_invalid',
					'Idempotency key must be 1-80 letters, digits, hyphens or underscores.'
				);
			}
			idempotencyKey = trimmed;
		}
	}

	let db: DbExecutor | undefined;
	try {
		db = (await dbConnect()) as DbExecutor;

		// Replay first: a retried submission returns its original row.
		if (idempotencyKey) {
			const [existingRows] = (await db.execute(KEY_SELECT, [
				idempotencyKey,
			])) as [AdjustmentRow[], unknown];
			const existing = existingRows[0] ?? null;
			if (existing) {
				const employeeId = Number(existing.employee_id);
				if (
					suppliedEmployeeId !== null &&
					suppliedEmployeeId !== employeeId
				) {
					return refusal(
						409,
						'payroll_adjustment_key_conflict',
						'This idempotency key was already used for a different adjustment.'
					);
				}
				if (
					matchesPayload(existing, {
						originalSlipId,
						employeeId,
						targetMonth,
						amount,
						reason,
						actorId,
					})
				) {
					const destination = await loadDestination(
						db,
						employeeId,
						targetMonth
					);
					return NextResponse.json(
						{
							success: true,
							replayed: true,
							data: serialize(existing, destination),
						},
						{ status: 200 }
					);
				}
				return refusal(
					409,
					'payroll_adjustment_key_conflict',
					'This idempotency key was already used for a different adjustment.'
				);
			}
		}

		const [originalRows] = (await db.execute(
			`SELECT id, employee_id, month, payment_status
			   FROM payroll_slips WHERE id = ? LIMIT 1`,
			[originalSlipId]
		)) as [OriginalSlipRow[], unknown];
		const original = originalRows[0] ?? null;
		if (!original) {
			return refusal(
				404,
				'payroll_adjustment_original_not_found',
				`Payroll Slip ${originalSlipId} was not found, so no adjustment can be recorded against it.`
			);
		}
		if (original.payment_status !== 'paid') {
			return refusal(
				422,
				'payroll_adjustment_original_unpaid',
				'Adjustments can only be recorded against a paid Payroll Slip; the original slip is not paid.'
			);
		}
		const employeeId = Number(original.employee_id);
		if (suppliedEmployeeId !== null && suppliedEmployeeId !== employeeId) {
			return refusal(
				422,
				'payroll_adjustment_employee_mismatch',
				'The adjustment employee must be the same employee as the original paid Payroll Slip.'
			);
		}
		const originalMonth = String(dateText(original.month) ?? '').slice(0, 7);
		if (targetMonth.slice(0, 7) <= originalMonth) {
			return refusal(
				422,
				'payroll_adjustment_target_not_later',
				'The target month must be later than the original paid slip month.'
			);
		}

		let insertId: number;
		try {
			const [result] = (await db.execute(
				`INSERT INTO payroll_adjustments
				  (original_slip_id, employee_id, target_month, amount, reason, created_by, idempotency_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[
					originalSlipId,
					employeeId,
					targetMonth,
					amount,
					reason,
					actorId,
					idempotencyKey,
				]
			)) as [{ insertId: number }, unknown];
			insertId = result.insertId;
		} catch (insertError) {
			// Lost the concurrent-replay race: the unique key kept one row,
			// and that row is the answer.
			const errorCode =
				insertError != null &&
				typeof insertError === 'object' &&
				'code' in insertError
					? insertError.code
					: undefined;
			if (errorCode !== 'ER_DUP_ENTRY' || !idempotencyKey) {
				throw insertError;
			}
			const [winnerRows] = (await db.execute(KEY_SELECT, [
				idempotencyKey,
			])) as [AdjustmentRow[], unknown];
			const winner = winnerRows[0] ?? null;
			if (
				winner &&
				matchesPayload(winner, {
					originalSlipId,
					employeeId,
					targetMonth,
					amount,
					reason,
					actorId,
				})
			) {
				const destination = await loadDestination(db, employeeId, targetMonth);
				return NextResponse.json(
					{
						success: true,
						replayed: true,
						data: serialize(winner, destination),
					},
					{ status: 200 }
				);
			}
			return refusal(
				409,
				'payroll_adjustment_key_conflict',
				'This idempotency key was already used for a different adjustment.'
			);
		}

		const destination = await loadDestination(db, employeeId, targetMonth);
		return NextResponse.json(
			{
				success: true,
				data: serialize(
					{
						id: insertId,
						original_slip_id: originalSlipId,
						employee_id: employeeId,
						target_month: targetMonth,
						amount,
						reason,
						created_by: actorId,
						idempotency_key: idempotencyKey,
						applied_slip_id: null,
						applied_at: null,
						created_at: null,
					},
					destination
				),
			},
			{ status: 201 }
		);
	} catch (error) {
		console.error('POST /api/payroll/adjustments error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to record payroll adjustment',
				details: errorMessage(error),
				code: 'payroll_adjustment_failed',
			},
			{ status: 500 }
		);
	} finally {
		if (db) db.release();
	}
}

export async function GET(request: Request): Promise<NextResponse> {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const { searchParams } = new URL(request.url);
	const employeeParam = searchParams.get('employee_id');
	const employeeId =
		employeeParam === null || employeeParam === ''
			? null
			: Number(employeeParam);
	if (
		employeeId !== null &&
		(!Number.isInteger(employeeId) || employeeId <= 0)
	) {
		return refusal(
			422,
			'payroll_adjustment_employee_invalid',
			'Employee must be a valid employee id.'
		);
	}

	const targetParam = searchParams.get('target_month');
	let targetMonth: string | null = null;
	if (targetParam !== null && targetParam !== '') {
		const period = payrollPeriod(targetParam);
		if (!period) {
			return refusal(
				422,
				'payroll_adjustment_month_invalid',
				'Target month must be YYYY-MM or YYYY-MM-01.',
			);
		}
		targetMonth = period.month;
	}

	const status = searchParams.get('status');
	if (
		status !== null &&
		status !== '' &&
		status !== 'pending' &&
		status !== 'applied'
	) {
		return refusal(
			422,
			'payroll_adjustment_status_invalid',
			'Status must be pending or applied.'
		);
	}

	let db: DbExecutor | undefined;
	try {
		db = (await dbConnect()) as DbExecutor;

		let query = `
			SELECT pa.id, pa.original_slip_id, pa.employee_id, pa.target_month,
			       pa.amount, pa.reason, pa.created_by, pa.idempotency_key,
			       pa.applied_slip_id, pa.applied_at, pa.created_at,
			       CONCAT(e.first_name, ' ', e.last_name) AS employee_name,
			       e.employee_id AS employee_code,
			       orig.month AS original_month
			  FROM payroll_adjustments pa
			  JOIN employees e ON e.id = pa.employee_id
			  JOIN payroll_slips orig ON orig.id = pa.original_slip_id
			 WHERE 1 = 1`;
		const params: unknown[] = [];
		if (employeeId !== null) {
			query += ` AND pa.employee_id = ?`;
			params.push(employeeId);
		}
		if (targetMonth !== null) {
			query += ` AND pa.target_month = ?`;
			params.push(targetMonth);
		}
		if (status === 'pending') {
			query += ` AND pa.applied_slip_id IS NULL`;
		}
		if (status === 'applied') {
			query += ` AND pa.applied_slip_id IS NOT NULL`;
		}
		query += ` ORDER BY pa.id DESC LIMIT 100`;

		const [rows] = (await db.execute(query, params)) as [
			AdjustmentRow[],
			unknown,
		];

		const caches: DestinationCaches = {
			employees: new Map(),
			runs: new Map(),
			slips: new Map(),
		};
		const data: Array<Record<string, unknown>> = [];
		for (const row of rows) {
			const rowTargetMonth = dateText(row.target_month);
			const destination = rowTargetMonth
				? await loadDestination(
						db,
						Number(row.employee_id),
						rowTargetMonth,
						caches
					)
				: {
						status: 'unavailable' as const,
						code: 'employee_unavailable',
						message:
							'The target month of this adjustment is unavailable.',
					};
			data.push(serialize(row, destination));
		}

		return NextResponse.json({ success: true, data });
	} catch (error) {
		console.error('GET /api/payroll/adjustments error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to fetch payroll adjustments',
				details: errorMessage(error),
				code: 'payroll_adjustment_failed',
			},
			{ status: 500 }
		);
	} finally {
		if (db) db.release();
	}
}
