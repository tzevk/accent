/**
 * Project Lead review persistence (#499).
 *
 * Reviews are append-only versions keyed by Project + Employee + IST month.
 * A correction or a withdrawal inserts the next version; the highest version
 * is current and the prior states stay in the table. Reads join the reviewer
 * and Project identity for display, but never read pay, Pay Basis, or Payroll
 * Slip data.
 *
 * The caller route owns Project Lead authorization. These functions do not
 * accept an actor from the request body.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withDb, withTransaction } from '@/utils/database';
import { sumLoggedHoursForMonth } from '@/lib/logged-hours';
import {
	mapProjectWorkReviewRow,
	nextProjectWorkReviewVersion,
	normalizeProjectWorkReviewMonth,
	normalizeProjectWorkReviewNote,
	normalizeReviewEmployeeId,
	type ProjectWorkReviewProblem,
	type ProjectWorkReviewSummary,
} from '@/lib/project-work-reviews';
import { projectWorkReviews } from './db-schema';

type Db = PoolConnection;
type Row = Record<string, unknown>;

export interface ProjectWorkReviewRosterRow {
	employee_id: number;
	employee_code: string;
	name: string;
	/** Uncapped recorded hours for the month, shown for context only. */
	hours: number;
	review: ProjectWorkReviewSummary | null;
}

export interface RecordProjectWorkReviewInput {
	projectId: number;
	employeeId: number;
	userId: number;
	month: string;
	action: 'review' | 'withdraw';
	note?: string | null;
	now?: Date;
}

export type RecordProjectWorkReviewResult =
	| { ok: true; review: ProjectWorkReviewSummary }
	| {
			ok: false;
			problem: ProjectWorkReviewProblem;
			detail: string;
	  };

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

function databaseDateTime(date: Date): string {
	return date.toISOString().slice(0, 19).replace('T', ' ');
}

const REVIEW_SUMMARY_SELECT = sql`
	SELECT pwr.id, pwr.project_id, pwr.employee_id, pwr.month, pwr.version,
	       pwr.status, pwr.note, pwr.reviewed_by, pwr.reviewed_at,
	       u.full_name AS reviewed_by_name,
	       p.project_code,
	       COALESCE(NULLIF(p.project_title, ''), NULLIF(p.name, '')) AS project_name
	FROM project_work_reviews pwr
	LEFT JOIN users u ON u.id = pwr.reviewed_by
	LEFT JOIN projects p ON p.project_id = pwr.project_id
`;

/**
 * The highest-version row per key wins. A caller reading across Projects keys
 * by Project; a Project roster keys by Employee, because all its rows share
 * the one Project.
 */
function latestBy(
	rows: Row[],
	keyOf: (review: ProjectWorkReviewSummary) => number
): Map<number, ProjectWorkReviewSummary> {
	const latest = new Map<number, ProjectWorkReviewSummary>();
	for (const row of rows) {
		const review = mapProjectWorkReviewRow(row);
		if (!review) continue;
		const key = keyOf(review);
		if (latest.has(key)) continue;
		latest.set(key, review);
	}
	return latest;
}

/**
 * The current review per Project for one Employee and month, for the admin
 * Timesheet report. Read-only: a missing row means the Project was not
 * reviewed. Callers must treat a failed read as unavailable, not as reviewed.
 */
export async function readEmployeeProjectWorkReviews(
	employeeId: number,
	month: string
): Promise<ProjectWorkReviewSummary[]> {
	const normalized = normalizeProjectWorkReviewMonth(month);
	if (!normalized || !Number.isSafeInteger(employeeId) || employeeId <= 0) {
		return [];
	}
	return withDb(async (db) => {
		const ddb = drizzle({ client: db });
		const result = await ddb.execute(sql`
			${REVIEW_SUMMARY_SELECT}
			WHERE pwr.employee_id = ${employeeId}
			  AND pwr.month = ${`${normalized}-01`}
			ORDER BY pwr.project_id, pwr.version DESC
		`);
		return [
			...latestBy(rowsOf(result), (review) => review.project_id).values(),
		];
	});
}

/**
 * The Project Lead's review surface: every Employee with recorded work on this
 * Project in the month, with the current review beside the recorded hours.
 * Only effective Daily Entries count; attendance hours never appear here.
 */
export async function readProjectWorkReviewRoster(
	db: Db,
	projectId: number,
	month: string
): Promise<ProjectWorkReviewRosterRow[]> {
	const normalized = normalizeProjectWorkReviewMonth(month);
	if (!normalized || !Number.isSafeInteger(projectId) || projectId <= 0) {
		return [];
	}
	const ddb = drizzle({ client: db });
	// One pooled mysql2 connection serves these reads in order; do not issue
	// two statements concurrently on it.
	const assignmentResult = await ddb.execute(sql`
		SELECT uaa.id AS assignment_id, uaa.daily_entries,
		       COALESCE(uaa.employee_id, u.employee_id) AS employee_id,
		       e.employee_id AS employee_code,
		       CONCAT_WS(' ', NULLIF(e.first_name, ''), NULLIF(e.last_name, '')) AS name
		FROM logged_activity_assignments uaa
		LEFT JOIN users u ON u.id = uaa.user_id
		JOIN employees e ON e.id = COALESCE(uaa.employee_id, u.employee_id)
		WHERE uaa.project_id = ${projectId}
		  AND uaa.status <> 'Cancelled'
		  AND e.isDelete = 0
		ORDER BY name, uaa.id
	`);
	const reviewResult = await ddb.execute(sql`
		${REVIEW_SUMMARY_SELECT}
		WHERE pwr.project_id = ${projectId}
		  AND pwr.month = ${`${normalized}-01`}
		ORDER BY pwr.employee_id, pwr.version DESC
	`);

	const employees = new Map<
		number,
		{
			employee_id: number;
			employee_code: string;
			name: string;
			payloads: unknown[];
		}
	>();
	for (const row of rowsOf(assignmentResult)) {
		const employeeId = Number(row.employee_id);
		if (!Number.isSafeInteger(employeeId) || employeeId <= 0) continue;
		const existing = employees.get(employeeId);
		if (existing) {
			existing.payloads.push(row.daily_entries);
			continue;
		}
		employees.set(employeeId, {
			employee_id: employeeId,
			employee_code:
				typeof row.employee_code === 'string' ? row.employee_code : '',
			name: typeof row.name === 'string' ? row.name.trim() : '',
			payloads: [row.daily_entries],
		});
	}

	const reviewByEmployee = latestBy(
		rowsOf(reviewResult),
		(review) => review.employee_id
	);
	return [...employees.values()]
		.map((employee) => ({
			employee_id: employee.employee_id,
			employee_code: employee.employee_code,
			name: employee.name || `Employee ${employee.employee_id}`,
			hours: sumLoggedHoursForMonth(employee.payloads, normalized),
			review: reviewByEmployee.get(employee.employee_id) ?? null,
		}))
		.filter(
			(employee) =>
				employee.hours > 0 || reviewByEmployee.has(employee.employee_id)
		)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Record the next review version.
 *
 * A withdrawal is allowed only while the current state is `reviewed`, so a
 * repeated withdrawal cannot erase the fact that a review existed. A second
 * `review` is a correction: it stores a new version and keeps the prior note
 * and time. The Project row lock serializes version assignment per Project.
 */
export async function recordProjectWorkReview(
	input: RecordProjectWorkReviewInput
): Promise<RecordProjectWorkReviewResult> {
	const month = normalizeProjectWorkReviewMonth(input.month);
	const employeeId = normalizeReviewEmployeeId(input.employeeId);
	if (!month) {
		return {
			ok: false,
			problem: 'month_invalid',
			detail: 'Month must be a real calendar month in YYYY-MM form.',
		};
	}
	if (!employeeId) {
		return {
			ok: false,
			problem: 'employee_invalid',
			detail: 'A valid Employee is required.',
		};
	}
	if (!Number.isSafeInteger(input.projectId) || input.projectId <= 0) {
		return {
			ok: false,
			problem: 'project_invalid',
			detail: 'A valid Project is required.',
		};
	}
	const noteResult = normalizeProjectWorkReviewNote(input.note);
	if (!noteResult.ok) return noteResult;
	const now = input.now ?? new Date();
	const reviewedAt = databaseDateTime(now);

	return withTransaction(async (db) => {
		const ddb = drizzle({ client: db });
		const locked = await ddb.execute(sql`
			SELECT project_id FROM projects
			WHERE project_id = ${input.projectId} AND isDelete = 0
			FOR UPDATE
		`);
		if (rowsOf(locked).length === 0) {
			return {
				ok: false,
				problem: 'project_not_found',
				detail: 'The Project no longer exists.',
			} as const;
		}

		const latestRows = await ddb
			.select({
				version: projectWorkReviews.version,
				status: projectWorkReviews.status,
			})
			.from(projectWorkReviews)
			.where(
				and(
					eq(projectWorkReviews.projectId, input.projectId),
					eq(projectWorkReviews.employeeId, employeeId),
					eq(projectWorkReviews.month, `${month}-01`)
				)
			)
			.orderBy(desc(projectWorkReviews.version))
			.limit(1);
		const latest = latestRows[0];
		if (input.action === 'withdraw' && latest?.status !== 'reviewed') {
			return {
				ok: false,
				problem: 'review_not_found',
				detail: 'There is no current review to withdraw.',
			} as const;
		}

		const version = nextProjectWorkReviewVersion(latest?.version ?? null);
		await ddb.insert(projectWorkReviews).values({
			projectId: input.projectId,
			employeeId,
			month: `${month}-01`,
			version,
			status: input.action === 'withdraw' ? 'withdrawn' : 'reviewed',
			note: noteResult.note,
			reviewedBy: input.userId,
			reviewedAt,
		});

		const result = await ddb.execute(sql`
			${REVIEW_SUMMARY_SELECT}
			WHERE pwr.project_id = ${input.projectId}
			  AND pwr.employee_id = ${employeeId}
			  AND pwr.month = ${`${month}-01`}
			  AND pwr.version = ${version}
			LIMIT 1
		`);
		const review = mapProjectWorkReviewRow(rowsOf(result)[0] ?? {});
		if (!review)
			throw new Error('Recorded Project work review could not be read back.');
		return { ok: true, review } as const;
	});
}
