/**
 * Disposable Project-wise Manhours fixtures (#534, #535).
 *
 * One seed prepares the financial-year matrix a journey reads: an ordinary
 * viewer with `reports:read`, one Employee worker, one External Team Member
 * worker, and three Projects in the current year. Two Work Periods on the
 * same Project and month carry exactly 6.25 Employee hours plus 2.25 External
 * Team Member hours, so the contributor detail in #536 can reconcile that
 * cell to 8.50. A third Employee Work Period in the previous month keeps the
 * monthly and annual totals distinct. Zero-hour Projects stay available to
 * the filter and toggle.
 *
 * A second, earlier year seeds many non-zero Projects plus zero-hour and
 * soft-deleted ones. It is the reusable busy matrix for scrolling (#535) and
 * print pagination (#538), so a journey never has to inflate the year whose
 * exact totals it asserts.
 *
 * The denied journey uses `seedProjectManhoursDeniedFixture`: it creates only
 * the unauthorized identity, because report data is database-wide and a
 * concurrently running full seed would leak into another test's totals.
 *
 * Hours are authored here from the seed specification, never read back from
 * the report under test. The canonical `work_periods` rows are written with
 * the same derived `work_period_entries` projection the application rebuilds,
 * so a reader sees one consistent state either way. Cleanup removes every
 * owned row, then the identities; a failed seed removes itself before
 * rethrowing.
 */
import { randomUUID } from 'node:crypto';
import type {
	Connection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise';
import {
	istDate,
	parseIstLocal,
	workPeriodDailyEntries,
} from '@/lib/work-periods';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';
import { createJourneyUser, type JourneyUser } from './journey-user.ts';

/** Financial-year month labels, April first. */
const MONTH_NAMES = [
	'Apr',
	'May',
	'Jun',
	'Jul',
	'Aug',
	'Sep',
	'Oct',
	'Nov',
	'Dec',
	'Jan',
	'Feb',
	'Mar',
] as const;

/** Authored seed hours. 6.25 + 2.25 is the reusable #536 cell. */
const SEED_HOURS = {
	employeeApril: 1.25,
	employeeMay: 6.25,
	externalMay: 2.25,
} as const;

/** Enough non-zero Projects to overflow the matrix in both directions. */
export const SCROLL_PROJECT_COUNT = 40;

/** Long-named busy Projects: search this term for a multi-page print. */
export const LONG_NAME_TERM = 'Offshore';
const LONG_NAME_COUNT = 32;

export interface ProjectManhoursLogin {
	userId: number;
	username: string;
	/** Ephemeral per-run password. Never log or persist it. */
	password: string;
}

export interface ProjectManhoursWorker {
	kind: 'employee' | 'external';
	userId: number;
	employeeId: number | null;
	name: string;
	/** Hours this worker contributed to the reusable cell. */
	hours: number;
}

export interface ProjectManhoursProject {
	id: number;
	name: string;
	number: string;
	client: string;
	status: string;
	/** Twelve monthly hours, April first. */
	hours: readonly number[];
	total: number;
}

export interface ProjectManhoursCell {
	project: ProjectManhoursProject;
	monthIndex: number;
	monthLabel: string;
	/** Unrounded cell sum: 6.25 + 2.25. */
	hours: number;
	/** Two-decimal display: '8.50'. */
	display: string;
	contributors: readonly ProjectManhoursWorker[];
}

export interface ProjectManhoursScroll {
	/** Financial year start year of the busy matrix. */
	year: number;
	months: readonly string[];
	/** Non-zero Projects, each with one authored month value. */
	projects: readonly ProjectManhoursProject[];
	/** Zero-hour Projects of both statuses, revealed by the toggle. */
	zeroProjects: readonly ProjectManhoursProject[];
	/** Soft-deleted Project no view or API payload may include. */
	deletedProject: ProjectManhoursProject;
}

export interface ProjectManhoursFixture {
	namespace: string;
	/** Financial year start year: 2026 means April 2026 to March 2027. */
	year: number;
	months: readonly string[];
	login: ProjectManhoursLogin;
	projects: {
		worked: ProjectManhoursProject;
		zeroActive: ProjectManhoursProject;
		zeroCompleted: ProjectManhoursProject;
	};
	/** Reusable Employee 6.25 + External 2.25 = 8.50 cell for #536. */
	cell: ProjectManhoursCell;
	/** Busy earlier year for scrolling and print, reusable by #538. */
	scroll: ProjectManhoursScroll;
	dispose(): Promise<void>;
}

export interface ProjectManhoursDeniedFixture {
	namespace: string;
	login: ProjectManhoursLogin;
	dispose(): Promise<void>;
}

export interface ProjectManhoursSeedOptions {
	/** Financial year start year. Defaults to the current IST financial year. */
	year?: number;
}

/** The financial year that contains `now`, identified by its April year. */
export function currentFinancialYear(now = Date.now()): number {
	const today = istDate(now);
	const year = Number(today.slice(0, 4));
	const month = Number(today.slice(5, 7));
	return month >= 4 ? year : year - 1;
}

/** The twelve 'Apr 2026' … 'Mar 2027' labels for one financial year. */
export function financialYearMonths(year: number): string[] {
	return MONTH_NAMES.map(
		(name, index) => `${name} ${index <= 8 ? year : year + 1}`
	);
}

/** Display one cell the report's two-decimal way, with no app code. */
export function formatManhours(hours: number): string {
	return hours.toFixed(2);
}

interface OwnedRows {
	userIds: number[];
	employeeIds: number[];
	projectIds: number[];
	assignmentIds: string[];
	vendorIds: number[];
	identities: JourneyUser[];
}

interface WorkPeriodSeedRow extends RowDataPacket {
	start_ms: number | string;
	end_ms: number | string;
	quantity: number | string;
	date_completed: string | Date;
	remarks: string | null;
}

interface AssignmentIdRow extends RowDataPacket {
	id: string;
}

/**
 * Seed the matrix viewer, the denied viewer, both worker kinds and the
 * Projects the journey reads. The returned expectation objects are the
 * independent source of truth for the spec.
 */
export async function seedProjectManhoursFixture(
	db: Connection,
	namespace: string,
	options: ProjectManhoursSeedOptions = {}
): Promise<ProjectManhoursFixture> {
	const year = options.year ?? currentFinancialYear();
	const months = financialYearMonths(year);
	const owned = emptyOwned();

	try {
		const viewer = await createJourneyUser(db, `${namespace}-pm-viewer`, [
			'reports:read',
		]);
		owned.identities.push(viewer);
		owned.userIds.push(viewer.userId);

		const employee = await seedEmployeeWorker(db, owned, namespace);
		const external = await seedExternalWorker(db, owned, namespace);

		const workedProject = await seedProjectRow(db, owned, {
			namespace,
			label: 'Worked',
			status: 'ONGOING',
			startYear: year,
		});
		const zeroActiveProject = await seedProjectRow(db, owned, {
			namespace,
			label: 'Zero Active',
			status: 'ONGOING',
			startYear: year,
		});
		const zeroCompletedProject = await seedProjectRow(db, owned, {
			namespace,
			label: 'Zero Completed',
			status: 'completed',
			startYear: year,
		});

		const employeeAssignment = await insertAssignment(db, owned, {
			projectId: workedProject.id,
			worker: employee,
			activityName: `${namespace} Employee activity`,
			startDate: monthDate(year, 0, 8),
		});
		const externalAssignment = await insertAssignment(db, owned, {
			projectId: workedProject.id,
			worker: external,
			activityName: `${namespace} External activity`,
			startDate: monthDate(year, 1, 18),
		});

		await insertWorkPeriod(db, {
			assignmentId: employeeAssignment,
			employeeId: employee.employeeId,
			externalUserId: null,
			date: monthDate(year, 0, 8),
			start: '09:00',
			end: '10:15',
			quantity: SEED_HOURS.employeeApril,
			remarks: `${namespace} Employee April Work Period`,
		});
		await insertWorkPeriod(db, {
			assignmentId: employeeAssignment,
			employeeId: employee.employeeId,
			externalUserId: null,
			date: monthDate(year, 1, 12),
			start: '09:00',
			end: '15:15',
			quantity: SEED_HOURS.employeeMay,
			remarks: `${namespace} Employee May Work Period`,
		});
		await insertWorkPeriod(db, {
			assignmentId: externalAssignment,
			employeeId: null,
			externalUserId: external.userId,
			date: monthDate(year, 1, 18),
			start: '10:00',
			end: '12:15',
			quantity: SEED_HOURS.externalMay,
			remarks: `${namespace} External May Work Period`,
		});
		await refreshProjection(db, employeeAssignment);
		await refreshProjection(db, externalAssignment);

		const workedHours = emptyHours();
		workedHours[0] = SEED_HOURS.employeeApril;
		workedHours[1] = SEED_HOURS.employeeMay + SEED_HOURS.externalMay;
		const worked: ProjectManhoursProject = {
			...workedProject,
			hours: workedHours,
			total:
				Math.round(workedHours.reduce((sum, value) => sum + value, 0) * 100) /
				100,
		};
		const zeroActive: ProjectManhoursProject = {
			...zeroActiveProject,
			hours: emptyHours(),
			total: 0,
		};
		const zeroCompleted: ProjectManhoursProject = {
			...zeroCompletedProject,
			hours: emptyHours(),
			total: 0,
		};
		const scroll = await seedScrollMatrix(db, owned, {
			namespace,
			year: year - 2,
			worker: employee,
		});

		let disposed = false;
		return {
			namespace,
			year,
			months,
			login: {
				userId: viewer.userId,
				username: viewer.username,
				password: viewer.password,
			},
			projects: { worked, zeroActive, zeroCompleted },
			scroll,
			cell: {
				project: worked,
				monthIndex: 1,
				monthLabel: months[1],
				hours: SEED_HOURS.employeeMay + SEED_HOURS.externalMay,
				display: formatManhours(
					SEED_HOURS.employeeMay + SEED_HOURS.externalMay
				),
				contributors: [
					{
						kind: 'employee',
						userId: employee.userId,
						employeeId: employee.employeeId,
						name: employee.name,
						hours: SEED_HOURS.employeeMay,
					},
					{
						kind: 'external',
						userId: external.userId,
						employeeId: null,
						name: external.name,
						hours: SEED_HOURS.externalMay,
					},
				],
			},
			async dispose(): Promise<void> {
				if (disposed) return;
				disposed = true;
				await cleanupOwned(db, owned);
			},
		};
	} catch (error) {
		await cleanupAfterFailedSeed(db, owned, error);
		throw error;
	}
}

/**
 * Only the unauthorized identity. Report data is database-wide, so a second
 * full seed running beside the matrix journey would change its totals.
 */
export async function seedProjectManhoursDeniedFixture(
	db: Connection,
	namespace: string
): Promise<ProjectManhoursDeniedFixture> {
	const owned = emptyOwned();
	try {
		const denied = await createJourneyUser(db, `${namespace}-pm-denied`, []);
		owned.identities.push(denied);
		owned.userIds.push(denied.userId);
		let disposed = false;
		return {
			namespace,
			login: {
				userId: denied.userId,
				username: denied.username,
				password: denied.password,
			},
			async dispose(): Promise<void> {
				if (disposed) return;
				disposed = true;
				await cleanupOwned(db, owned);
			},
		};
	} catch (error) {
		await cleanupAfterFailedSeed(db, owned, error);
		throw error;
	}
}

function emptyOwned(): OwnedRows {
	return {
		userIds: [],
		employeeIds: [],
		projectIds: [],
		assignmentIds: [],
		vendorIds: [],
		identities: [],
	};
}

function emptyHours(): number[] {
	return Array.from({ length: 12 }, () => 0);
}

/** The calendar date for one financial-year month index, April first. */
export function monthDate(
	year: number,
	monthIndex: number,
	day: number
): string {
	const calendarYear = monthIndex <= 8 ? year : year + 1;
	const calendarMonth = ((monthIndex + 3) % 12) + 1;
	return `${calendarYear}-${String(calendarMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Clock time `hours` after a same-day start, for an authored Work Period. */
function hoursAfter(start: string, hours: number): string {
	const [hour, minute] = start.split(':').map(Number);
	const minutes = hour * 60 + minute + Math.round(hours * 60);
	return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * The busy matrix: one authored month per non-zero Project, zero-hour
 * Projects of both statuses, and a soft-deleted Project. Its year is separate
 * from the exact base totals so a journey can scroll without changing them.
 */
async function seedScrollMatrix(
	db: Connection,
	owned: OwnedRows,
	input: { namespace: string; year: number; worker: ProjectManhoursWorker }
): Promise<ProjectManhoursScroll> {
	const months = financialYearMonths(input.year);
	const projects: ProjectManhoursProject[] = [];
	for (let index = 0; index < SCROLL_PROJECT_COUNT; index += 1) {
		const sequence = `Scroll ${String(index + 1).padStart(2, '0')}`;
		const label =
			index < LONG_NAME_COUNT
				? `${sequence} ${LONG_NAME_TERM} Process Platform Detailed Engineering and Structural Design Review`
				: sequence;
		const identity = await seedProjectRow(db, owned, {
			namespace: input.namespace,
			label,
			status: index % 3 === 0 ? 'completed' : 'ONGOING',
			startYear: input.year,
		});
		const monthIndex = 2 + (index % 10);
		const amount = Math.round((0.5 + index * 0.25) * 100) / 100;
		const assignment = await insertAssignment(db, owned, {
			projectId: identity.id,
			worker: input.worker,
			activityName: `${input.namespace} ${label} activity`,
			startDate: monthDate(input.year, monthIndex, 10),
		});
		await insertWorkPeriod(db, {
			assignmentId: assignment,
			employeeId: input.worker.employeeId,
			externalUserId: null,
			date: monthDate(input.year, monthIndex, 10),
			start: '09:00',
			end: hoursAfter('09:00', amount),
			quantity: amount,
			remarks: `${input.namespace} ${label} Work Period`,
		});
		await refreshProjection(db, assignment);
		const hours = emptyHours();
		hours[monthIndex] = amount;
		projects.push({ ...identity, hours, total: amount });
	}

	const zeroActive = await seedProjectRow(db, owned, {
		namespace: input.namespace,
		label: 'Scroll Zero Active',
		status: 'ONGOING',
		startYear: input.year,
	});
	const zeroCompleted = await seedProjectRow(db, owned, {
		namespace: input.namespace,
		label: 'Scroll Zero Completed',
		status: 'completed',
		startYear: input.year,
	});
	const deleted = await seedProjectRow(db, owned, {
		namespace: input.namespace,
		label: 'Scroll Deleted',
		status: 'ONGOING',
		startYear: input.year,
		deleted: true,
	});

	return {
		year: input.year,
		months,
		projects,
		zeroProjects: [zeroActive, zeroCompleted].map((project) => ({
			...project,
			hours: emptyHours(),
			total: 0,
		})),
		deletedProject: { ...deleted, hours: emptyHours(), total: 0 },
	};
}

async function seedEmployeeWorker(
	db: Connection,
	owned: OwnedRows,
	namespace: string
): Promise<ProjectManhoursWorker> {
	const identity = await createJourneyUser(db, `${namespace}-pm-employee`, []);
	owned.identities.push(identity);
	owned.userIds.push(identity.userId);

	const lastName = fitIdentifier(namespace, 50);
	const name = fitIdentifier(`${namespace} Employee Worker`, 100);
	const code = fitIdentifier(`E2E${namespace}EMP`, 20);
	const email = `${fitIdentifier(namespace, 80).toLowerCase()}-employee@e2e.invalid`;
	const [result] = await db.execute<ResultSetHeader>(
		`INSERT INTO employees (
        employee_id, first_name, last_name, email, department, position,
        designation, status, employee_type, isDelete
      ) VALUES (?, 'E2E', ?, ?, 'E2E', 'Engineer', 'Engineer', 'active',
                'Permanent', 0)`,
		[code, lastName, email]
	);
	const employeeId = Number(result.insertId);
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		throw new Error('[project-manhours] the Employee fixture was not inserted');
	}
	owned.employeeIds.push(employeeId);
	const [link] = await db.execute<ResultSetHeader>(
		`UPDATE users
        SET full_name = ?, employee_id = ?, department = 'E2E'
      WHERE id = ? AND isDelete = 0`,
		[name, employeeId, identity.userId]
	);
	if (Number(link.affectedRows) !== 1) {
		throw new Error(
			`[project-manhours] failed to link ${identity.username} to Employee ${employeeId}`
		);
	}
	return {
		kind: 'employee',
		userId: identity.userId,
		employeeId,
		name,
		hours: SEED_HOURS.employeeMay,
	};
}

async function seedExternalWorker(
	db: Connection,
	owned: OwnedRows,
	namespace: string
): Promise<ProjectManhoursWorker> {
	const vendorCode = fitIdentifier(`${namespace}-PMV`, 50);
	const vendorName = fitIdentifier(`${namespace} Manhours Vendor`, 255);
	const [vendorResult] = await db.execute<ResultSetHeader>(
		`INSERT INTO vendors (
        vendor_id, vendor_name, status, contact_person, email, isDelete
      ) VALUES (?, ?, 'Active', ?, ?, 0)`,
		[
			vendorCode,
			vendorName,
			fitIdentifier(`${namespace} Vendor Contact`, 100),
			`vendor-${fitIdentifier(namespace, 80).toLowerCase()}@e2e.invalid`,
		]
	);
	const vendorId = Number(vendorResult.insertId);
	if (!Number.isInteger(vendorId) || vendorId <= 0) {
		throw new Error('[project-manhours] the Vendor fixture was not inserted');
	}
	owned.vendorIds.push(vendorId);

	const identity = await createJourneyUser(db, `${namespace}-pm-external`, []);
	owned.identities.push(identity);
	owned.userIds.push(identity.userId);
	const name = fitIdentifier(`${namespace} External Worker`, 100);
	const [link] = await db.execute<ResultSetHeader>(
		`UPDATE users
        SET full_name = ?, account_type = 'vendor', vendor_id = ?,
            employee_id = NULL, department = 'Vendor'
      WHERE id = ? AND isDelete = 0`,
		[name, vendorId, identity.userId]
	);
	if (Number(link.affectedRows) !== 1) {
		throw new Error(
			`[project-manhours] failed to link ${identity.username} to Vendor ${vendorId}`
		);
	}
	return {
		kind: 'external',
		userId: identity.userId,
		employeeId: null,
		name,
		hours: SEED_HOURS.externalMay,
	};
}

async function seedProjectRow(
	db: Connection,
	owned: OwnedRows,
	input: {
		namespace: string;
		label: string;
		status: string;
		startYear: number;
		deleted?: boolean;
	}
): Promise<Omit<ProjectManhoursProject, 'hours' | 'total'>> {
	const name = fitIdentifier(`${input.namespace} ${input.label} Project`, 255);
	const code = fitIdentifier(`${input.namespace}-PM-${input.label}`, 100);
	const client = fitIdentifier(`${input.namespace} ${input.label} Client`, 255);
	const [result] = await db.execute<ResultSetHeader>(
		`INSERT INTO projects (
        project_title, name, client_name, project_code, status, type,
        start_date, project_team, isDelete
      ) VALUES (?, ?, ?, ?, ?, 'ONGOING', ?, '[]', ?)`,
		[
			name,
			name,
			client,
			code,
			input.status,
			`${input.startYear}-04-01`,
			input.deleted ? 1 : 0,
		]
	);
	const projectId = Number(result.insertId);
	if (!Number.isInteger(projectId) || projectId <= 0) {
		throw new Error('[project-manhours] the Project fixture was not inserted');
	}
	owned.projectIds.push(projectId);
	return {
		id: projectId,
		name,
		number: code,
		client,
		status: input.status,
	};
}

async function insertAssignment(
	db: Connection,
	owned: OwnedRows,
	input: {
		projectId: number;
		worker: ProjectManhoursWorker;
		activityName: string;
		startDate: string;
	}
): Promise<string> {
	const assignmentId = randomUUID();
	await db.execute(
		`INSERT INTO user_activity_assignments (
        id, user_id, employee_id, project_id, activity_id, activity_name,
        discipline_id, catalog_activity_id, catalog_sub_activity_id,
        sub_activity_name, discipline_name, assigned_by, status,
        estimated_hours, actual_hours, qty_assigned, qty_completed, start_date,
        daily_entries, description
      ) VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL,
                'E2E Project manhours', ?, 'In Progress', 10, 0, 10, 0, ?,
                NULL, ?)`,
		[
			assignmentId,
			input.worker.userId,
			input.worker.employeeId,
			input.projectId,
			fitIdentifier(input.activityName, 255),
			input.worker.userId,
			input.startDate,
			fitIdentifier(`Seeded Project manhours work for ${input.projectId}`, 255),
		]
	);
	owned.assignmentIds.push(assignmentId);
	return assignmentId;
}

async function insertWorkPeriod(
	db: Connection,
	input: {
		assignmentId: string;
		employeeId: number | null;
		externalUserId: number | null;
		date: string;
		start: string;
		end: string;
		quantity: number;
		remarks: string;
	}
): Promise<void> {
	const startMs = parseIstLocal(`${input.date}T${input.start}`);
	const endMs = parseIstLocal(`${input.date}T${input.end}`);
	if (startMs === null || endMs === null || endMs <= startMs) {
		throw new Error(
			`[project-manhours] invalid Work Period ${input.date} ${input.start}-${input.end}`
		);
	}
	await db.execute(
		`INSERT INTO work_periods (
        id, assignment_id, employee_id, external_user_id, start_ms, end_ms,
        date_completed, quantity, remarks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			randomUUID(),
			input.assignmentId,
			input.employeeId,
			input.externalUserId,
			startMs,
			endMs,
			input.date,
			input.quantity,
			input.remarks,
		]
	);
}

/**
 * Rebuild `work_period_entries` the way the application does: canonical Work
 * Periods split at IST midnights and are grouped by date. Legacy
 * `daily_entries` stays NULL for these assignments.
 */
async function refreshProjection(
	db: Connection,
	assignmentId: string
): Promise<void> {
	const [rows] = await db.execute<WorkPeriodSeedRow[]>(
		`SELECT start_ms, end_ms, quantity, date_completed, remarks
		   FROM work_periods
		  WHERE assignment_id = ?
		  ORDER BY start_ms ASC, id ASC`,
		[assignmentId]
	);
	const projection =
		rows.length === 0 ? null : JSON.stringify(projectedDays(rows));
	await db.execute(
		`UPDATE user_activity_assignments
		    SET work_period_entries = ? WHERE id = ?`,
		[projection, assignmentId]
	);
}

interface ProjectedDay {
	date: string;
	hours: number;
	qty_done: number;
	remarks: string;
}

function projectedDays(rows: readonly WorkPeriodSeedRow[]): ProjectedDay[] {
	const byDate = new Map<string, ProjectedDay>();
	for (const row of rows) {
		const entries = workPeriodDailyEntries({
			startMs: Number(row.start_ms),
			endMs: Number(row.end_ms),
			quantity: Number(row.quantity),
			dateCompleted:
				row.date_completed instanceof Date
					? row.date_completed.toISOString().slice(0, 10)
					: row.date_completed.slice(0, 10),
			remarks: row.remarks ?? '',
		});
		for (const entry of entries) {
			const current = byDate.get(entry.date) ?? {
				date: entry.date,
				hours: 0,
				qty_done: 0,
				remarks: '',
			};
			current.hours += entry.hours;
			current.qty_done += entry.qty_done;
			if (entry.remarks) {
				current.remarks = current.remarks
					? `${current.remarks}; ${entry.remarks}`
					: entry.remarks;
			}
			byDate.set(entry.date, current);
		}
	}
	return [...byDate.values()]
		.sort((left, right) => left.date.localeCompare(right.date))
		.map((entry) => ({
			...entry,
			hours: Math.round(entry.hours * 1_000_000) / 1_000_000,
			qty_done: Math.round(entry.qty_done * 100) / 100,
		}));
}

async function cleanupAfterFailedSeed(
	db: Connection,
	owned: OwnedRows,
	error: unknown
): Promise<void> {
	try {
		await cleanupOwned(db, owned);
	} catch (cleanupError) {
		const original = error instanceof Error ? error.message : String(error);
		const cleanup =
			cleanupError instanceof Error
				? cleanupError.message
				: String(cleanupError);
		throw new Error(
			`${original}; project-manhours fixture cleanup also failed: ${cleanup}`
		);
	}
}

async function cleanupOwned(db: Connection, owned: OwnedRows): Promise<void> {
	const assignmentIds = new Set(owned.assignmentIds);
	const clauses: string[] = [];
	const params: (number | string)[] = [];
	const addClause = (column: string, values: readonly (number | string)[]) => {
		if (values.length === 0) return;
		clauses.push(`${column} IN (${values.map(() => '?').join(', ')})`);
		params.push(...values);
	};
	addClause('project_id', owned.projectIds);
	addClause('user_id', owned.userIds);
	addClause('employee_id', owned.employeeIds);
	if (clauses.length > 0) {
		const [rows] = await db.execute<AssignmentIdRow[]>(
			`SELECT id FROM user_activity_assignments WHERE ${clauses.join(' OR ')}`,
			params
		);
		for (const row of rows) {
			if (row.id !== null && row.id !== undefined) {
				assignmentIds.add(String(row.id));
			}
		}
	}
	const allAssignments = [...assignmentIds];

	await deleteByValues(db, 'work_periods', 'assignment_id', allAssignments);
	await deleteByValues(db, 'work_periods', 'employee_id', owned.employeeIds);
	await deleteByValues(db, 'work_periods', 'external_user_id', owned.userIds);
	await deleteByValues(db, 'user_activity_assignments', 'id', allAssignments);
	await deleteByValues(
		db,
		'user_activity_assignments',
		'project_id',
		owned.projectIds
	);
	await deleteByValues(
		db,
		'user_activity_assignments',
		'user_id',
		owned.userIds
	);
	await deleteByValues(
		db,
		'user_activity_assignments',
		'employee_id',
		owned.employeeIds
	);
	await deleteByValues(db, 'projects', 'project_id', owned.projectIds);
	if (owned.userIds.length > 0) {
		const slots = owned.userIds.map(() => '?').join(', ');
		await db.execute(
			`UPDATE users SET employee_id = NULL, vendor_id = NULL
        WHERE id IN (${slots})`,
			owned.userIds
		);
	}
	await deleteByValues(db, 'vendors', 'id', owned.vendorIds);
	await deleteByValues(db, 'employees', 'id', owned.employeeIds);

	let firstDisposeError: unknown = null;
	for (const identity of owned.identities) {
		try {
			await identity.dispose();
		} catch (error) {
			firstDisposeError ??= error;
		}
	}
	if (firstDisposeError) throw firstDisposeError;
}

async function deleteByValues(
	db: Connection,
	table: string,
	column: string,
	values: readonly (string | number)[]
): Promise<void> {
	const unique = [...new Set(values)];
	if (unique.length === 0) return;
	const slots = unique.map(() => '?').join(', ');
	await db.execute(
		`DELETE FROM ${table} WHERE ${column} IN (${slots})`,
		unique
	);
}
