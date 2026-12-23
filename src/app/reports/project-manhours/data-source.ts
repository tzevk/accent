/**
 * Server projection for the Project-wise Manhours report.
 *
 * Hours come from the same two recorded sources as My Project Activities:
 * canonical Work Periods and historical duration-only Daily Activity Entries
 * (ADR-0038). The merged `logged_activity_assignments` projection is never
 * read, and neither are assignment `actual_hours`, estimates or attendance, so
 * a stale projection cannot hide or double-count recorded time.
 *
 * Worker identity follows `@/lib/logged-hours-source` (ADR-0042). It is
 * exported with the records so the contributor breakdown can group the same
 * data by the same identity instead of resolving people a second way.
 *
 * Identity joins deliberately do not filter `isDelete` or current team
 * membership: a retired account or a former member still owns the recorded
 * hours. Only Projects are filtered to non-deleted rows, because the report is
 * scoped to Projects.
 *
 * Reads go through Drizzle on the shared mysql2 connection (`withDb`). Work
 * Periods are bounded to the selected financial year by interval overlap in
 * SQL, so one report never loads the whole history; the value parsers below
 * still own the exact IST split and never round.
 */

import {
	and,
	asc,
	eq,
	gt,
	isNotNull,
	lt,
	notInArray,
	sql,
	type SQL,
} from 'drizzle-orm';
import {
	bigint,
	int,
	longtext,
	mysqlTable,
	tinyint,
	varchar,
} from 'drizzle-orm/mysql-core';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withDb } from '@/utils/database';
import { parseDailyEntries } from '@/lib/logged-hours';
import {
	resolveLoggedHoursAttribution,
	type AssignmentResolutionRow,
} from '@/lib/logged-hours-source';
import { parseIstLocal, workPeriodDailyEntries } from '@/lib/work-periods';
import {
	EARLIEST_FINANCIAL_YEAR,
	FINANCIAL_YEAR_MONTHS,
	currentYear,
	monthsForYear,
	type ProjectRow,
	type Report,
} from './model';

// mysql2 returns rows as objects keyed by column name. We model the unvalidated
// raw shape and read fields through narrow accessors so we never reach for `any`.
type DbRow = Record<string, unknown>;

function text(row: DbRow, key: string, fallback = ''): string {
	const value = row[key];
	if (value == null) return fallback;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value);
	}
	return fallback;
}

// ─── Query projection mappings ───────────────────────────────────────
//
// These are Drizzle mappings for the columns this report reads, not a full
// description of the database. Every column below exists with exactly this
// name and type; nothing is invented, and a column is added only when a query
// below selects or constrains it.

const projects = mysqlTable('projects', {
	projectId: int('project_id').primaryKey(),
	projectTitle: varchar('project_title', { length: 255 }),
	name: varchar('name', { length: 255 }),
	/** The Project number shown beside the name. */
	projectCode: varchar('project_code', { length: 100 }),
	clientName: varchar('client_name', { length: 255 }),
	isDelete: tinyint('isDelete'),
});

const workPeriods = mysqlTable('work_periods', {
	id: varchar('id', { length: 36 }).primaryKey(),
	assignmentId: varchar('assignment_id', { length: 36 }).notNull(),
	/** Employee worker id (`employees.id`), or null for an External. */
	employeeId: int('employee_id'),
	/** External Team Member User Account id, or null for an Employee. */
	externalUserId: int('external_user_id'),
	startMs: bigint('start_ms', { mode: 'number' }).notNull(),
	endMs: bigint('end_ms', { mode: 'number' }).notNull(),
});

const assignments = mysqlTable('user_activity_assignments', {
	id: varchar('id', { length: 36 }).primaryKey(),
	userId: int('user_id').notNull(),
	employeeId: int('employee_id'),
	projectId: int('project_id'),
	dailyEntries: longtext('daily_entries'),
});

const employees = mysqlTable('employees', {
	id: int('id').primaryKey(),
	firstName: varchar('first_name', { length: 50 }).notNull(),
	lastName: varchar('last_name', { length: 50 }).notNull(),
});

const users = mysqlTable('users', {
	id: int('id').primaryKey(),
	username: varchar('username', { length: 50 }).notNull(),
	email: varchar('email', { length: 100 }),
	fullName: varchar('full_name', { length: 100 }),
	employeeId: int('employee_id'),
	vendorId: int('vendor_id'),
});

type DrizzleDb = MySql2Database<Record<string, never>>;

function toDrizzle(connection: unknown): DrizzleDb {
	return drizzle({ client: connection as unknown as PoolConnection });
}

/** A Project counts as live unless it is explicitly marked deleted. */
const projectIsLive = sql`COALESCE(${projects.isDelete}, 0) = 0`;

const projectName =
	sql<string>`COALESCE(NULLIF(${projects.projectTitle}, ''), NULLIF(${projects.name}, ''), CONCAT('Project #', ${projects.projectId}))`.as(
		'project_name'
	);

const workerEmployeeName = sql<
	string | null
>`CONCAT_WS(' ', ${employees.firstName}, ${employees.lastName})`.as(
	'worker_employee_name'
);

/**
 * IST midnight boundaries of one financial year: 1 April inclusive to the
 * next 1 April exclusive.
 */
function financialYearBounds(year: number): {
	startMs: number;
	endMs: number;
} {
	const startMs = parseIstLocal(`${year}-04-01T00:00`);
	const endMs = parseIstLocal(`${year + 1}-04-01T00:00`);
	if (startMs === null || endMs === null) {
		throw new RangeError(`Invalid financial year: ${year}`);
	}
	return { startMs, endMs };
}

/**
 * Coarse SQL prefilter for legacy Daily Activity Entries in one financial
 * year.
 *
 * `daily_entries` is opaque JSON owned by `parseDailyEntries`, so this only
 * narrows rows: it keeps any payload whose text mentions either calendar year
 * of the April–March window. It can over-include (a remark mentioning the
 * year, or January–March of the starting year), but it cannot drop an entry
 * the parser would count, because a counted date always starts with its
 * four-digit year. The parser still decides the exact month.
 */
function legacyEntriesCouldOverlapYear(year: number): SQL {
	const payload = assignments.dailyEntries;
	return sql`(${payload} LIKE ${`%${year}-%`} OR ${payload} LIKE ${`%${year + 1}-%`})`;
}

/**
 * Read the financial year from a query value. Absent means the current year in
 * IST; a value must be a four-digit year from 2000 through that current year.
 */
export function parseFinancialYear(
	value: string | null,
	latest: number = currentYear()
): number | null {
	if (value === null) return latest;
	if (!/^\d{4}$/.test(value)) return null;
	const year = Number(value);
	if (year < EARLIEST_FINANCIAL_YEAR || year > latest) return null;
	return year;
}

/** Zero-based April–March month index for an IST date in `year`, or null. */
export function financialMonthIndex(date: string, year: number): number | null {
	const match = /^(\d{4})-(\d{2})-\d{2}/.exec(date);
	if (!match) return null;
	const dateYear = Number(match[1]);
	const month = Number(match[2]);
	if (month < 1 || month > 12) return null;
	const startYear = month >= 4 ? dateYear : dateYear - 1;
	if (startYear !== year) return null;
	return month >= 4 ? month - 4 : month + 8;
}

export type ManhoursWorkerKind = 'employee' | 'external' | 'unattributed';

/**
 * One person in a breakdown. Names may repeat; `kind` and `id` are the
 * identity, so two people called "Asha" stay distinct.
 */
export interface ManhoursWorker {
	kind: ManhoursWorkerKind;
	/** Employee id, External Team Member User Account id, or 0. */
	id: number;
	name: string;
}

/** Attribution fields plus the display names selected with them. */
export type ManhoursWorkerRow = AssignmentResolutionRow & {
	worker_employee_name?: unknown;
	worker_user_name?: unknown;
	worker_username?: unknown;
	worker_email?: unknown;
};

/**
 * The worker for one assignment, Work Period or legacy entry. Reuses the one
 * Logged Hours attribution rule; this function only adds a display name.
 */
export function resolveManhoursWorker(row: ManhoursWorkerRow): ManhoursWorker {
	const source = row as unknown as DbRow;
	const attribution = resolveLoggedHoursAttribution(row);
	const employeeName = text(source, 'worker_employee_name');
	const userName =
		text(source, 'worker_user_name') ||
		text(source, 'worker_username') ||
		text(source, 'worker_email');

	if (attribution.kind === 'employee') {
		return {
			kind: 'employee',
			id: attribution.employeeId,
			name: employeeName || userName || `Employee #${attribution.employeeId}`,
		};
	}
	if (attribution.kind === 'external') {
		return {
			kind: 'external',
			id: attribution.userId,
			name: userName || `User #${attribution.userId}`,
		};
	}
	return { kind: 'unattributed', id: 0, name: 'Unattributed' };
}

/** One recorded slice of Project effort attributed to one worker. */
export interface ManhoursRecord {
	projectId: number;
	/** IST calendar day, `YYYY-MM-DD`. */
	date: string;
	/** Uncapped elapsed hours, unrounded. */
	hours: number;
	worker: ManhoursWorker;
}

/**
 * Every recorded hour of Project effort with its worker: canonical Work
 * Periods split at IST midnights, plus historical Daily Activity Entries on
 * their recorded dates. No current team membership is required.
 *
 * With `year`, both reads are prefiltered in SQL to that financial year; the
 * returned slices are still exactly what the parsers produce, so a caller may
 * see an edge slice just outside the year from a Work Period that straddles
 * its boundary.
 */
async function readManhoursRecords(
	db: DrizzleDb,
	year?: number
): Promise<ManhoursRecord[]> {
	const records: ManhoursRecord[] = [];
	const bounds = year === undefined ? null : financialYearBounds(year);
	const legacyYear =
		year === undefined ? undefined : legacyEntriesCouldOverlapYear(year);

	const periodRows = await db
		.select({
			employee_id: workPeriods.employeeId,
			external_user_id: workPeriods.externalUserId,
			start_ms: workPeriods.startMs,
			end_ms: workPeriods.endMs,
			project_id: assignments.projectId,
			worker_employee_name: workerEmployeeName,
			worker_user_name: users.fullName,
			worker_username: users.username,
			worker_email: users.email,
		})
		.from(workPeriods)
		.innerJoin(assignments, eq(assignments.id, workPeriods.assignmentId))
		.innerJoin(
			projects,
			and(eq(projects.projectId, assignments.projectId), projectIsLive)
		)
		.leftJoin(employees, eq(employees.id, workPeriods.employeeId))
		.leftJoin(users, eq(users.id, workPeriods.externalUserId))
		.where(
			bounds === null
				? undefined
				: and(
						gt(workPeriods.endMs, bounds.startMs),
						lt(workPeriods.startMs, bounds.endMs)
					)
		)
		.orderBy(asc(workPeriods.startMs), asc(workPeriods.id));

	for (const row of periodRows) {
		const projectId = row.project_id ?? 0;
		if (projectId <= 0) continue;
		const worker = resolveManhoursWorker({
			employee_id: row.employee_id,
			external_user_id: row.external_user_id,
			worker_employee_name: row.worker_employee_name,
			worker_user_name: row.worker_user_name,
			worker_username: row.worker_username,
			worker_email: row.worker_email,
		});
		const slices = workPeriodDailyEntries({
			startMs: row.start_ms,
			endMs: row.end_ms,
		});
		for (const slice of slices) {
			if (slice.hours <= 0) continue;
			records.push({
				projectId,
				date: slice.date,
				hours: slice.hours,
				worker,
			});
		}
	}

	const legacyRows = await db
		.select({
			project_id: assignments.projectId,
			user_id: assignments.userId,
			employee_id: assignments.employeeId,
			daily_entries: assignments.dailyEntries,
			user_employee_id: users.employeeId,
			user_vendor_id: users.vendorId,
			worker_employee_name: workerEmployeeName,
			worker_user_name: users.fullName,
			worker_username: users.username,
			worker_email: users.email,
		})
		.from(assignments)
		.innerJoin(
			projects,
			and(eq(projects.projectId, assignments.projectId), projectIsLive)
		)
		.leftJoin(users, eq(users.id, assignments.userId))
		.leftJoin(
			employees,
			sql`${employees.id} = COALESCE(NULLIF(${assignments.employeeId}, 0), NULLIF(${users.employeeId}, 0))`
		)
		.where(
			and(
				isNotNull(assignments.projectId),
				isNotNull(assignments.dailyEntries),
				notInArray(assignments.dailyEntries, ['', '[]', 'null']),
				legacyYear
			)
		)
		.orderBy(asc(assignments.id));

	for (const row of legacyRows) {
		const projectId = row.project_id ?? 0;
		if (projectId <= 0) continue;
		const worker = resolveManhoursWorker({
			employee_id: row.employee_id,
			user_employee_id: row.user_employee_id,
			user_id: row.user_id,
			user_vendor_id: row.user_vendor_id,
			worker_employee_name: row.worker_employee_name,
			worker_user_name: row.worker_user_name,
			worker_username: row.worker_username,
			worker_email: row.worker_email,
		});
		for (const entry of parseDailyEntries(row.daily_entries)) {
			records.push({
				projectId,
				date: entry.date,
				hours: entry.hours,
				worker,
			});
		}
	}

	return records;
}

/**
 * Every recorded hour of Project effort with its worker, optionally bounded
 * to one financial year.
 */
export async function fetchManhoursRecords(
	year?: number
): Promise<ManhoursRecord[]> {
	return withDb(async (connection) =>
		readManhoursRecords(toDrizzle(connection), year)
	);
}

/**
 * One row per non-deleted Project, including zero-hour and completed Projects,
 * with twelve unrounded month values and an unrounded annual total.
 */
async function readProjects(db: DrizzleDb): Promise<Map<number, ProjectRow>> {
	const rows = await db
		.select({
			project_id: projects.projectId,
			project_name: projectName,
			project_code: sql<string>`COALESCE(${projects.projectCode}, '')`.as(
				'project_code'
			),
			client_name: sql<string>`COALESCE(${projects.clientName}, '')`.as(
				'client_name'
			),
		})
		.from(projects)
		.where(projectIsLive)
		.orderBy(sql`project_name ASC`, asc(projects.projectId));

	const projectsById = new Map<number, ProjectRow>();
	for (const row of rows) {
		const id = row.project_id;
		if (id <= 0 || projectsById.has(id)) continue;
		projectsById.set(id, {
			id,
			name: row.project_name || `Project #${id}`,
			number: row.project_code,
			client: row.client_name,
			hours: new Array(FINANCIAL_YEAR_MONTHS).fill(0) as number[],
			total: 0,
		});
	}
	return projectsById;
}

/** The April–March Logged Hours matrix for one financial year. */
export async function fetchProjectManhoursReport(
	year: number
): Promise<Report> {
	return withDb(async (connection) => {
		const db = toDrizzle(connection);
		const projectsById = await readProjects(db);
		const records = await readManhoursRecords(db, year);

		for (const record of records) {
			const row = projectsById.get(record.projectId);
			if (!row) continue;
			const index = financialMonthIndex(record.date, year);
			if (index === null) continue;
			row.hours[index] += record.hours;
		}

		const rows = [...projectsById.values()];
		for (const row of rows) {
			row.total = row.hours.reduce((sum, hours) => sum + hours, 0);
		}
		return { year, months: monthsForYear(year), rows };
	});
}
