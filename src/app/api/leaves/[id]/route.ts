import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withTransaction } from '@/utils/database';
import {
	ensurePermission,
	getCurrentUser,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { checkPermission } from '@/utils/permissions';
import { logActivity } from '@/utils/activity-logger';
import {
	applyApprovedLeave,
	calculateLeaveDays,
	ensureNoLeaveOverlap,
	getActiveHolidaysInRange,
	lockLeaveEmployee,
	parseLeaveAcknowledgment,
	revertApprovedLeave,
} from '@/utils/leave-helpers';
import { refreshAttendanceSummaries } from '@/server/leaves/attendance-summary';
import { reconcileAttendanceSandwich } from '@/server/leaves/manual-sandwich';

const VALID_STATUSES = ['pending', 'approved', 'rejected'];

type Row = Record<string, unknown>;
type DrizzleDb = MySql2Database<Record<string, never>>;

type LeavePlan = {
	duration_days: number;
	sandwich_dates: string[];
};

type LeaveAudit = Awaited<ReturnType<typeof applyApprovedLeave>>;

type LeaveApplication = {
	id: number;
	user_id: number;
	employee_id: number | null;
	leave_type_id: number;
	start_date: string;
	end_date: string;
	half_day: boolean;
	duration_days: number;
	status: string;
	reviewed_by: number | null;
	reviewed_at: string | null;
	review_notes: string | null;
	written_attendance: string | null;
	sandwich_acknowledged_dates: string | null;
	code: string;
	is_paid: number;
	requires_balance: number;
	default_annual_quota: number;
};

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

function affectedRowsOf(value: unknown): number {
	const header = Array.isArray(value) ? value[0] : value;
	if (header === null || typeof header !== 'object' || Array.isArray(header)) {
		return 0;
	}
	if (!('affectedRows' in header)) return 0;
	const affected = header.affectedRows;
	return typeof affected === 'number' ? affected : 0;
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

function decimalOrNull(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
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
		if (typeof entry !== 'string') continue;
		const date = dateText(entry);
		if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) dates.push(date);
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

function uniqueDates(...groups: ReadonlyArray<readonly string[]>): string[] {
	return [...new Set(groups.flat())].sort();
}

function normalizeApplication(row: Row): LeaveApplication {
	return {
		id: Number(row.id),
		user_id: Number(row.user_id),
		employee_id: integerId(row.employee_id),
		leave_type_id: Number(row.leave_type_id),
		start_date: dateText(row.start_date) ?? '',
		end_date: dateText(row.end_date) ?? '',
		half_day: Number(row.half_day) === 1,
		duration_days: Number(row.duration_days),
		status: String(row.status),
		reviewed_by: integerId(row.reviewed_by),
		reviewed_at:
			row.reviewed_at === null || row.reviewed_at === undefined
				? null
				: String(row.reviewed_at),
		review_notes:
			row.review_notes === null || row.review_notes === undefined
				? null
				: String(row.review_notes),
		written_attendance:
			row.written_attendance === null || row.written_attendance === undefined
				? null
				: String(row.written_attendance),
		sandwich_acknowledged_dates:
			row.sandwich_acknowledged_dates === null ||
			row.sandwich_acknowledged_dates === undefined
				? null
				: String(row.sandwich_acknowledged_dates),
		code: String(row.code ?? ''),
		is_paid: Number(row.is_paid) === 1 ? 1 : 0,
		requires_balance: Number(row.requires_balance) === 1 ? 1 : 0,
		default_annual_quota:
			row.default_annual_quota === null ||
			row.default_annual_quota === undefined
				? 0
				: Number(row.default_annual_quota),
	};
}

function conflictPreview(app: LeaveApplication, plan?: LeavePlan): Row {
	const sandwichDates =
		plan?.sandwich_dates ?? parseDateArray(app.sandwich_acknowledged_dates);
	return {
		id: app.id,
		status: app.status,
		employee_id: app.employee_id,
		duration_days: plan?.duration_days ?? app.duration_days,
		sandwich_dates: sandwichDates,
		sandwich_days_count: sandwichDates.length,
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

async function loadSnapshot(
	ddb: DrizzleDb,
	id: number,
	forUpdate: boolean
): Promise<Row | null> {
	const result = await ddb.execute(sql`
		SELECT id, user_id, employee_id, leave_type_id, start_date, end_date,
		       half_day, duration_days, status, reviewed_by, reviewed_at,
		       review_notes, written_attendance, sandwich_acknowledged_dates
		FROM leave_applications
		WHERE id = ${id} AND isDelete = 0
		${forUpdate ? sql`FOR UPDATE` : sql``}
	`);
	return rowsOf(result)[0] ?? null;
}

async function loadType(
	ddb: DrizzleDb,
	leaveTypeId: number
): Promise<Row | null> {
	const result = await ddb.execute(sql`
		SELECT code, is_paid, requires_balance, default_annual_quota
		FROM leave_types
		WHERE id = ${leaveTypeId}
	`);
	return rowsOf(result)[0] ?? null;
}

async function loadApplicationForUpdate(
	ddb: DrizzleDb,
	id: number
): Promise<LeaveApplication | null> {
	const row = await loadSnapshot(ddb, id, true);
	if (!row) return null;
	const type = await loadType(ddb, Number(row.leave_type_id));
	if (!type) {
		throw new LeaveRouteError(
			409,
			'leave_type_unavailable',
			'Leave type is no longer available'
		);
	}
	return normalizeApplication({ ...row, ...type });
}

function staleConflict(): LeaveRouteError {
	return new LeaveRouteError(
		409,
		'stale_status',
		'Leave application changed; reload and retry'
	);
}

/**
 * PATCH /api/leaves/[id]
 *
 * Review workflow — requires leaves:approve. `expected_status` is mandatory
 * so a reviewer cannot approve a proposal they did not see. Approval
 * re-derives the billable calendar and the exact Sandwich dates; the caller
 * may confirm them explicitly, or the persisted submission acknowledgement
 * is accepted only when it matches exactly (legacy requests with newly
 * bracketed off-days need a current confirmation). Side effects and the
 * status write share one READ COMMITTED transaction serialized by the
 * shared Employee mutex; a failed expected-state predicate rolls them back.
 */
export async function PATCH(
	request: Request,
	{ params }: { params: Promise<{ id: string }> }
) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.LEAVES,
		PERMISSIONS.APPROVE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const reviewer = authResult.user;
	const { id: rawId } = await params;
	const id = Number(rawId);
	if (!Number.isInteger(id) || id <= 0) {
		return NextResponse.json(
			{ success: false, error: 'Invalid application id' },
			{ status: 400 }
		);
	}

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

	const nextStatus = typeof fields.status === 'string' ? fields.status : '';
	if (!VALID_STATUSES.includes(nextStatus)) {
		return NextResponse.json(
			{
				success: false,
				error: "status must be 'approved', 'rejected' or 'pending'",
			},
			{ status: 400 }
		);
	}
	const expectedStatus =
		typeof fields.expected_status === 'string' ? fields.expected_status : '';
	if (!VALID_STATUSES.includes(expectedStatus)) {
		return NextResponse.json(
			{
				success: false,
				error:
					"expected_status is required and must be 'approved', 'rejected' or 'pending'",
				code: 'expected_status_required',
			},
			{ status: 400 }
		);
	}
	if (
		fields.review_notes !== undefined &&
		fields.review_notes !== null &&
		typeof fields.review_notes !== 'string'
	) {
		return NextResponse.json(
			{ success: false, error: 'review_notes must be a string' },
			{ status: 400 }
		);
	}
	const reviewNotes =
		typeof fields.review_notes === 'string' && fields.review_notes.trim()
			? fields.review_notes.trim()
			: null;
	if (nextStatus === 'rejected' && !reviewNotes) {
		return NextResponse.json(
			{
				success: false,
				error: 'review_notes is required when rejecting a leave',
			},
			{ status: 400 }
		);
	}

	const hasSuppliedAck =
		Object.prototype.hasOwnProperty.call(
			fields,
			'sandwich_acknowledged_dates'
		) ||
		Object.prototype.hasOwnProperty.call(fields, 'acknowledged_sandwich_dates');
	let acknowledged: string[] = [];
	if (hasSuppliedAck) {
		const parsed = parseLeaveAcknowledgment(fields);
		if (parsed === null) {
			return NextResponse.json(
				{
					success: false,
					error:
						'sandwich_acknowledged_dates must be an array of YYYY-MM-DD dates',
					code: 'invalid_acknowledgment',
				},
				{ status: 400 }
			);
		}
		acknowledged = parsed;
	}

	try {
		const updated = await withTransaction(
			async (raw) => {
				const ddb = toDrizzle(raw);
				const rawConnection = raw as unknown as PoolConnection;

				const resolved = rowsOf(
					await ddb.execute(sql`
						SELECT employee_id
						FROM leave_applications
						WHERE id = ${id} AND isDelete = 0
					`)
				)[0];
				if (!resolved) {
					throw new LeaveRouteError(
						404,
						'not_found',
						'Leave application not found'
					);
				}

				// Resolve the stable Employee before acquiring the shared
				// mutex, then re-read the application under that mutex.
				let employeeId = integerId(resolved.employee_id);
				if (employeeId !== null) {
					await lockLeaveEmployee(rawConnection, employeeId);
				}
				const app = await loadApplicationForUpdate(ddb, id);
				if (!app) {
					throw new LeaveRouteError(
						404,
						'not_found',
						'Leave application not found'
					);
				}
				const snapshotEmployee = app.employee_id;
				if (snapshotEmployee !== employeeId) {
					throw new LeaveRouteError(
						409,
						'employee_link_changed',
						'The Employee link changed while reviewing; reload and retry'
					);
				}
				employeeId = snapshotEmployee;

				if (app.status !== expectedStatus) {
					throw staleConflict();
				}
				if (app.status === nextStatus) {
					throw new LeaveRouteError(
						409,
						'already_in_status',
						`Leave application is already ${nextStatus}`
					);
				}

				const leavingApproval = app.status === 'approved';
				const approving = nextStatus === 'approved';
				const enteringLive = nextStatus === 'pending' || approving;
				if ((leavingApproval || enteringLive) && employeeId === null) {
					throw new LeaveRouteError(
						409,
						'employee_link_required',
						'This request has no recorded Employee. Ask an administrator to review its history.'
					);
				}

				let holidays: Set<string> | undefined;
				let plan: LeavePlan | null = null;
				if (approving) {
					holidays = await getActiveHolidaysInRange(
						rawConnection,
						app.start_date,
						app.end_date
					);
					plan = calculateLeaveDays(
						app.start_date,
						app.end_date,
						app.half_day,
						holidays
					);
					if (hasSuppliedAck) {
						if (!sameDateSet(acknowledged, plan.sandwich_dates)) {
							throw new LeaveRouteError(
								409,
								'sandwich_acknowledgment_required',
								plan.sandwich_dates.length > 0
									? `Sandwich applies: ${plan.sandwich_dates.length} extra day(s) (${plan.sandwich_dates.join(', ')}). Confirm the exact dates before approving.`
									: 'Sandwich acknowledgment mismatch: this range has no extra Sandwich days.',
								conflictPreview(app, plan)
							);
						}
					} else if (
						!sameDateSet(
							parseDateArray(app.sandwich_acknowledged_dates),
							plan.sandwich_dates
						)
					) {
						throw new LeaveRouteError(
							409,
							'sandwich_acknowledgment_required',
							plan.sandwich_dates.length > 0
								? `This leave now has ${plan.sandwich_dates.length} Sandwich extra day(s) (${plan.sandwich_dates.join(', ')}). Confirm the exact dates before approving.`
								: 'Sandwich acknowledgment mismatch: this request must be re-confirmed with the exact dates before approving.',
							conflictPreview(app, plan)
						);
					}
				}

				let audit: LeaveAudit | null = null;
				let affectedDates: string[] = [];
				let appliedPaidDays: number | null = null;
				let appliedUnpaidDays: number | null = null;

				if (leavingApproval) {
					affectedDates = await revertApprovedLeave(rawConnection, app);
					const reconciliation = await reconcileAttendanceSandwich(
						rawConnection,
						employeeId as number,
						affectedDates,
						{ existingOnly: true }
					);
					await refreshAttendanceSummaries(
						rawConnection,
						employeeId as number,
						uniqueDates(affectedDates, reconciliation.touchedDates)
					);
				}

				if (enteringLive) {
					await ensureNoLeaveOverlap(
						rawConnection,
						employeeId as number,
						app.start_date,
						app.end_date,
						id
					);
				}

				if (approving) {
					// The shared helper re-validates the acknowledgement it
					// receives. A legacy row stores NULL, so hand it the exact
					// dates the reviewer just confirmed instead of NULL-as-[].
					const applicationForApproval = hasSuppliedAck
						? {
								...app,
								sandwich_acknowledged_dates: JSON.stringify(acknowledged),
							}
						: app;
					audit = await applyApprovedLeave(
						rawConnection,
						applicationForApproval,
						reviewer.id,
						holidays
					);
					const auditDates = audit.affected_dates
						.map((entry) => dateText(entry))
						.filter((entry): entry is string => Boolean(entry));
					affectedDates = uniqueDates(plan?.sandwich_dates ?? [], auditDates);
					const reconciliation = await reconcileAttendanceSandwich(
						rawConnection,
						employeeId as number,
						affectedDates,
						{ existingOnly: true }
					);
					await refreshAttendanceSummaries(
						rawConnection,
						employeeId as number,
						uniqueDates(affectedDates, reconciliation.touchedDates)
					);
					appliedPaidDays = decimalOrNull(audit.applied_paid_days);
					appliedUnpaidDays = decimalOrNull(audit.applied_unpaid_days);
				}

				const auditJson = audit ? JSON.stringify(audit) : null;
				// A confirmed approval carries the decided exact dates forward;
				// other transitions preserve whatever the submission stored.
				const acknowledgedUpdate =
					nextStatus === 'approved'
						? sql`, sandwich_acknowledged_dates = ${
								plan && plan.sandwich_dates.length > 0
									? JSON.stringify(plan.sandwich_dates)
									: null
							}`
						: sql``;
				const write = await ddb.execute(sql`
					UPDATE leave_applications
					SET status = ${nextStatus},
					    duration_days = ${plan?.duration_days ?? app.duration_days},
					    review_notes = ${reviewNotes},
					    reviewed_by = ${reviewer.id},
					    reviewed_at = NOW(),
					    written_attendance = ${auditJson},
					    applied_paid_days = ${appliedPaidDays},
					    applied_unpaid_days = ${appliedUnpaidDays}${acknowledgedUpdate}
					WHERE id = ${id} AND isDelete = 0 AND status = ${expectedStatus}
				`);
				if (affectedRowsOf(write) === 0) {
					throw staleConflict();
				}

				const responsePlan = plan ?? {
					duration_days: app.duration_days,
					sandwich_dates: parseDateArray(app.sandwich_acknowledged_dates),
				};
				return {
					id,
					status: nextStatus,
					employee_id: employeeId,
					review_notes: reviewNotes,
					duration_days: responsePlan.duration_days,
					sandwich_dates: responsePlan.sandwich_dates,
					sandwich_days_count: responsePlan.sandwich_dates.length,
					applied_paid_days: appliedPaidDays,
					applied_unpaid_days: appliedUnpaidDays,
				};
			},
			{ isolation: 'READ COMMITTED' }
		);

		await logActivity({
			userId: reviewer.id,
			actionType:
				nextStatus === 'approved'
					? 'approve'
					: nextStatus === 'rejected'
						? 'reject'
						: 'status_change',
			resourceType: 'leave_applications',
			resourceId: id,
			description: `Leave application #${id} ${nextStatus}`,
			details: { previous_status: expectedStatus, status: nextStatus },
			request,
			status: 'success',
		});

		return NextResponse.json({ success: true, data: updated });
	} catch (error) {
		return errorResponse(error, 'Failed to update leave');
	}
}

/**
 * DELETE /api/leaves/[id]
 *
 * Owner may withdraw a pending request; `leaves:delete` holders may remove
 * any application. An approved request is reversed first. Deletion uses the
 * application row lock plus a status predicate, so a concurrent review
 * cannot be silently discarded: a failed guard is a 409. Legacy rows without
 * a durable Employee link can be withdrawn while pending but cannot be
 * approved or reversed.
 */
export async function DELETE(
	request: Request,
	{ params }: { params: Promise<{ id: string }> }
) {
	const user = await getCurrentUser(request);
	if (!user) {
		return NextResponse.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	}

	const { id: rawId } = await params;
	const id = Number(rawId);
	if (!Number.isInteger(id) || id <= 0) {
		return NextResponse.json(
			{ success: false, error: 'Invalid application id' },
			{ status: 400 }
		);
	}

	const expectedParam = new URL(request.url).searchParams.get(
		'expected_status'
	);
	if (expectedParam !== null && !VALID_STATUSES.includes(expectedParam)) {
		return NextResponse.json(
			{
				success: false,
				error: "expected_status must be 'approved', 'rejected' or 'pending'",
			},
			{ status: 400 }
		);
	}

	const canDeleteAny =
		user.is_super_admin === 1 ||
		user.is_super_admin === true ||
		checkPermission(user, RESOURCES.LEAVES, PERMISSIONS.DELETE);

	try {
		const result = await withTransaction(
			async (raw) => {
				const ddb = toDrizzle(raw);
				const rawConnection = raw as unknown as PoolConnection;

				const resolved = rowsOf(
					await ddb.execute(sql`
						SELECT user_id, employee_id
						FROM leave_applications
						WHERE id = ${id} AND isDelete = 0
					`)
				)[0];
				if (!resolved) {
					return { ok: false as const, status: 404 };
				}

				const isOwner = Number(resolved.user_id) === Number(user.id);
				if (!canDeleteAny && !isOwner) {
					return { ok: false as const, status: 403 };
				}

				let employeeId = integerId(resolved.employee_id);
				if (employeeId !== null) {
					await lockLeaveEmployee(rawConnection, employeeId);
				}
				const app = await loadApplicationForUpdate(ddb, id);
				if (!app) {
					return { ok: false as const, status: 404 };
				}
				if (app.employee_id !== employeeId) {
					throw new LeaveRouteError(
						409,
						'employee_link_changed',
						'The Employee link changed; reload and retry'
					);
				}
				employeeId = app.employee_id;

				const ownerPending = isOwner && app.status === 'pending';
				if (!canDeleteAny && !ownerPending) {
					throw staleConflict();
				}
				if (expectedParam !== null && app.status !== expectedParam) {
					throw new LeaveRouteError(
						409,
						'stale_status',
						'Leave application changed; reload and retry',
						conflictPreview(app)
					);
				}
				if (app.status === 'approved') {
					if (employeeId === null) {
						throw new LeaveRouteError(
							409,
							'employee_link_required',
							'This request has no recorded Employee. Ask an administrator to review its history.',
							conflictPreview(app)
						);
					}
					const touched = await revertApprovedLeave(rawConnection, app);
					const reconciliation = await reconcileAttendanceSandwich(
						rawConnection,
						employeeId,
						touched,
						{ existingOnly: true }
					);
					await refreshAttendanceSummaries(
						rawConnection,
						employeeId,
						uniqueDates(touched, reconciliation.touchedDates)
					);
				}

				const write = await ddb.execute(sql`
					UPDATE leave_applications
					SET isDelete = 1
					WHERE id = ${id} AND isDelete = 0 AND status = ${app.status}
				`);
				if (affectedRowsOf(write) === 0) {
					throw new LeaveRouteError(
						409,
						'stale_status',
						'Leave application changed; reload and retry',
						conflictPreview(app)
					);
				}
				return { ok: true as const };
			},
			{ isolation: 'READ COMMITTED' }
		);

		if (!result.ok) {
			const errors: Record<number, string> = {
				404: 'Leave application not found',
				403: 'You can only withdraw your own pending applications',
			};
			return NextResponse.json(
				{ success: false, error: errors[result.status] },
				{ status: result.status }
			);
		}

		await logActivity({
			userId: user.id,
			actionType: 'delete',
			resourceType: 'leave_applications',
			resourceId: id,
			description: `Leave application #${id} withdrawn/deleted`,
			details: null,
			request,
			status: 'success',
		});

		return NextResponse.json({ success: true, data: { id } });
	} catch (error) {
		return errorResponse(error, 'Failed to delete leave application');
	}
}
