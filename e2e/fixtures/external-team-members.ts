/**
 * Disposable External Team Member fixtures for the #528 browser journey and
 * MariaDB contention proof.
 *
 * A vendor-linked User Account is seeded as an active Vendor account with
 * `employee_id = NULL`. The browser fixture seeds one Project Lead, one
 * internal Employee team member, one External Team Member assignment and one
 * reporting user. The External Team Member is not on the Project Team until the
 * browser journey adds them, so the journey owns the membership mutation.
 *
 * The contention fixture seeds an eligible External Team Member already on two
 * Projects with one catalog Activity assignment on each Project, ready for
 * Work Period conflict and ownership tests. No browser login is required.
 *
 * Cleanup removes owned Work Periods, assignments, catalog rows, Projects,
 * Employees, the Vendor and the identities. It is safe to call twice.
 */
import { randomUUID } from 'node:crypto';
import type {
	Connection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';
import { createJourneyUser, type JourneyUser } from './journey-user.ts';

export interface ExternalTeamMemberLogin {
	userId: number;
	username: string;
	/** Ephemeral per-run password. Never log or persist outside the test. */
	password: string;
	name: string;
	email: string;
}

export interface ExternalTeamMemberVendor {
	id: number;
	code: string;
	name: string;
}

export interface ExternalTeamMemberProject {
	id: number;
	code: string;
	name: string;
	clientName: string;
}

export interface ExternalTeamMemberCatalog {
	discipline: { id: string; name: string };
	activity: { id: string; name: string };
	subActivity: { id: string; name: string };
}

export interface ExternalTeamMembersFixture {
	namespace: string;
	vendor: ExternalTeamMemberVendor;
	lead: ExternalTeamMemberLogin & { employeeId: number; employeeCode: string };
	external: ExternalTeamMemberLogin & {
		vendorId: number;
		vendorName: string;
	};
	internalEmployee: ExternalTeamMemberLogin & {
		employeeId: number;
		employeeCode: string;
	};
	reporter: ExternalTeamMemberLogin;
	project: ExternalTeamMemberProject;
	catalog: ExternalTeamMemberCatalog;
	assignmentId: string;
	/** Delete every owned row, then the identities. Safe to call twice. */
	dispose(): Promise<void>;
}

export interface ExternalWorkPeriodContentionProject {
	id: number;
	code: string;
	name: string;
}

export interface ExternalWorkPeriodContentionActivity {
	/** Catalog Activity id; the legacy self Work Period payload expects it on `id`. */
	id: string;
	name: string;
	activityId: string;
	activityName: string;
	assignmentId: string;
	project: ExternalWorkPeriodContentionProject;
}

export interface ExternalWorkPeriodContentionFixture {
	namespace: string;
	login: ExternalTeamMemberLogin;
	external: {
		userId: number;
		username: string;
		name: string;
		email: string;
	};
	vendor: ExternalTeamMemberVendor;
	internalEmployee: { id: number; code: string; name: string; email: string };
	discipline: { id: string; name: string };
	primary: ExternalWorkPeriodContentionActivity;
	secondary: ExternalWorkPeriodContentionActivity;
	/** Delete every owned row, then the identities. Safe to call twice. */
	dispose(): Promise<void>;
}

export interface PersistedExternalTeamMemberAccount {
	userId: number;
	fullName: string;
	email: string;
	employeeId: number | null;
	vendorId: number | null;
	vendorName: string | null;
	accountType: string | null;
	isActive: number | null;
	status: string | null;
}

export interface PersistedExternalWorkPeriod {
	id: string;
	assignmentId: string;
	employeeId: number | null;
	externalUserId: number | null;
	startMs: number;
	endMs: number;
	quantity: number;
	dateCompleted: string;
	remarks: string;
}

export interface PersistedExternalAssignment {
	id: string;
	userId: number;
	employeeId: number | null;
	projectId: number;
	activityId: string | null;
	activityName: string;
	catalogActivityId: string | null;
	catalogSubActivityId: string | null;
	disciplineName: string | null;
	subActivityName: string | null;
	dailyEntries: { date: string; hours: number }[];
	totalHours: number;
}

export interface PersistedExternalTeamMemberState {
	account: PersistedExternalTeamMemberAccount | null;
	projectTeam: Record<string, unknown>[];
	assignmentCount: number;
	assignment: PersistedExternalAssignment | null;
	workPeriods: PersistedExternalWorkPeriod[];
}

interface OwnedRows {
	userIds: number[];
	employeeIds: number[];
	projectIds: number[];
	assignmentIds: string[];
	disciplineIds: string[];
	activityIds: string[];
	subActivityIds: string[];
	vendorIds: number[];
	identities: JourneyUser[];
}

function emptyOwned(): OwnedRows {
	return {
		userIds: [],
		employeeIds: [],
		projectIds: [],
		assignmentIds: [],
		disciplineIds: [],
		activityIds: [],
		subActivityIds: [],
		vendorIds: [],
		identities: [],
	};
}

function identityEmail(namespace: string): string {
	return `${fitIdentifier(namespace.trim(), 80).toLowerCase()}@e2e.invalid`;
}

function personName(label: string, namespace: string): string {
	return fitIdentifier(`${label} ${namespace}`, 100);
}

interface SeededEmployeeIdentity {
	login: ExternalTeamMemberLogin;
	employee: {
		id: number;
		code: string;
		name: string;
		email: string;
		firstName: string;
		lastName: string;
	};
	firstName: string;
	lastName: string;
	email: string;
}

async function insertEmployeeRow(
	db: Connection,
	owned: OwnedRows,
	input: {
		namespace: string;
		displayLabel: string;
	}
): Promise<{
	id: number;
	code: string;
	name: string;
	email: string;
	firstName: string;
	lastName: string;
}> {
	const lastName = fitIdentifier(input.namespace, 50);
	const name = `${input.displayLabel} ${lastName}`;
	const code = fitIdentifier(`E2E${input.namespace}${input.displayLabel}`, 20);
	const email = identityEmail(input.namespace);
	const [result] = await db.execute<ResultSetHeader>(
		`INSERT INTO employees (
        employee_id, first_name, last_name, email, department, position,
        designation, status, employee_type, isDelete
      ) VALUES (?, ?, ?, ?, 'E2E', 'Engineer', 'Engineer', 'active',
                'Permanent', 0)`,
		[code, input.displayLabel, lastName, email]
	);
	const employeeId = Number(result.insertId);
	if (!Number.isInteger(employeeId) || employeeId <= 0) {
		throw new Error(
			'[external-team-members] employee fixture was not inserted'
		);
	}
	owned.employeeIds.push(employeeId);
	return {
		id: employeeId,
		code,
		name,
		email,
		firstName: input.displayLabel,
		lastName,
	};
}

async function seedEmployeeLogin(
	db: Connection,
	owned: OwnedRows,
	namespace: string,
	permissions: readonly string[],
	label: string
): Promise<SeededEmployeeIdentity> {
	const identity = await createJourneyUser(db, namespace, permissions);
	owned.identities.push(identity);
	owned.userIds.push(identity.userId);

	const employee = await insertEmployeeRow(db, owned, {
		namespace,
		displayLabel: label,
	});
	const email = identityEmail(namespace);
	const [result] = await db.execute<ResultSetHeader>(
		`UPDATE users
        SET full_name = ?, employee_id = ?, department = 'E2E'
      WHERE id = ? AND isDelete = 0`,
		[employee.name, employee.id, identity.userId]
	);
	if (Number(result.affectedRows) !== 1) {
		throw new Error(
			`[external-team-members] failed to link ${identity.username} to Employee ${employee.id}`
		);
	}
	return {
		login: {
			userId: identity.userId,
			username: identity.username,
			password: identity.password,
			name: employee.name,
			email,
		},
		employee,
		firstName: employee.firstName,
		lastName: employee.lastName,
		email,
	};
}

async function seedPlainLogin(
	db: Connection,
	owned: OwnedRows,
	namespace: string,
	permissions: readonly string[],
	label: string
): Promise<ExternalTeamMemberLogin> {
	const identity = await createJourneyUser(db, namespace, permissions);
	owned.identities.push(identity);
	owned.userIds.push(identity.userId);
	const name = personName(label, namespace);
	const email = identityEmail(namespace);
	await db.execute(
		`UPDATE users SET full_name = ? WHERE id = ? AND isDelete = 0`,
		[name, identity.userId]
	);
	return {
		userId: identity.userId,
		username: identity.username,
		password: identity.password,
		name,
		email,
	};
}

async function seedVendor(
	db: Connection,
	owned: OwnedRows,
	namespace: string
): Promise<ExternalTeamMemberVendor> {
	const code = fitIdentifier(`${namespace}-V`, 50);
	const name = fitIdentifier(`${namespace} Vendor`, 255);
	const [result] = await db.execute<ResultSetHeader>(
		`INSERT INTO vendors (
        vendor_id, vendor_name, status, contact_person, email, isDelete
      ) VALUES (?, ?, 'Active', ?, ?, 0)`,
		[
			code,
			name,
			personName('Vendor Contact', namespace),
			`vendor-${identityEmail(namespace)}`,
		]
	);
	const vendorId = Number(result.insertId);
	if (!Number.isInteger(vendorId) || vendorId <= 0) {
		throw new Error('[external-team-members] vendor fixture was not inserted');
	}
	owned.vendorIds.push(vendorId);
	return { id: vendorId, code, name };
}

async function seedExternalLogin(
	db: Connection,
	owned: OwnedRows,
	namespace: string,
	vendor: ExternalTeamMemberVendor
): Promise<ExternalTeamMemberLogin & { vendorId: number; vendorName: string }> {
	const identity = await createJourneyUser(db, namespace, []);
	owned.identities.push(identity);
	owned.userIds.push(identity.userId);
	const name = personName('Worker', namespace);
	const email = identityEmail(namespace);
	const [result] = await db.execute<ResultSetHeader>(
		`UPDATE users
        SET full_name = ?, account_type = 'vendor', vendor_id = ?,
            employee_id = NULL, department = 'Vendor'
      WHERE id = ? AND isDelete = 0`,
		[name, vendor.id, identity.userId]
	);
	if (Number(result.affectedRows) !== 1) {
		throw new Error(
			`[external-team-members] failed to link ${identity.username} to Vendor ${vendor.id}`
		);
	}
	return {
		userId: identity.userId,
		username: identity.username,
		password: identity.password,
		name,
		email,
		vendorId: vendor.id,
		vendorName: vendor.name,
	};
}

async function insertProject(
	db: Connection,
	owned: OwnedRows,
	input: {
		namespace: string;
		label: string;
		team: readonly Record<string, unknown>[];
	}
): Promise<ExternalTeamMemberProject> {
	const code = fitIdentifier(`${input.namespace}-${input.label}`, 100);
	const name = fitIdentifier(`${input.namespace} ${input.label} Project`, 255);
	const clientName = fitIdentifier(`${input.namespace} Client`, 255);
	const [result] = await db.execute<ResultSetHeader>(
		`INSERT INTO projects (
        project_title, name, client_name, project_code, status, type,
        start_date, project_team, isDelete
      ) VALUES (?, ?, ?, ?, 'ONGOING', 'ONGOING', '2024-01-01', ?, 0)`,
		[name, name, clientName, code, JSON.stringify(input.team)]
	);
	const projectId = Number(result.insertId);
	if (!Number.isInteger(projectId) || projectId <= 0) {
		throw new Error('[external-team-members] project fixture was not inserted');
	}
	owned.projectIds.push(projectId);
	return { id: projectId, code, name, clientName };
}

async function insertCatalog(
	db: Connection,
	owned: OwnedRows,
	namespace: string,
	options: { withSubActivity: boolean }
): Promise<{
	discipline: { id: string; name: string };
	activity: { id: string; name: string };
	subActivity: { id: string; name: string } | null;
}> {
	const disciplineId = randomUUID();
	const disciplineName = fitIdentifier(`${namespace} Discipline`, 100);
	await db.execute(
		`INSERT INTO functions_master (id, function_name, status, description)
     VALUES (?, ?, 'active', 'Owned external team member e2e discipline')`,
		[disciplineId, disciplineName]
	);
	owned.disciplineIds.push(disciplineId);

	const activityId = randomUUID();
	const activityName = fitIdentifier(`${namespace} Activity`, 255);
	await db.execute(
		`INSERT INTO activities_master (
        id, function_id, activity_name, default_manhours
      ) VALUES (?, ?, ?, 0)`,
		[activityId, disciplineId, activityName]
	);
	owned.activityIds.push(activityId);

	let subActivity: { id: string; name: string } | null = null;
	if (options.withSubActivity) {
		const subActivityId = randomUUID();
		const subActivityName = fitIdentifier(`${namespace} Sub Activity`, 255);
		await db.execute(
			`INSERT INTO sub_activities (
          id, activity_id, name, default_manhours
        ) VALUES (?, ?, ?, 0)`,
			[subActivityId, activityId, subActivityName]
		);
		owned.subActivityIds.push(subActivityId);
		subActivity = { id: subActivityId, name: subActivityName };
	}

	return {
		discipline: { id: disciplineId, name: disciplineName },
		activity: { id: activityId, name: activityName },
		subActivity,
	};
}

async function insertExternalAssignment(
	db: Connection,
	owned: OwnedRows,
	input: {
		externalUserId: number;
		assignedBy: number;
		projectId: number;
		disciplineId: string;
		disciplineName: string;
		activityId: string;
		activityName: string;
		subActivityName: string | null;
		description: string;
	}
): Promise<string> {
	const assignmentId = randomUUID();
	// Pre-patch assignment shape (#528): the Activity Master id sits in
	// activity_id and the catalog columns are NULL. Self-service logging must
	// reuse this row and backfill its catalog identity without a data rewrite.
	await db.execute(
		`INSERT INTO user_activity_assignments (
        id, user_id, employee_id, project_id, activity_id, activity_name,
        discipline_id, catalog_activity_id, catalog_sub_activity_id,
        sub_activity_name, discipline_name, assigned_by, status,
        estimated_hours, actual_hours, qty_assigned, qty_completed,
        default_manhours, daily_entries, description
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'In Progress',
                10, 0, 1, 0, 0, NULL, ?)`,
		[
			assignmentId,
			input.externalUserId,
			input.projectId,
			input.activityId,
			input.activityName,
			input.disciplineId,
			input.subActivityName,
			input.disciplineName,
			input.assignedBy,
			input.description,
		]
	);
	owned.assignmentIds.push(assignmentId);
	return assignmentId;
}

function externalTeamRecord(input: {
	external: ExternalTeamMemberLogin & { vendorId: number; vendorName: string };
}): Record<string, unknown> {
	return {
		id: input.external.userId,
		user_id: input.external.userId,
		member_kind: 'external',
		account_type: 'vendor',
		employee_id: null,
		employee_pk: null,
		employee_code: null,
		vendor_id: input.external.vendorId,
		vendor_name: input.external.vendorName,
		name: input.external.name,
		email: input.external.email,
		department: 'Vendor',
		position: '',
		role: 'Team Member',
	};
}

function internalTeamRecord(input: {
	userId: number;
	employeeId: number;
	employeeCode: string;
	name: string;
	email: string;
	position?: string;
	role: string;
}): Record<string, unknown> {
	return {
		id: input.userId,
		user_id: input.userId,
		member_kind: 'employee',
		account_type: 'employee',
		employee_id: input.employeeId,
		employee_pk: input.employeeId,
		employee_code: input.employeeCode,
		vendor_id: null,
		vendor_name: null,
		name: input.name,
		email: input.email,
		department: 'E2E',
		position: input.position ?? 'Engineer',
		role: input.role,
	};
}

export async function seedExternalTeamMembersFixture(
	db: Connection,
	namespace: string
): Promise<ExternalTeamMembersFixture> {
	const fixtureNamespace = namespace.trim();
	if (!fixtureNamespace) {
		throw new Error('[external-team-members] namespace must not be empty.');
	}
	const owned = emptyOwned();
	try {
		const vendor = await seedVendor(db, owned, fixtureNamespace);
		const leadIdentity = await seedEmployeeLogin(
			db,
			owned,
			`${fixtureNamespace}-lead`,
			[],
			'Lead'
		);
		const externalIdentity = await seedExternalLogin(
			db,
			owned,
			`${fixtureNamespace}-external`,
			vendor
		);
		const internalIdentity = await seedEmployeeLogin(
			db,
			owned,
			`${fixtureNamespace}-internal`,
			[],
			'Internal'
		);
		const reporter = await seedPlainLogin(
			db,
			owned,
			`${fixtureNamespace}-reporter`,
			['reports:read'],
			'Reporter'
		);
		const project = await insertProject(db, owned, {
			namespace: fixtureNamespace,
			label: 'Team',
			team: [
				internalTeamRecord({
					userId: leadIdentity.login.userId,
					employeeId: leadIdentity.employee.id,
					employeeCode: leadIdentity.employee.code,
					name: leadIdentity.login.name,
					email: leadIdentity.login.email,
					role: 'Project Lead',
				}),
				internalTeamRecord({
					userId: internalIdentity.login.userId,
					employeeId: internalIdentity.employee.id,
					employeeCode: internalIdentity.employee.code,
					name: internalIdentity.login.name,
					email: internalIdentity.login.email,
					role: 'Team Member',
				}),
			],
		});
		const catalog = await insertCatalog(db, owned, fixtureNamespace, {
			withSubActivity: true,
		});
		if (catalog.subActivity === null) {
			throw new Error(
				'[external-team-members] seeded activity is missing its Sub Activity'
			);
		}
		const assignmentId = await insertExternalAssignment(db, owned, {
			externalUserId: externalIdentity.userId,
			assignedBy: leadIdentity.login.userId,
			projectId: project.id,
			disciplineId: catalog.discipline.id,
			disciplineName: catalog.discipline.name,
			activityId: catalog.activity.id,
			activityName: catalog.activity.name,
			subActivityName: catalog.subActivity.name,
			description: `Seeded external assignment for ${project.code}`,
		});

		let disposed = false;
		return {
			namespace: fixtureNamespace,
			vendor,
			lead: {
				...leadIdentity.login,
				employeeId: leadIdentity.employee.id,
				employeeCode: leadIdentity.employee.code,
			},
			external: externalIdentity,
			internalEmployee: {
				...internalIdentity.login,
				employeeId: internalIdentity.employee.id,
				employeeCode: internalIdentity.employee.code,
			},
			reporter,
			project,
			catalog: {
				discipline: catalog.discipline,
				activity: catalog.activity,
				subActivity: catalog.subActivity,
			},
			assignmentId,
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

export async function seedExternalWorkPeriodContentionFixture(
	db: Connection,
	namespace: string
): Promise<ExternalWorkPeriodContentionFixture> {
	const fixtureNamespace = namespace.trim();
	if (!fixtureNamespace) {
		throw new Error('[external-team-members] namespace must not be empty.');
	}
	const owned = emptyOwned();
	try {
		const vendor = await seedVendor(db, owned, fixtureNamespace);
		const externalIdentity = await seedExternalLogin(
			db,
			owned,
			`${fixtureNamespace}-contention-external`,
			vendor
		);
		const internalEmployee = await insertEmployeeRow(db, owned, {
			namespace: `${fixtureNamespace}-contention`,
			displayLabel: 'Internal',
		});
		const team = [externalTeamRecord({ external: externalIdentity })];
		const primaryProject = await insertProject(db, owned, {
			namespace: fixtureNamespace,
			label: 'Contention Primary',
			team,
		});
		const secondaryProject = await insertProject(db, owned, {
			namespace: fixtureNamespace,
			label: 'Contention Secondary',
			team,
		});
		const catalog = await insertCatalog(db, owned, fixtureNamespace, {
			withSubActivity: false,
		});
		if (catalog.subActivity !== null) {
			throw new Error(
				'[external-team-members] contention catalog must not have a Sub Activity'
			);
		}
		const primaryAssignmentId = await insertExternalAssignment(db, owned, {
			externalUserId: externalIdentity.userId,
			assignedBy: externalIdentity.userId,
			projectId: primaryProject.id,
			disciplineId: catalog.discipline.id,
			disciplineName: catalog.discipline.name,
			activityId: catalog.activity.id,
			activityName: catalog.activity.name,
			subActivityName: null,
			description: `Seeded external assignment for ${primaryProject.code}`,
		});
		const secondaryAssignmentId = await insertExternalAssignment(db, owned, {
			externalUserId: externalIdentity.userId,
			assignedBy: externalIdentity.userId,
			projectId: secondaryProject.id,
			disciplineId: catalog.discipline.id,
			disciplineName: catalog.discipline.name,
			activityId: catalog.activity.id,
			activityName: catalog.activity.name,
			subActivityName: null,
			description: `Seeded external assignment for ${secondaryProject.code}`,
		});

		const projectSummary = (
			project: ExternalTeamMemberProject
		): ExternalWorkPeriodContentionProject => ({
			id: project.id,
			code: project.code,
			name: project.name,
		});
		const activity = (
			project: ExternalTeamMemberProject,
			assignmentId: string
		): ExternalWorkPeriodContentionActivity => ({
			id: catalog.activity.id,
			name: catalog.activity.name,
			activityId: catalog.activity.id,
			activityName: catalog.activity.name,
			assignmentId,
			project: projectSummary(project),
		});

		let disposed = false;
		return {
			namespace: fixtureNamespace,
			login: {
				userId: externalIdentity.userId,
				username: externalIdentity.username,
				password: externalIdentity.password,
				name: externalIdentity.name,
				email: externalIdentity.email,
			},
			external: {
				userId: externalIdentity.userId,
				username: externalIdentity.username,
				name: externalIdentity.name,
				email: externalIdentity.email,
			},
			vendor,
			internalEmployee: {
				id: internalEmployee.id,
				code: internalEmployee.code,
				name: internalEmployee.name,
				email: internalEmployee.email,
			},
			discipline: catalog.discipline,
			primary: activity(primaryProject, primaryAssignmentId),
			secondary: activity(secondaryProject, secondaryAssignmentId),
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

interface ProjectTeamRow extends RowDataPacket {
	project_team: unknown;
}

function parseTeam(value: unknown): Record<string, unknown>[] {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter(
		(record): record is Record<string, unknown> =>
			Boolean(record) && typeof record === 'object' && !Array.isArray(record)
	);
}

export async function readExternalTeamMembership(
	db: Connection,
	projectId: number
): Promise<Record<string, unknown>[]> {
	const [rows] = await db.execute<ProjectTeamRow[]>(
		`SELECT project_team FROM projects WHERE project_id = ? LIMIT 1`,
		[projectId]
	);
	return parseTeam(rows[0]?.project_team);
}

interface WorkPeriodRow extends RowDataPacket {
	id: string;
	assignment_id: string;
	employee_id: number | string | null;
	external_user_id: number | string | null;
	start_ms: number | string;
	end_ms: number | string;
	quantity: number | string;
	date_completed: string | Date;
	remarks: string | null;
}

export async function readExternalWorkPeriods(
	db: Connection,
	input: { externalUserId: number; assignmentId?: string }
): Promise<PersistedExternalWorkPeriod[]> {
	const params: (number | string)[] = [input.externalUserId];
	let assignmentClause = '';
	if (input.assignmentId !== undefined) {
		assignmentClause = ' AND assignment_id = ?';
		params.push(input.assignmentId);
	}
	const [rows] = await db.execute<WorkPeriodRow[]>(
		`SELECT id, assignment_id, employee_id, external_user_id, start_ms,
		        end_ms, quantity, date_completed, remarks
		   FROM work_periods
		  WHERE external_user_id = ?${assignmentClause}
		  ORDER BY start_ms, id`,
		params
	);
	return rows.map((row) => ({
		id: String(row.id),
		assignmentId: String(row.assignment_id),
		employeeId: nullableNumber(row.employee_id),
		externalUserId: nullableNumber(row.external_user_id),
		startMs: Number(row.start_ms),
		endMs: Number(row.end_ms),
		quantity: Number(row.quantity),
		dateCompleted: dateOnly(row.date_completed),
		remarks:
			row.remarks === null || row.remarks === undefined
				? ''
				: String(row.remarks),
	}));
}

interface AccountRow extends RowDataPacket {
	id: number | string;
	full_name: string | null;
	email: string | null;
	employee_id: number | string | null;
	vendor_id: number | string | null;
	vendor_name: string | null;
	account_type: string | null;
	is_active: number | string | null;
	status: string | null;
}

interface AssignmentRow extends RowDataPacket {
	id: string;
	user_id: number | string;
	employee_id: number | string | null;
	project_id: number | string;
	activity_id: string | null;
	activity_name: string;
	catalog_activity_id: string | null;
	catalog_sub_activity_id: string | null;
	discipline_name: string | null;
	sub_activity_name: string | null;
	daily_entries: unknown;
}

interface AssignmentCountRow extends RowDataPacket {
	total: number | string;
}

/**
 * Independent committed-state readback for one External Team Member: the
 * linked vendor account, the stored Project team list, the seeded assignment
 * projection and the canonical Work Period rows. No expected value is derived
 * from the app's responses.
 */
export async function readExternalTeamMemberState(
	db: Connection,
	input: { userId: number; projectId: number; assignmentId: string }
): Promise<PersistedExternalTeamMemberState> {
	const [accountRows] = await db.execute<AccountRow[]>(
		`SELECT u.id, u.full_name, u.email, u.employee_id, u.vendor_id,
		        v.vendor_name, u.account_type, u.is_active, u.status
		   FROM users u
		   LEFT JOIN vendors v ON v.id = u.vendor_id AND v.isDelete = 0
		  WHERE u.id = ? AND u.isDelete = 0
		  LIMIT 1`,
		[input.userId]
	);
	const accountRow = accountRows[0];
	const [assignmentRows] = await db.execute<AssignmentRow[]>(
		`SELECT v.id, v.user_id, v.employee_id, v.project_id, v.activity_id,
		        v.activity_name, uaa.catalog_activity_id,
		        uaa.catalog_sub_activity_id, v.discipline_name,
		        v.sub_activity_name, v.daily_entries
		   FROM logged_activity_assignments v
		   JOIN user_activity_assignments uaa ON uaa.id = v.id
		  WHERE v.id = ? AND v.user_id = ? AND v.project_id = ?
		  LIMIT 1`,
		[input.assignmentId, input.userId, input.projectId]
	);
	const assignmentRow = assignmentRows[0];
	const [assignmentCountRows] = await db.execute<AssignmentCountRow[]>(
		`SELECT COUNT(*) AS total
		   FROM user_activity_assignments
		  WHERE user_id = ? AND project_id = ?`,
		[input.userId, input.projectId]
	);
	const assignmentCount = Number(assignmentCountRows[0]?.total ?? 0);
	const projectTeam = await readExternalTeamMembership(db, input.projectId);
	const workPeriods = await readExternalWorkPeriods(db, {
		externalUserId: input.userId,
		assignmentId: input.assignmentId,
	});
	const dailyEntries = assignmentRow
		? normalizeDailyEntries(assignmentRow.daily_entries)
		: [];

	return {
		account: accountRow
			? {
					userId: Number(accountRow.id),
					fullName: accountRow.full_name ?? '',
					email: accountRow.email ?? '',
					employeeId: nullableNumber(accountRow.employee_id),
					vendorId: nullableNumber(accountRow.vendor_id),
					vendorName: accountRow.vendor_name ?? null,
					accountType: accountRow.account_type ?? null,
					isActive: nullableNumber(accountRow.is_active),
					status: accountRow.status ?? null,
				}
			: null,
		projectTeam,
		assignmentCount,
		assignment: assignmentRow
			? {
					id: String(assignmentRow.id),
					userId: Number(assignmentRow.user_id),
					employeeId: nullableNumber(assignmentRow.employee_id),
					projectId: Number(assignmentRow.project_id),
					activityId: assignmentRow.activity_id ?? null,
					activityName: String(assignmentRow.activity_name ?? ''),
					catalogActivityId: assignmentRow.catalog_activity_id ?? null,
					catalogSubActivityId: assignmentRow.catalog_sub_activity_id ?? null,
					disciplineName: assignmentRow.discipline_name ?? null,
					subActivityName: assignmentRow.sub_activity_name ?? null,
					dailyEntries,
					totalHours:
						Math.round(
							dailyEntries.reduce((sum, entry) => sum + entry.hours, 0) * 100
						) / 100,
				}
			: null,
		workPeriods,
	};
}

function normalizeDailyEntries(
	value: unknown
): { date: string; hours: number }[] {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(parsed)) return [];
	const entries: { date: string; hours: number }[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		if (typeof record.date !== 'string') continue;
		const hours = Number(record.hours);
		if (!record.date || !Number.isFinite(hours) || hours <= 0) continue;
		entries.push({ date: record.date.slice(0, 10), hours });
	}
	return entries;
}

function nullableNumber(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function dateOnly(value: string | Date): string {
	return value instanceof Date
		? value.toISOString().slice(0, 10)
		: value.slice(0, 10);
}

/* ── cleanup ───────────────────────────────────────────────────────── */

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
			`${original}; external-team-members fixture cleanup also failed: ${cleanup}`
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
		const [rows] = await db.execute<RowDataPacket[]>(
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
	await deleteByValues(
		db,
		'deleted_project_activity_entries',
		'assignment_id',
		allAssignments
	);
	await deleteByValues(
		db,
		'deleted_project_activity_entries',
		'employee_id',
		owned.employeeIds
	);
	await deleteByValues(
		db,
		'deleted_project_activity_entries',
		'user_id',
		owned.userIds
	);
	await deleteByValues(
		db,
		'activity_updates',
		'activity_assignment_id',
		allAssignments
	);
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
	await deleteByValues(db, 'sub_activities', 'id', owned.subActivityIds);
	await deleteByValues(db, 'sub_activities', 'activity_id', owned.activityIds);
	await deleteByValues(db, 'activities_master', 'id', owned.activityIds);
	await deleteByValues(db, 'functions_master', 'id', owned.disciplineIds);

	if (owned.userIds.length > 0) {
		const slots = owned.userIds.map(() => '?').join(', ');
		await db.execute(
			`UPDATE users SET employee_id = NULL, vendor_id = NULL
        WHERE id IN (${slots})`,
			owned.userIds
		);
	}
	await deleteByValues(db, 'vendors', 'id', owned.vendorIds);
	await deleteByValues(
		db,
		'employee_attendance',
		'employee_id',
		owned.employeeIds
	);
	await deleteByValues(
		db,
		'employee_attendance_summary',
		'employee_id',
		owned.employeeIds
	);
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
