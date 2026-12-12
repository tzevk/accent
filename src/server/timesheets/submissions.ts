import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { withDb, withTransaction } from '@/utils/database';
import { lockWorkPeriodEmployee } from '@/server/work-periods/store';
import {
	evidenceRevision,
	hashEvidence,
	hoursFromEvidence,
	readTimesheetEvidence,
	recordedHours,
	timesheetEvidence,
	timesheetMonth,
} from './evidence';

// One stored submission table serves both calculators (combined #486+#501):
// the row id is the table's auto-increment integer, exposed as its decimal
// string; `month` is the first-day DATE the lifecycle store writes, so every
// read below converts the `YYYY-MM` business month to `${month}-01`.
const submissionSummary = z.object({
	id: z.string().regex(/^\d+$/),
	payable_hours: recordedHours,
	revision: evidenceRevision,
	submitted_at_ms: z.coerce.number().int().positive(),
});
const submissionRow = z.object({
	id: z.coerce.number().int().positive(),
	version: z.number().int().positive(),
	payable_hours: recordedHours,
	revision: evidenceRevision,
	submitted_at_ms: z.coerce.number().int().positive(),
	evidence: z.string(),
});

export type SubmittedTimesheet = z.infer<typeof submissionSummary>;
export type TimesheetSubmission =
	| { kind: 'submitted'; submission: SubmittedTimesheet }
	| { kind: 'missing' }
	| { kind: 'unavailable' };
export type TimesheetPreview =
	| { kind: 'ready'; payable_hours: string; revision: string }
	| { kind: 'unavailable' };
type TimesheetKey = { employeeId: number; month: string };

async function latestSubmission(db: PoolConnection, key: TimesheetKey) {
	const [rows] = await drizzle({ client: db }).execute(sql`
		SELECT id, version, payable_hours, submitted_at_ms, revision, evidence
		FROM employee_timesheet_submissions
		WHERE employee_id = ${key.employeeId} AND month = ${`${key.month}-01`}
		ORDER BY version DESC LIMIT 1
	`);
	const [row] = z.array(submissionRow).parse(rows);
	if (!row) return null;
	const evidence = timesheetEvidence.parse(JSON.parse(row.evidence));
	if (
		evidence.employee_id !== key.employeeId ||
		evidence.month !== key.month ||
		row.revision !== hashEvidence(row.evidence) ||
		row.payable_hours !== hoursFromEvidence(evidence)
	) {
		throw new Error('Invalid stored Timesheet evidence');
	}
	return {
		submission: submissionSummary.parse({
			id: String(row.id),
			payable_hours: row.payable_hours,
			revision: row.revision,
			submitted_at_ms: row.submitted_at_ms,
		}),
		version: row.version,
	};
}

/**
 * Reads the latest recorded input for payroll. This is the calculator seam:
 * an explicit submitted zero returns `submitted`, no row returns `missing`,
 * and a failed or unverifiable read returns `unavailable`. It never falls
 * back to live Logged Hours. The caller owns any supplied connection.
 */
export async function readSubmittedTimesheet(
	key: TimesheetKey,
	connection?: PoolConnection
): Promise<TimesheetSubmission> {
	try {
		timesheetMonth.parse(key.month);
		const result = connection
			? await latestSubmission(connection, key)
			: await withDb((db) => latestSubmission(db, key));
		return result
			? { kind: 'submitted', submission: result.submission }
			: { kind: 'missing' };
	} catch (error) {
		console.error('Submitted Timesheet read failed', key, error);
		return { kind: 'unavailable' };
	}
}

export async function previewTimesheet(
	key: TimesheetKey
): Promise<TimesheetPreview> {
	try {
		return await withDb(async (db) => {
			const { payable_hours, revision } = await readTimesheetEvidence(
				drizzle({ client: db }),
				key
			);
			return { kind: 'ready', payable_hours, revision };
		});
	} catch (error) {
		console.error('Timesheet preview read failed', key, error);
		return { kind: 'unavailable' };
	}
}

export async function submittedTimesheetMonths(
	employeeId?: number
): Promise<string[]> {
	try {
		return await withDb(async (db) => {
			const [rows] = await drizzle({ client: db }).execute(sql`
				SELECT DISTINCT month FROM employee_timesheet_submissions
				${employeeId === undefined ? sql`` : sql`WHERE employee_id = ${employeeId}`}
			`);
			const parsed = z.array(z.object({ month: z.unknown() })).parse(rows);
			return parsed.map(({ month }) => {
				const text =
					month instanceof Date
						? month.toISOString().slice(0, 7)
						: typeof month === 'string'
							? month.slice(0, 7)
							: '';
				return timesheetMonth.parse(text);
			});
		});
	} catch (error) {
		console.error(
			'Submitted Timesheet months read failed',
			{ employeeId },
			error
		);
		return [];
	}
}

type SubmitResult =
	| { kind: 'submitted'; submission: SubmittedTimesheet; created: boolean }
	| { kind: 'employee_not_linked' }
	| { kind: 'evidence_changed' };

export async function submitTimesheet(
	input: TimesheetKey & { actorId: number; revision: string }
): Promise<SubmitResult> {
	return withTransaction(
		async (connection): Promise<SubmitResult> => {
			const db = drizzle({ client: connection });
			if (!(await lockWorkPeriodEmployee(db, input.employeeId))) {
				return { kind: 'employee_not_linked' };
			}
			const [users] = await db.execute(sql`
			SELECT id FROM users
			WHERE id = ${input.actorId} AND employee_id = ${input.employeeId} AND isDelete = 0
			FOR UPDATE
		`);
			if (z.array(z.object({ id: z.number() })).parse(users).length === 0) {
				return { kind: 'employee_not_linked' };
			}

			// Work Period writes take the Employee lock above, but legacy Daily
			// Activity Entry edits lock only their assignment (and Project) row.
			// Locking this Employee's legacy assignments makes the evidence read
			// below a snapshot no concurrent legacy edit can slip past.
			await db.execute(sql`
			SELECT id FROM user_activity_assignments
			WHERE id IN (
				SELECT a.id FROM user_activity_assignments a
				LEFT JOIN users u ON u.id = a.user_id AND u.isDelete = 0
				WHERE a.status <> 'Cancelled' AND a.daily_entries IS NOT NULL
				  AND (a.employee_id = ${input.employeeId}
				       OR (a.employee_id IS NULL AND u.employee_id = ${input.employeeId}))
			)
			ORDER BY id
			FOR UPDATE
		`);

			const latest = await latestSubmission(connection, input);
			const current = await readTimesheetEvidence(db, input);
			if (input.revision !== current.revision)
				return { kind: 'evidence_changed' };
			if (latest?.submission.revision === current.revision) {
				return {
					kind: 'submitted',
					submission: latest.submission,
					created: false,
				};
			}

			const submittedAtMs = Date.now();
			const submittedAt = new Date(submittedAtMs)
				.toISOString()
				.slice(0, 19)
				.replace('T', ' ');
			// Only an unpayrolled current version is replaced. A payrolled
			// version is permanent payroll evidence even when a correction is
			// submitted later (the #486 lifecycle rule on this same table).
			await db.execute(sql`
			UPDATE employee_timesheet_submissions
			SET status = 'superseded'
			WHERE employee_id = ${input.employeeId} AND month = ${`${input.month}-01`}
			  AND status = 'submitted'
		`);
			// The locks above serialize all writes for this Employee and month.
			const insertResult: unknown = await db.execute(sql`
			INSERT INTO employee_timesheet_submissions
				(employee_id, month, version, status, payable_hours, revision, evidence, submitted_by, submitted_at, submitted_at_ms)
			VALUES (${input.employeeId}, ${`${input.month}-01`}, ${(latest?.version ?? 0) + 1},
			        'submitted', ${current.payable_hours}, ${current.revision}, ${current.payload}, ${input.actorId},
			        ${submittedAt}, ${submittedAtMs})
		`);
			const [inserted] = z
				.tuple([z.object({ insertId: z.number() }), z.unknown()])
				.parse(insertResult);
			const submission: SubmittedTimesheet = {
				id: String(inserted.insertId),
				payable_hours: current.payable_hours,
				revision: current.revision,
				submitted_at_ms: submittedAtMs,
			};
			return { kind: 'submitted', submission, created: true };
		},
		{ isolation: 'READ COMMITTED' }
	);
}
