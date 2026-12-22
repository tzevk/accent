import { NextResponse } from 'next/server';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { checkPermission } from '@/utils/permissions';
import { logActivity } from '@/utils/activity-logger';
import { notifyLeaveApprovers } from '@/utils/notifications';
import {
	calculateLeaveDays,
	ensureNoLeaveOverlap,
	getActiveHolidaysInRange,
	lockLeaveEmployee,
	MAX_LEAVE_RANGE_DAYS,
	parseDateInput,
	parseLeaveAcknowledgment,
} from '@/utils/leave-helpers';
import { isSelfServiceLeaveCode } from '@/server/leaves/balances';

const VALID_STATUSES = ['pending', 'approved', 'rejected'];

type Row = Record<string, unknown>;
type DrizzleDb = MySql2Database<Record<string, never>>;

class LeaveRouteError extends Error {
	readonly status: number;
	readonly code: string;
	readonly data?: unknown;

	constructor(status: number, code: string, message: string, data?: unknown) {
		super(message);
		this.name = 'LeaveRouteError';
		this.status = status;
		this.code = code;
		this.data = data;
	}
}

function toDrizzle(db: PoolConnection): DrizzleDb {
	return drizzle({ client: db });
}

/**
 * Drizzle's raw `execute` returns mysql2's `[rows, fields]` tuple; be
 * tolerant of a driver version that hands back the rows array directly.
 */
function rowsOf(value: unknown): Row[] {
	let candidate: unknown = value;
	if (Array.isArray(candidate) && Array.isArray(candidate[0])) {
		candidate = candidate[0];
	}
	if (!Array.isArray(candidate)) return [];
	return candidate.filter(
		(row): row is Row =>
			row !== null && typeof row === 'object' && !Array.isArray(row)
	);
}

function headerOf(value: unknown): Row {
	if (
		Array.isArray(value) &&
		value.length > 0 &&
		value[0] !== null &&
		typeof value[0] === 'object' &&
		!Array.isArray(value[0])
	) {
		return value[0] as Row;
	}
	if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
		return value as Row;
	}
	return {};
}

function dateText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = String(value);
	return text.length >= 10 ? text.slice(0, 10) : text;
}

function integerId(value: unknown): number | null {
	const number =
		typeof value === 'number'
			? value
			: typeof value === 'string' && value.trim() !== ''
				? Number(value)
				: Number.NaN;
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function parseDateArray(value: unknown): string[] {
	let parsed: unknown = value;
	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(parsed)) return [];
	const dates: string[] = [];
	for (const entry of parsed) {
		const date = parseDateInput(entry);
		if (date) dates.push(date);
	}
	return dates;
}

function sameDateSet(
	left: readonly string[],
	right: readonly string[]
): boolean {
	const a = [...new Set(left)].sort();
	const b = [...new Set(right)].sort();
	return a.length === b.length && a.every((date, index) => date === b[index]);
}

function decimalOrNull(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function publicApplication(row: Row): Row {
	return {
		id: row.id,
		user_id: row.user_id,
		applicant_name: row.applicant_name,
		leave_type_id: row.leave_type_id,
		leave_type_name: row.leave_type_name,
		leave_type_code: row.leave_type_code,
		is_paid: row.is_paid,
		reason: row.reason,
		status: row.status,
		reviewed_by: row.reviewed_by,
		reviewer_name: row.reviewer_name,
		reviewed_at: row.reviewed_at,
		review_notes: row.review_notes,
		created_at: row.created_at,
		employee_id: integerId(row.employee_id),
		start_date: dateText(row.start_date),
		end_date: dateText(row.end_date),
		half_day: Number(row.half_day) === 1,
		duration_days: Number(row.duration_days),
		sandwich_acknowledged_dates: parseDateArray(
			row.sandwich_acknowledged_dates
		),
		applied_paid_days: decimalOrNull(row.applied_paid_days),
		applied_unpaid_days: decimalOrNull(row.applied_unpaid_days),
	};
}

function asDomainError(error: unknown): {
	status: number;
	code: string;
	message: string;
	data?: unknown;
} | null {
	if (!(error instanceof Error)) return null;
	if (!('status' in error) || !('code' in error)) return null;
	const status = error.status;
	const code = error.code;
	if (
		typeof status !== 'number' ||
		!Number.isInteger(status) ||
		status < 400 ||
		status > 599 ||
		typeof code !== 'string' ||
		code.length === 0
	) {
		return null;
	}
	return {
		status,
		code,
		message: error.message || 'Request failed',
		data: 'data' in error ? error.data : undefined,
	};
}

function errorResponse(error: unknown, fallback: string) {
	const domain = asDomainError(error);
	if (domain) {
		return NextResponse.json(
			{
				success: false,
				error: domain.message,
				code: domain.code,
				...(domain.data !== undefined ? { data: domain.data } : {}),
			},
			{ status: domain.status }
		);
	}
	console.error(fallback, error instanceof Error ? error.name : 'UnknownError');
	return NextResponse.json(
		{ success: false, error: fallback },
		{ status: 500 }
	);
}

/**
 * GET /api/leaves
 *
 * Lists leave applications. `scope=mine` is the historical default for
 * callers without the review grant; an explicit `scope=team` needs both
 * effective `leaves:read` and `leaves:approve`. `status=live` means
 * pending + approved. `order=reviewed` lists decided applications by
 * reviewed_at/id (not created_at) for decision feeds. The response carries
 * `has_more` from a limit+1 read.
 */
export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const user = authResult.user;
	const canApprove =
		checkPermission(user, RESOURCES.LEAVES, PERMISSIONS.READ) &&
		checkPermission(user, RESOURCES.LEAVES, PERMISSIONS.APPROVE);

	const { searchParams } = new URL(request.url);
	const scope = searchParams.get('scope');
	if (scope !== null && scope !== 'mine' && scope !== 'team') {
		return NextResponse.json(
			{ success: false, error: "scope must be 'mine' or 'team'" },
			{ status: 400 }
		);
	}
	if (scope === 'team' && !canApprove) {
		return NextResponse.json(
			{ success: false, error: 'Forbidden: missing permission' },
			{ status: 403 }
		);
	}
	const mineOnly = scope === 'mine' || (scope === null && !canApprove);

	const status = searchParams.get('status');
	if (
		status !== null &&
		status !== 'live' &&
		!VALID_STATUSES.includes(status)
	) {
		return NextResponse.json(
			{
				success: false,
				error: "status must be 'live', 'pending', 'approved' or 'rejected'",
			},
			{ status: 400 }
		);
	}

	const order = searchParams.get('order');
	if (order !== null && order !== 'reviewed') {
		return NextResponse.json(
			{ success: false, error: "order must be 'reviewed'" },
			{ status: 400 }
		);
	}

	const from = parseDateInput(searchParams.get('from') ?? '');
	if (searchParams.get('from') && !from) {
		return NextResponse.json(
			{ success: false, error: 'from must be YYYY-MM-DD' },
			{ status: 400 }
		);
	}
	const to = parseDateInput(searchParams.get('to') ?? '');
	if (searchParams.get('to') && !to) {
		return NextResponse.json(
			{ success: false, error: 'to must be YYYY-MM-DD' },
			{ status: 400 }
		);
	}

	const rawLimit = Number(searchParams.get('limit')) || 50;
	const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 200);
	const rawPage = Number(searchParams.get('page')) || 1;
	const page = Math.max(Math.trunc(rawPage), 1);
	const offset = (page - 1) * limit;

	let db: PoolConnection | undefined;
	try {
		db = (await dbConnect()) as unknown as PoolConnection;
		const ddb = toDrizzle(db);

		const conditions: SQL[] = [sql`la.isDelete = 0`];
		if (mineOnly) {
			conditions.push(sql`la.user_id = ${user.id}`);
		} else {
			const userId = integerId(searchParams.get('user_id'));
			if (userId !== null) conditions.push(sql`la.user_id = ${userId}`);
		}
		if (status === 'live') {
			conditions.push(sql`la.status IN ('pending', 'approved')`);
		} else if (status) {
			conditions.push(sql`la.status = ${status}`);
		}
		if (from) conditions.push(sql`la.end_date >= ${from}`);
		if (to) conditions.push(sql`la.start_date <= ${to}`);
		if (order === 'reviewed') {
			conditions.push(sql`la.reviewed_at IS NOT NULL`);
			if (!status) {
				conditions.push(sql`la.status IN ('approved', 'rejected')`);
			}
		}

		const orderBy =
			order === 'reviewed'
				? sql`ORDER BY la.reviewed_at DESC, la.id DESC`
				: sql`ORDER BY la.created_at DESC, la.id DESC`;

		const result = await ddb.execute(sql`
			SELECT la.id, la.user_id, la.employee_id, u.full_name AS applicant_name,
			       la.leave_type_id, lt.name AS leave_type_name, lt.code AS leave_type_code,
			       lt.is_paid, la.start_date, la.end_date, la.half_day, la.duration_days,
			       la.reason, la.status, la.reviewed_by, r.full_name AS reviewer_name,
			       la.reviewed_at, la.review_notes, la.created_at,
			       la.sandwich_acknowledged_dates,
			       la.applied_paid_days, la.applied_unpaid_days
			FROM leave_applications la
			JOIN users u ON la.user_id = u.id
			JOIN leave_types lt ON la.leave_type_id = lt.id
			LEFT JOIN users r ON la.reviewed_by = r.id
			WHERE ${sql.join(conditions, sql` AND `)}
			${orderBy}
			LIMIT ${limit + 1} OFFSET ${offset}
		`);

		const rows = rowsOf(result);
		const hasMore = rows.length > limit;
		return NextResponse.json({
			success: true,
			data: rows.slice(0, limit).map(publicApplication),
			has_more: hasMore,
		});
	} catch (error) {
		return errorResponse(error, 'Failed to fetch leave applications');
	} finally {
		if (db) await db.release();
	}
}

/**
 * POST /api/leaves
 *
 * Creates a pending application for the caller's canonical Employee link.
 * The users row is validated/locked inside the transaction before taking the
 * shared Employee mutex; the link therefore cannot go stale between cached
 * authentication and the write. Duration and Sandwich dates are always
 * server-derived from the active calendar, and the exact acknowledged date
 * array is persisted for later review.
 */
export async function POST(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.CREATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const user = authResult.user;

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json(
			{ success: false, error: 'Invalid JSON body' },
			{ status: 400 }
		);
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return NextResponse.json(
			{ success: false, error: 'Request body must be a JSON object' },
			{ status: 400 }
		);
	}
	const fields = body as Row;

	const leaveTypeId = integerId(fields.leave_type_id);
	const startDate = parseDateInput(fields.start_date);
	const endDate = parseDateInput(fields.end_date);
	const halfDayValue = fields.half_day;
	if (halfDayValue !== undefined && typeof halfDayValue !== 'boolean') {
		return NextResponse.json(
			{ success: false, error: 'half_day must be a boolean' },
			{ status: 400 }
		);
	}
	const halfDay = halfDayValue === true;
	const reason = typeof fields.reason === 'string' ? fields.reason.trim() : '';

	if (leaveTypeId === null) {
		return NextResponse.json(
			{ success: false, error: 'A valid leave type is required' },
			{ status: 400 }
		);
	}
	if (!startDate || !endDate) {
		return NextResponse.json(
			{
				success: false,
				error: 'start_date and end_date are required as YYYY-MM-DD',
			},
			{ status: 400 }
		);
	}
	if (!reason) {
		return NextResponse.json(
			{ success: false, error: 'Reason is required' },
			{ status: 400 }
		);
	}

	const calendarDays =
		Math.round(
			(Date.parse(`${endDate}T00:00:00Z`) -
				Date.parse(`${startDate}T00:00:00Z`)) /
				86_400_000
		) + 1;
	if (calendarDays <= 0) {
		return NextResponse.json(
			{ success: false, error: 'end_date must be on or after start_date' },
			{ status: 400 }
		);
	}
	if (calendarDays > MAX_LEAVE_RANGE_DAYS) {
		return NextResponse.json(
			{
				success: false,
				error: `Leave range cannot exceed ${MAX_LEAVE_RANGE_DAYS} days`,
			},
			{ status: 400 }
		);
	}
	if (halfDay && startDate !== endDate) {
		return NextResponse.json(
			{ success: false, error: 'Half-day applies only to a single-date leave' },
			{ status: 400 }
		);
	}

	const acknowledged = parseLeaveAcknowledgment(fields);
	if (acknowledged === null) {
		return NextResponse.json(
			{
				success: false,
				error:
					'sandwich_acknowledged_dates must be an array of YYYY-MM-DD dates',
			},
			{ status: 400 }
		);
	}

	type CreatedLeave = {
		id: number;
		employeeId: number;
		leaveTypeName: string;
		durationDays: number;
		sandwichDates: string[];
	};

	const createdOutcome: CreatedLeave | Response = await withTransaction(
		async (raw) => {
			const ddb = toDrizzle(raw);
			const rawConnection = raw as unknown as PoolConnection;

			// Lock the account row first: cached authentication may still
			// describe a link that an administrator has just repaired.
			const accountRows = rowsOf(
				await ddb.execute(sql`
					SELECT id, employee_id, vendor_id, account_type, is_active, status, isDelete
					FROM users
					WHERE id = ${user.id}
					FOR UPDATE
				`)
			);
			const account = accountRows[0];
			if (!account) {
				throw new LeaveRouteError(
					401,
					'unauthorized',
					'Your account is no longer available'
				);
			}
			const employeeId = integerId(account.employee_id);
			const accountEnabled =
				Number(account.isDelete) !== 1 &&
				(account.is_active === 1 ||
					account.is_active === true ||
					account.is_active === null ||
					account.is_active === undefined) &&
				(account.status === 'active' ||
					account.status === '' ||
					account.status === null ||
					account.status === undefined) &&
				(account.account_type === 'employee' ||
					account.account_type === '' ||
					account.account_type === null ||
					account.account_type === undefined) &&
				(account.vendor_id === null ||
					account.vendor_id === undefined ||
					account.vendor_id === '' ||
					Number(account.vendor_id) === 0);
			if (!employeeId || !accountEnabled) {
				throw new LeaveRouteError(
					409,
					'employee_link_required',
					'Your account is not linked to an active Employee. Contact an administrator.'
				);
			}

			const typeRows = rowsOf(
				await ddb.execute(sql`
					SELECT id, name, code
					FROM leave_types
					WHERE id = ${leaveTypeId} AND isDelete = 0
				`)
			);
			if (typeRows.length === 0) {
				throw new LeaveRouteError(
					404,
					'leave_type_not_found',
					'Leave type not found'
				);
			}
			if (!isSelfServiceLeaveCode(typeRows[0].code)) {
				throw new LeaveRouteError(
					400,
					'leave_type_not_available',
					'Only Paid Leave and Earned Leave can be requested'
				);
			}

			// Shared per-Employee mutex. It is acquired after the users
			// row lock and before the application insert / overlap read.
			await lockLeaveEmployee(rawConnection, employeeId);
			await ensureNoLeaveOverlap(rawConnection, employeeId, startDate, endDate);

			const holidays = await getActiveHolidaysInRange(
				rawConnection,
				startDate,
				endDate
			);
			const plan = calculateLeaveDays(startDate, endDate, halfDay, holidays);
			if (plan.duration_days <= 0) {
				throw new LeaveRouteError(
					400,
					'no_billable_days',
					'Leave range contains no billable working days (Weekly Off/Holiday only)'
				);
			}
			if (!sameDateSet(acknowledged, plan.sandwich_dates)) {
				throw new LeaveRouteError(
					400,
					'sandwich_acknowledgment_required',
					plan.sandwich_dates.length > 0
						? `Sandwich applies: ${plan.sandwich_dates.length} extra day(s) (${plan.sandwich_dates.join(', ')}) will be deducted in addition to ${plan.duration_days} working day(s). Resubmit with the exact sandwich_acknowledged_dates.`
						: 'Sandwich acknowledgment mismatch: this range has no extra Sandwich days.',
					{
						duration_days: plan.duration_days,
						sandwich_dates: plan.sandwich_dates,
						sandwich_days_count: plan.sandwich_dates.length,
					}
				);
			}

			const insertResult = await ddb.execute(sql`
				INSERT INTO leave_applications
					(user_id, employee_id, leave_type_id, start_date, end_date,
					 half_day, duration_days, reason, status,
					 sandwich_acknowledged_dates)
				VALUES
					(${user.id}, ${employeeId}, ${leaveTypeId}, ${startDate}, ${endDate},
					 ${halfDay ? 1 : 0}, ${plan.duration_days}, ${reason}, 'pending',
					 ${plan.sandwich_dates.length > 0 ? JSON.stringify(plan.sandwich_dates) : null})
			`);
			const insertId = integerId(headerOf(insertResult).insertId);
			if (insertId === null) {
				throw new Error('Leave application insert did not return an id');
			}
			return {
				id: insertId,
				employeeId,
				leaveTypeName: String(typeRows[0].name),
				durationDays: plan.duration_days,
				sandwichDates: plan.sandwich_dates,
			};
		},
		{ isolation: 'READ COMMITTED' }
	).catch((error) =>
		errorResponse(error, 'Failed to create leave application')
	);
	if (createdOutcome instanceof Response) return createdOutcome;
	const created = createdOutcome;

	await logActivity({
		userId: user.id,
		actionType: 'create',
		resourceType: 'leave_applications',
		resourceId: created.id,
		description: `Applied for ${created.leaveTypeName} (${created.durationDays} day(s), ${startDate} → ${endDate}${
			created.sandwichDates.length > 0
				? `, +${created.sandwichDates.length} sandwich day(s)`
				: ''
		})`,
		details: null,
		request,
		status: 'success',
	});

	// Notification insertion owns its failure; awaiting it still lets the
	// platform finish the write before the serverless invocation freezes.
	await notifyLeaveApprovers({
		applicantId: user.id,
		applicantName: user.full_name ?? null,
		leaveTypeName: created.leaveTypeName,
		durationDays: created.durationDays + created.sandwichDates.length,
		startDate,
	});

	return NextResponse.json(
		{
			success: true,
			data: {
				id: created.id,
				user_id: user.id,
				employee_id: created.employeeId,
				leave_type_id: leaveTypeId,
				leave_type_name: created.leaveTypeName,
				start_date: startDate,
				end_date: endDate,
				half_day: halfDay,
				duration_days: created.durationDays,
				sandwich_days: created.sandwichDates,
				sandwich_days_count: created.sandwichDates.length,
				sandwich_acknowledged_dates: created.sandwichDates,
				reason,
				status: 'pending',
				applied_paid_days: null,
				applied_unpaid_days: null,
			},
		},
		{ status: 201 }
	);
}
