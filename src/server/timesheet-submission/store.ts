import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withDb, withTransaction } from '@/utils/database';
import {
	analyzeDailyEntries,
	buildTimesheetEvidence,
	mapTimesheetSubmissionRow,
	nextSubmissionVersion,
	normalizeSubmissionMonth,
	submissionMonthDate,
	type TimesheetEvidenceAssignment,
	type TimesheetEvidenceSnapshot,
	type TimesheetSubmissionProblem,
	type TimesheetSubmissionRecord,
} from '@/lib/timesheet-submission';
import { employeeTimesheetSubmissions } from './db-schema';

/**
 * Server storage for monthly Timesheet submissions (#491).
 *
 * The Employee identity is never accepted here from the browser: callers pass
 * the Employee that `/api/me/timesheet` resolved from the session. Reads use
 * the effective `logged_activity_assignments.daily_entries` payload, the same
 * source as My Timesheet and the admin report, and never fall back to
 * attendance-derived hours.
 */

type Db = PoolConnection;
type Row = Record<string, unknown>;

export type TimesheetEvidenceResult =
	| { ok: true; evidence: TimesheetEvidenceSnapshot }
	| { ok: false; problem: TimesheetSubmissionProblem; detail: string };

export type SubmitTimesheetResult =
	| { ok: true; submission: TimesheetSubmissionRecord }
	| { ok: false; problem: TimesheetSubmissionProblem; detail: string };

export type MarkTimesheetPayrolledResult =
	| { ok: true; submission: TimesheetSubmissionRecord }
	| { ok: false; reason: 'not_found' | 'already_payrolled' | 'superseded' };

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

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function nullableText(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}

/** The UTC DATETIME value stored for submission and payroll transitions. */
function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Strict read of the month's pay-relevant work.
 *
 * A query failure or an unreadable evidence payload is a named problem. It is
 * never converted to zero, and attendance status hours are never substituted.
 * A successful read with no entries is a genuine zero.
 */
export async function readTimesheetWorkEvidence(
	db: Db,
	employeeId: number,
	month: string,
	readAt: string
): Promise<TimesheetEvidenceResult> {
	let rows: Row[];
	try {
		const ddb = drizzle({ client: db });
		const result = await ddb.execute(sql`
			SELECT uaa.id AS assignment_id,
			       uaa.project_id,
			       uaa.activity_name,
			       uaa.discipline_name,
			       uaa.daily_entries,
			       uaa.work_period_entries,
			       p.project_code,
			       COALESCE(NULLIF(p.project_title, ''), NULLIF(p.name, ''), '') AS project_name
			FROM logged_activity_assignments uaa
			LEFT JOIN projects p ON p.project_id = uaa.project_id
			LEFT JOIN users u ON u.id = uaa.user_id
			WHERE uaa.status <> 'Cancelled'
			  AND (
			    uaa.employee_id = ${employeeId}
			    OR (uaa.employee_id IS NULL AND u.employee_id = ${employeeId})
			  )
			ORDER BY uaa.id
		`);
		rows = rowsOf(result);
	} catch (error) {
		return {
			ok: false,
			problem: 'work_read_failed',
			detail: `Recorded work could not be read: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}

	const assignments: TimesheetEvidenceAssignment[] = [];
	for (const row of rows) {
		const assignmentId = text(row.assignment_id);
		if (!assignmentId) {
			return {
				ok: false,
				problem: 'work_evidence_invalid',
				detail: 'A Project Activity assignment has no identity.',
			};
		}
		// A non-null Work Period projection is authoritative. If it exists but
		// cannot be decoded, the effective read is ambiguous.
		if (
			row.work_period_entries !== null &&
			row.work_period_entries !== undefined
		) {
			const projection = analyzeDailyEntries(row.work_period_entries);
			if (!projection.ok) {
				return {
					ok: false,
					problem: 'work_evidence_invalid',
					detail: `Assignment ${assignmentId}: ${projection.detail}`,
				};
			}
		}
		const effective = analyzeDailyEntries(row.daily_entries);
		if (!effective.ok) {
			return {
				ok: false,
				problem: 'work_evidence_invalid',
				detail: `Assignment ${assignmentId}: ${effective.detail}`,
			};
		}
		const entries = effective.entries.filter((entry) =>
			entry.date.startsWith(month)
		);
		if (entries.length === 0) continue;
		assignments.push({
			assignment_id: assignmentId,
			project_id:
				row.project_id === null || row.project_id === undefined
					? null
					: Number.isSafeInteger(Number(row.project_id)) &&
						  Number(row.project_id) > 0
						? Number(row.project_id)
						: null,
			project_code: nullableText(row.project_code),
			project_name: nullableText(row.project_name),
			activity_name: text(row.activity_name) || 'Unnamed',
			discipline_name: nullableText(row.discipline_name),
			entries,
		});
	}

	return {
		ok: true,
		evidence: buildTimesheetEvidence({
			employeeId,
			month,
			readAt,
			assignments,
		}),
	};
}

/**
 * Submit the current month for the Employee.
 *
 * Transaction order: lock the Employee row (the same lock Work Period writes
 * take), read the effective work, version, supersede any previous unpayrolled
 * submission, and insert the new version. A resubmission never updates a
 * `payrolled` row, so a submitted Payroll Slip keeps its recorded figures.
 */
export async function submitTimesheet(input: {
	employeeId: number;
	userId: number;
	month: string;
	now?: Date;
}): Promise<SubmitTimesheetResult> {
	const month = normalizeSubmissionMonth(input.month);
	if (!month) {
		return {
			ok: false,
			problem: 'month_invalid',
			detail: 'Month must be a real calendar month in YYYY-MM form.',
		};
	}
	const now = input.now ?? new Date();
	const readAt = now.toISOString();
	const submittedAt = databaseDateTime(now);

	return withTransaction(async (db) => {
		const ddb = drizzle({ client: db });
		const locked = await ddb.execute(sql`
			SELECT id FROM employees
			WHERE id = ${input.employeeId} AND isDelete = 0
			FOR UPDATE
		`);
		if (rowsOf(locked).length === 0) {
			return {
				ok: false,
				problem: 'employee_not_linked',
				detail: 'Your User Account is not linked to an active Employee.',
			};
		}

		const evidence = await readTimesheetWorkEvidence(
			db,
			input.employeeId,
			month,
			readAt
		);
		if (!evidence.ok) return evidence;

		const latest = await ddb
			.select({ version: employeeTimesheetSubmissions.version })
			.from(employeeTimesheetSubmissions)
			.where(
				and(
					eq(employeeTimesheetSubmissions.employeeId, input.employeeId),
					eq(employeeTimesheetSubmissions.month, submissionMonthDate(month))
				)
			)
			.orderBy(desc(employeeTimesheetSubmissions.version))
			.limit(1);
		const version = nextSubmissionVersion(latest[0]?.version ?? null);

		// Only an unpayrolled current version is replaced. A payrolled version is
		// permanent payroll evidence even when a correction is submitted later.
		await ddb
			.update(employeeTimesheetSubmissions)
			.set({ status: 'superseded' })
			.where(
				and(
					eq(employeeTimesheetSubmissions.employeeId, input.employeeId),
					eq(employeeTimesheetSubmissions.month, submissionMonthDate(month)),
					eq(employeeTimesheetSubmissions.status, 'submitted')
				)
			);

		await ddb.insert(employeeTimesheetSubmissions).values({
			employeeId: input.employeeId,
			month: submissionMonthDate(month),
			version,
			status: 'submitted',
			payableHours: evidence.evidence.payable_hours,
			evidence: JSON.stringify(evidence.evidence),
			submittedBy: input.userId,
			submittedAt,
		});

		const inserted = await ddb
			.select()
			.from(employeeTimesheetSubmissions)
			.where(
				and(
					eq(employeeTimesheetSubmissions.employeeId, input.employeeId),
					eq(employeeTimesheetSubmissions.month, submissionMonthDate(month)),
					eq(employeeTimesheetSubmissions.version, version)
				)
			)
			.limit(1);
		const record = inserted[0]
			? mapTimesheetSubmissionRow({
					id: inserted[0].id,
					employee_id: inserted[0].employeeId,
					month: inserted[0].month,
					version: inserted[0].version,
					status: inserted[0].status,
					payable_hours: inserted[0].payableHours,
					evidence: inserted[0].evidence,
					submitted_by: inserted[0].submittedBy,
					submitted_at: inserted[0].submittedAt,
					payroll_slip_id: inserted[0].payrollSlipId,
					payrolled_at: inserted[0].payrolledAt,
				})
			: null;
		if (!record) {
			throw new Error('Submitted Timesheet could not be read back.');
		}
		return { ok: true, submission: record };
	});
}

/** The current (highest-version) submission for one Employee and month. */
export async function loadLatestTimesheetSubmission(
	employeeId: number,
	month: string,
	options: { db?: PoolConnection } = {}
): Promise<TimesheetSubmissionRecord | null> {
	const normalized = normalizeSubmissionMonth(month);
	if (!normalized || !Number.isSafeInteger(employeeId) || employeeId <= 0) {
		return null;
	}
	const read = async (db: PoolConnection) => {
		const ddb = drizzle({ client: db });
		const rows = await ddb
			.select()
			.from(employeeTimesheetSubmissions)
			.where(
				and(
					eq(employeeTimesheetSubmissions.employeeId, employeeId),
					eq(
						employeeTimesheetSubmissions.month,
						submissionMonthDate(normalized)
					)
				)
			)
			.orderBy(desc(employeeTimesheetSubmissions.version))
			.limit(1);
		const row = rows[0];
		return row
			? mapTimesheetSubmissionRow({
					id: row.id,
					employee_id: row.employeeId,
					month: row.month,
					version: row.version,
					status: row.status,
					payable_hours: row.payableHours,
					evidence: row.evidence,
					submitted_by: row.submittedBy,
					submitted_at: row.submittedAt,
					payroll_slip_id: row.payrollSlipId,
					payrolled_at: row.payrolledAt,
				})
			: null;
	};
	return options.db ? read(options.db) : withDb(read);
}

/**
 * Current submission per Employee for one month.
 *
 * This is the payroll reader for #492. Each returned record is the highest
 * version for its Employee; `status: 'submitted'` is eligible for a draft
 * Payroll Slip, `payrolled` means a slip already recorded it, and `superseded`
 * only appears if the stored history is inconsistent.
 *
 * Pass the caller's transaction connection as `{ db }` so the read sees the
 * same snapshot as the Payroll Slip write and never waits on a lock the caller
 * holds.
 */
export async function loadMonthTimesheetSubmissions(
	month: string,
	options: { db?: PoolConnection } = {}
): Promise<TimesheetSubmissionRecord[]> {
	const normalized = normalizeSubmissionMonth(month);
	if (!normalized) return [];
	const read = async (db: PoolConnection) => {
		const ddb = drizzle({ client: db });
		const rows = await ddb
			.select()
			.from(employeeTimesheetSubmissions)
			.where(
				eq(employeeTimesheetSubmissions.month, submissionMonthDate(normalized))
			)
			.orderBy(
				employeeTimesheetSubmissions.employeeId,
				desc(employeeTimesheetSubmissions.version)
			);
		const current = new Map<number, TimesheetSubmissionRecord>();
		for (const row of rows) {
			if (current.has(row.employeeId)) continue;
			const record = mapTimesheetSubmissionRow({
				id: row.id,
				employee_id: row.employeeId,
				month: row.month,
				version: row.version,
				status: row.status,
				payable_hours: row.payableHours,
				evidence: row.evidence,
				submitted_by: row.submittedBy,
				submitted_at: row.submittedAt,
				payroll_slip_id: row.payrollSlipId,
				payrolled_at: row.payrolledAt,
			});
			if (record) current.set(row.employeeId, record);
		}
		return [...current.values()];
	};
	return options.db ? read(options.db) : withDb(read);
}

/**
 * Record that a submitted Timesheet version's wages reached a Payroll Slip.
 *
 * Payroll (#494) must call this in the same transaction or savepoint that
 * submits the slip. Pass `{ db }` with the caller's connection for that; with no
 * connection the transition opens its own transaction, which is only safe when
 * nothing else is in flight.
 *
 * A payrolled row is never updated again: retrying with the same slip is
 * idempotent, a different slip is refused, and a superseded row cannot be
 * payrolled.
 */
export async function markTimesheetPayrolled(input: {
	submissionId: number;
	payrollSlipId: number;
	now?: Date;
	db?: PoolConnection;
}): Promise<MarkTimesheetPayrolledResult> {
	if (
		!Number.isSafeInteger(input.submissionId) ||
		input.submissionId <= 0 ||
		!Number.isSafeInteger(input.payrollSlipId) ||
		input.payrollSlipId <= 0
	) {
		return { ok: false, reason: 'not_found' };
	}
	const payrolledAt = databaseDateTime(input.now ?? new Date());
	const transition = async (db: PoolConnection) => {
		const ddb = drizzle({ client: db });
		const rows = await ddb
			.select()
			.from(employeeTimesheetSubmissions)
			.where(eq(employeeTimesheetSubmissions.id, input.submissionId))
			.limit(1)
			.for('update');
		const row = rows[0];
		if (!row) return { ok: false, reason: 'not_found' } as const;
		const existing = mapTimesheetSubmissionRow({
			id: row.id,
			employee_id: row.employeeId,
			month: row.month,
			version: row.version,
			status: row.status,
			payable_hours: row.payableHours,
			evidence: row.evidence,
			submitted_by: row.submittedBy,
			submitted_at: row.submittedAt,
			payroll_slip_id: row.payrollSlipId,
			payrolled_at: row.payrolledAt,
		});
		if (!existing) return { ok: false, reason: 'not_found' } as const;
		if (row.status === 'payrolled') {
			return row.payrollSlipId === input.payrollSlipId
				? ({ ok: true, submission: existing } as const)
				: ({ ok: false, reason: 'already_payrolled' } as const);
		}
		if (row.status !== 'submitted') {
			return { ok: false, reason: 'superseded' } as const;
		}
		await ddb
			.update(employeeTimesheetSubmissions)
			.set({
				status: 'payrolled',
				payrollSlipId: input.payrollSlipId,
				payrolledAt,
			})
			.where(
				and(
					eq(employeeTimesheetSubmissions.id, input.submissionId),
					eq(employeeTimesheetSubmissions.status, 'submitted')
				)
			);
		return {
			ok: true,
			submission: {
				...existing,
				status: 'payrolled',
				payroll_slip_id: input.payrollSlipId,
				payrolled_at: payrolledAt,
			},
		} as const;
	};
	return input.db ? transition(input.db) : withTransaction(transition);
}

export type UnpayrollForSlipResult =
	| {
			ok: true;
			previous: TimesheetSubmissionRecord;
			submission: TimesheetSubmissionRecord;
	  }
	| {
			ok: false;
			reason: 'not_found' | 'slip_mismatch' | 'not_payrolled';
	  };

/**
 * Withdraw a Payroll Slip's consumption of a Timesheet version (#497).
 *
 * Reopen deletes the month's Payroll Slips. `employee_timesheet_submissions.
 * payroll_slip_id` is `ON DELETE RESTRICT`, so the linked version must return
 * to `submitted` with no slip on the caller's connection first. The transition
 * is idempotent for an already-withdrawn row and refuses another slip's link.
 *
 * Payroll must call this inside the reopen transaction and audit the
 * transition there; with no `db` it opens its own transaction, which is only
 * safe when nothing else is in flight.
 */
export async function unpayrollForSlip(input: {
	submissionId: number;
	payrollSlipId: number;
	db?: PoolConnection;
}): Promise<UnpayrollForSlipResult> {
	if (
		!Number.isSafeInteger(input.submissionId) ||
		input.submissionId <= 0 ||
		!Number.isSafeInteger(input.payrollSlipId) ||
		input.payrollSlipId <= 0
	) {
		return { ok: false, reason: 'not_found' };
	}
	const transition = async (
		db: PoolConnection
	): Promise<UnpayrollForSlipResult> => {
		const ddb = drizzle({ client: db });
		const rows = await ddb
			.select()
			.from(employeeTimesheetSubmissions)
			.where(eq(employeeTimesheetSubmissions.id, input.submissionId))
			.limit(1)
			.for('update');
		const row = rows[0];
		if (!row) return { ok: false, reason: 'not_found' };
		const existing = mapTimesheetSubmissionRow({
			id: row.id,
			employee_id: row.employeeId,
			month: row.month,
			version: row.version,
			status: row.status,
			payable_hours: row.payableHours,
			evidence: row.evidence,
			submitted_by: row.submittedBy,
			submitted_at: row.submittedAt,
			payroll_slip_id: row.payrollSlipId,
			payrolled_at: row.payrolledAt,
		});
		if (!existing) return { ok: false, reason: 'not_found' };
		if (row.status === 'superseded') {
			return { ok: false, reason: 'not_payrolled' };
		}
		if (
			row.payrollSlipId !== null &&
			Number(row.payrollSlipId) !== input.payrollSlipId
		) {
			return { ok: false, reason: 'slip_mismatch' };
		}
		if (row.status === 'submitted' && row.payrollSlipId === null) {
			return { ok: true, previous: existing, submission: existing };
		}
		await ddb
			.update(employeeTimesheetSubmissions)
			.set({
				status: 'submitted',
				payrollSlipId: null,
				payrolledAt: null,
			})
			.where(eq(employeeTimesheetSubmissions.id, input.submissionId));
		return {
			ok: true,
			previous: existing,
			submission: {
				...existing,
				status: 'submitted',
				payroll_slip_id: null,
				payrolled_at: null,
			},
		};
	};
	return input.db ? transition(input.db) : withTransaction(transition);
}
