import {
	listCurrentProjectIds,
	listManagerAssignments,
	parseWorkPeriodInput,
	createWorkPeriod,
	updateWorkPeriodCommand,
	deleteWorkPeriodCommand,
	deleteLegacyDailyEntry,
	updateLegacyDailyEntry,
	resolveWorkPeriodWorker,
	WorkPeriodCommandError,
	type WorkPeriodWorker,
} from '@/server/work-periods/commands';
import {
	createManagerWorkPeriodSchema,
	createSelfWorkPeriodSchema,
	deleteWorkPeriodSchema,
	legacyUpdateWorkPeriodSchema,
	parseWorkPeriodSchema,
	updateWorkPeriodSchema,
	workPeriodCreateScopeSchema,
	workPeriodHistoryQuerySchema,
	workPeriodJsonObjectSchema,
	workPeriodMutationScopeSchema,
	workPeriodQuerySchema,
} from '@/server/work-periods/validation';
import {
	formatIstLocal,
	istDate,
	parseIstLocal,
	shiftIstDate,
	weekStartFor,
	workPeriodWeekSeconds,
} from '@/lib/work-periods';
import { readDashboardHistory } from '@/server/work-periods/history';
import {
	readWorkPeriods,
	type WorkPeriodListingRecord,
} from '@/server/work-periods/store';
import {
	loadLeadPolicy,
	PROJECT_ACCESS_DENIED,
	requireProjectAccess,
} from '@/lib/project-rights';
import { getCurrentUser } from '@/utils/api-permissions';
import { dbConnect } from '@/utils/database';
import { isUserInProjectTeam } from '@/utils/project-access';
import { drizzle } from 'drizzle-orm/mysql2';

type JsonBody = Record<string, unknown>;

type ResolvedWorker = WorkPeriodWorker;

const DAY_MS = 24 * 60 * 60 * 1000;

const EMPLOYEE_LINK_MESSAGE =
	'Your User Account is not linked to an active Employee. Contact an administrator.';
const EXTERNAL_ACCOUNT_MESSAGE =
	'Your User Account must be an active vendor-linked account. Contact an administrator.';

function workerCanLog(worker: ResolvedWorker | null): boolean {
	return Boolean(worker?.active);
}

function workerScope(worker: ResolvedWorker): {
	employeeId?: number;
	externalUserId?: number;
} {
	return worker.kind === 'external'
		? { externalUserId: worker.externalUserId }
		: { employeeId: worker.employeeId };
}

function workerIdentity(worker: ResolvedWorker | null) {
	return {
		workerKind: worker?.kind ?? null,
		workerName: worker?.name ?? null,
		vendorName: worker?.kind === 'external' ? worker.vendorName : null,
	};
}

function requireSelfWorker(worker: ResolvedWorker | null): Response | null {
	if (!worker) {
		return jsonError(403, 'EMPLOYEE_LINK_REQUIRED', EMPLOYEE_LINK_MESSAGE);
	}
	if (!worker.active) {
		return worker.kind === 'external'
			? jsonError(403, 'EXTERNAL_ACCOUNT_REQUIRED', EXTERNAL_ACCOUNT_MESSAGE)
			: jsonError(403, 'EMPLOYEE_LINK_REQUIRED', EMPLOYEE_LINK_MESSAGE);
	}
	return null;
}

function jsonError(status: number, code: string, error: string): Response {
	return Response.json({ success: false, error, code }, { status });
}

function commandFailure(error: unknown, fallback: string): Response {
	if (error instanceof WorkPeriodCommandError) {
		return jsonError(error.status, error.code, error.message);
	}
	console.error(`[work-periods] ${fallback}`, error);
	return jsonError(500, 'WORK_PERIOD_REQUEST_FAILED', fallback);
}

async function readBody(request: Request): Promise<JsonBody> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		throw new WorkPeriodCommandError(
			400,
			'INVALID_WORK_PERIOD',
			'A valid JSON request body is required.'
		);
	}
	return parseWorkPeriodSchema(workPeriodJsonObjectSchema, body);
}

function resolvedProjectId(project: Record<string, unknown>): number {
	const projectId = Number(project.project_id ?? project.id);
	if (!Number.isSafeInteger(projectId) || projectId <= 0) {
		throw new WorkPeriodCommandError(
			500,
			'WORK_PERIOD_WRITE_FAILED',
			'Project identity is invalid.'
		);
	}
	return projectId;
}

function canEditProjectActivity(rights: Record<string, unknown>): boolean {
	const sections = rights.sections;
	if (sections && typeof sections === 'object') {
		const projectActivity = (sections as Record<string, unknown>)
			.project_activity;
		if (projectActivity && typeof projectActivity === 'object') {
			return Boolean((projectActivity as Record<string, unknown>).edit);
		}
	}
	const editableSections = rights.editableSections;
	return (
		Array.isArray(editableSections) &&
		editableSections.includes('project_activity')
	);
}

function requireManagerEdit(rights: Record<string, unknown>): Response | null {
	return canEditProjectActivity(rights)
		? null
		: jsonError(403, 'PROJECT_ACCESS_DENIED', PROJECT_ACCESS_DENIED);
}

function requireCurrentTeam(
	project: Record<string, unknown>,
	user: { id: number; email?: string | null }
): Response | null {
	return isUserInProjectTeam(project.project_team, user.id, user.email)
		? null
		: jsonError(403, 'PROJECT_ACCESS_DENIED', PROJECT_ACCESS_DENIED);
}

function weekWindow(requestedWeek: string | undefined, nowMs: number) {
	const today = istDate(nowMs);
	const weekStart = requestedWeek ?? weekStartFor(today);
	const weekStartMs = parseIstLocal(`${weekStart}T00:00`);
	if (
		weekStartMs === null ||
		istDate(weekStartMs) !== weekStart ||
		weekStartFor(weekStart) !== weekStart
	) {
		throw new WorkPeriodCommandError(
			400,
			'INVALID_WORK_PERIOD',
			'week must be a valid Monday in YYYY-MM-DD format.'
		);
	}
	const weekEnd = shiftIstDate(weekStart, 7);
	const weekEndMs = parseIstLocal(`${weekEnd}T00:00`);
	if (weekEndMs === null) {
		throw new WorkPeriodCommandError(
			400,
			'INVALID_WORK_PERIOD',
			'week must be a valid Monday in YYYY-MM-DD format.'
		);
	}
	return { today, weekStart, weekEnd, weekStartMs, weekEndMs };
}

function periodRow(
	record: WorkPeriodListingRecord,
	week: { start: string; end: string } | null,
	editable: boolean,
	deletable?: boolean
) {
	const quantity = Number(record.quantity);
	const row = {
		id: record.id,
		assignmentId: record.assignmentId,
		projectId: record.projectId,
		activityId: record.activityId,
		employeeId: record.employeeId ?? null,
		externalUserId: record.externalUserId ?? null,
		memberKind: record.memberKind ?? 'employee',
		vendorName: record.vendorName ?? null,
		userId: record.userId,
		projectCode: record.projectCode ?? '',
		projectName: record.projectName ?? '',
		discipline: record.discipline ?? '',
		activityName: record.activityName,
		subActivityName: record.subActivityName ?? '',
		employeeName: record.employeeName ?? '',
		defaultManhours: record.defaultManhours,
		status: record.status,
		start: formatIstLocal(record.startMs),
		end: formatIstLocal(record.endMs),
		quantity: Number.isFinite(quantity) ? quantity : 0,
		dateCompleted: record.dateCompleted,
		remarks: record.remarks ?? '',
		durationSeconds: (record.endMs - record.startMs) / 1000,
	};
	const deleteField = deletable === undefined ? {} : { deletable };
	if (week === null) return { ...row, editable, ...deleteField };
	return {
		...row,
		weekSeconds: workPeriodWeekSeconds(
			record.startMs,
			record.endMs,
			week.start
		),
		weekQuantity:
			record.dateCompleted >= week.start && record.dateCompleted < week.end
				? Number.isFinite(quantity)
					? quantity
					: 0
				: 0,
		editable,
		...deleteField,
	};
}

function mutationSuccess(id: string): Response {
	return Response.json({ success: true, data: { id }, affected_rows: 1 });
}

export async function GET(request: Request): Promise<Response> {
	let db;
	try {
		const user = await getCurrentUser(request);
		if (!user) return jsonError(401, 'UNAUTHORIZED', 'Unauthorized');

		const params = Object.fromEntries(new URL(request.url).searchParams);
		if (params.history === '1') {
			const historyQuery = parseWorkPeriodSchema(
				workPeriodHistoryQuerySchema,
				params
			);
			const targetUserId = historyQuery.userId ?? user.id;
			const readOnly = targetUserId !== user.id;
			if (readOnly && !user.is_super_admin && user.role?.code !== 'admin') {
				return jsonError(403, 'FORBIDDEN', 'Forbidden');
			}

			const today = istDate(Date.now());
			const hasRange =
				historyQuery.from !== undefined && historyQuery.to !== undefined;
			const sort = historyQuery.sort;
			const direction =
				historyQuery.direction ?? (sort === 'added' ? 'desc' : 'asc');
			const search = historyQuery.search?.trim();
			const status =
				historyQuery.status && historyQuery.status !== 'all'
					? historyQuery.status
					: undefined;

			db = await dbConnect();
			const ddb = drizzle({ client: db });
			const worker = await resolveWorkPeriodWorker(db, targetUserId, {
				includeInactive: true,
			});
			const currentProjectIds = await listCurrentProjectIds(
				db,
				readOnly ? targetUserId : user.id,
				readOnly ? null : user.email
			);
			const noTeam = currentProjectIds.size === 0;
			const canLog = !readOnly && workerCanLog(worker) && !noTeam;
			const history = await readDashboardHistory(ddb, {
				userId: targetUserId,
				employeeId: worker?.kind === 'employee' ? worker.employeeId : null,
				externalUserId:
					worker?.kind === 'external' ? worker.externalUserId : null,
				memberKind: worker?.kind,
				vendorName: worker?.kind === 'external' ? worker.vendorName : null,
				offset: historyQuery.offset,
				limit: historyQuery.limit,
				sort,
				direction,
				...(hasRange
					? {
							fromMs: historyQuery.from,
							toMsExclusive: historyQuery.to! + DAY_MS,
						}
					: {}),
				...(search ? { search } : {}),
				...(status ? { status } : {}),
				revisionActor: readOnly
					? null
					: { id: user.id, email: user.email ?? null },
				canLog,
			});
			return Response.json({
				success: true,
				data: {
					canLog,
					readOnly,
					noTeam,
					...workerIdentity(worker),
					today,
					...history,
				},
			});
		}

		const query = parseWorkPeriodSchema(workPeriodQuerySchema, params);
		const projectParam = query.projectId;
		const targetUserId = query.userId ?? user.id;
		if (projectParam && query.userId !== undefined) {
			throw new WorkPeriodCommandError(
				400,
				'INVALID_WORK_PERIOD',
				'Choose either dashboard or manager history, not both.'
			);
		}
		const readOnly = targetUserId !== user.id;
		if (readOnly && !user.is_super_admin && user.role?.code !== 'admin') {
			return jsonError(403, 'FORBIDDEN', 'Forbidden');
		}

		const nowMs = Date.now();
		const range =
			query.from !== undefined && query.to !== undefined
				? { weekStart: query.from, weekEnd: query.to + DAY_MS }
				: null;
		const window = weekWindow(query.week, nowMs);
		const bounds = range ?? {
			weekStart: window.weekStartMs,
			weekEnd: window.weekEndMs,
		};
		db = await dbConnect();
		const ddb = drizzle({ client: db });

		if (projectParam) {
			const access = await requireProjectAccess(request, projectParam, {
				db,
				getLeadPolicy: loadLeadPolicy,
			});
			if ('response' in access) return access.response;
			const denied = requireManagerEdit(access.rights);
			if (denied) return denied;
			const projectId = resolvedProjectId(access.project);
			const records = await readWorkPeriods(ddb, {
				projectId,
				weekStart: window.weekStartMs,
				weekEnd: window.weekEndMs,
			});
			const { assignments, correctionEmployeeIds, correctionExternalUserIds } =
				await listManagerAssignments(
					db,
					projectId,
					access.project.project_team
				);
			const externalCorrections =
				correctionExternalUserIds ?? new Map<string, number>();
			return Response.json({
				success: true,
				data: {
					canLog: true,
					today: window.today,
					weekStart: window.weekStart,
					periods: records.map((record) =>
						periodRow(
							record,
							{ start: window.weekStart, end: window.weekEnd },
							record.memberKind === 'external'
								? externalCorrections.get(record.assignmentId) ===
										record.externalUserId
								: correctionEmployeeIds.get(record.assignmentId) ===
										record.employeeId
						)
					),
					assignments,
				},
			});
		}

		const weekColumns =
			range === null ? { start: window.weekStart, end: window.weekEnd } : null;
		const weekStartField =
			range === null ? { weekStart: window.weekStart } : {};
		const worker = await resolveWorkPeriodWorker(db, targetUserId, {
			includeInactive: true,
		});
		if (!worker) {
			return Response.json({
				success: true,
				data: {
					canLog: false,
					readOnly,
					today: window.today,
					...weekStartField,
					periods: [],
				},
			});
		}
		const canLog = !readOnly && workerCanLog(worker);
		const records = await readWorkPeriods(ddb, {
			...workerScope(worker),
			...bounds,
		});
		const currentProjects =
			canLog && records.length > 0
				? await listCurrentProjectIds(db, user.id, user.email)
				: new Set<number>();
		return Response.json({
			success: true,
			data: {
				canLog,
				readOnly,
				today: window.today,
				...weekStartField,
				periods: records.map((record) => {
					const ownCurrentProject =
						canLog &&
						record.userId === user.id &&
						record.projectId !== null &&
						currentProjects.has(record.projectId);
					return periodRow(
						record,
						weekColumns,
						ownCurrentProject,
						ownCurrentProject
					);
				}),
			},
		});
	} catch (error) {
		return commandFailure(error, 'Failed to fetch Work Periods');
	} finally {
		try {
			db?.release();
		} catch (error) {
			console.warn('[work-periods] failed to release GET connection', error);
		}
	}
}

export async function POST(request: Request): Promise<Response> {
	let db;
	try {
		const user = await getCurrentUser(request);
		if (!user) return jsonError(401, 'UNAUTHORIZED', 'Unauthorized');
		const body = await readBody(request);
		const scope = parseWorkPeriodSchema(workPeriodCreateScopeSchema, body);
		const manager = scope.manager;
		const requestedProjectId = scope.projectId;
		db = await dbConnect();
		const access = await requireProjectAccess(request, requestedProjectId, {
			db,
			getLeadPolicy: loadLeadPolicy,
			...(manager ? {} : { allowExternalParticipation: true }),
		});
		if ('response' in access) return access.response;
		if (manager) {
			const denied = requireManagerEdit(access.rights);
			if (denied) return denied;
		} else {
			const denied = requireCurrentTeam(access.project, user);
			if (denied) return denied;
		}

		const nowMs = Date.now();
		const project = access.project;
		const projectId = resolvedProjectId(project);
		if (manager) {
			const data = parseWorkPeriodSchema(createManagerWorkPeriodSchema, body);
			const input = parseWorkPeriodInput(data, nowMs);
			const saved = await createWorkPeriod({
				db,
				actor: user,
				project,
				projectId,
				input,
				manager: true,
				assignmentId: data.assignmentId,
			});
			return mutationSuccess(saved.id);
		}

		const worker = await resolveWorkPeriodWorker(db, user.id, {
			includeInactive: true,
		});
		const deniedWorker = requireSelfWorker(worker);
		if (deniedWorker) return deniedWorker;
		const data = parseWorkPeriodSchema(createSelfWorkPeriodSchema, body);
		const input = parseWorkPeriodInput(data, nowMs);
		const saved = await createWorkPeriod({
			db,
			actor: user,
			project,
			projectId,
			input,
			manager: false,
			...workerScope(worker!),
			disciplineId: data.disciplineId,
			activityId: data.activityId,
			subActivityId: data.subActivityId,
			activityStatus: data.status,
		});
		return mutationSuccess(saved.id);
	} catch (error) {
		return commandFailure(error, 'Failed to save Work Period');
	} finally {
		try {
			db?.release();
		} catch (error) {
			console.warn('[work-periods] failed to release POST connection', error);
		}
	}
}

export async function PUT(request: Request): Promise<Response> {
	let db;
	try {
		const user = await getCurrentUser(request);
		if (!user) return jsonError(401, 'UNAUTHORIZED', 'Unauthorized');
		const body = await readBody(request);
		if (body.kind === 'legacy') {
			const legacy = parseWorkPeriodSchema(legacyUpdateWorkPeriodSchema, body);
			db = await dbConnect();
			const access = await requireProjectAccess(request, legacy.projectId, {
				db,
				getLeadPolicy: loadLeadPolicy,
				allowExternalParticipation: true,
			});
			if ('response' in access) return access.response;
			const denied = requireCurrentTeam(access.project, user);
			if (denied) return denied;

			const saved = await updateLegacyDailyEntry({
				db,
				actor: user,
				project: access.project,
				assignmentId: legacy.assignmentId,
				entryIndex: legacy.entryIndex,
				revision: legacy.revision,
				date: legacy.date,
				hours: legacy.hours,
				qtyDone: legacy.qty_done,
				remarks: legacy.remarks,
			});
			return mutationSuccess(saved.id);
		}

		const scope = parseWorkPeriodSchema(workPeriodMutationScopeSchema, body);
		const manager = scope.manager;
		const id = scope.id;
		const requestedProjectId = scope.projectId;
		db = await dbConnect();
		const access = await requireProjectAccess(request, requestedProjectId, {
			db,
			getLeadPolicy: loadLeadPolicy,
			...(manager ? {} : { allowExternalParticipation: true }),
		});
		if ('response' in access) return access.response;
		if (manager) {
			const denied = requireManagerEdit(access.rights);
			if (denied) return denied;
		} else {
			const denied = requireCurrentTeam(access.project, user);
			if (denied) return denied;
		}

		const nowMs = Date.now();
		const data = parseWorkPeriodSchema(updateWorkPeriodSchema, body);
		const input = parseWorkPeriodInput(data, nowMs);
		const project = access.project;
		const projectId = resolvedProjectId(project);
		let selfScope: { employeeId?: number; externalUserId?: number } = {};
		if (!manager) {
			const worker = await resolveWorkPeriodWorker(db, user.id, {
				includeInactive: true,
			});
			const deniedWorker = requireSelfWorker(worker);
			if (deniedWorker) return deniedWorker;
			selfScope = workerScope(worker!);
		}
		const saved = await updateWorkPeriodCommand({
			db,
			actor: user,
			project,
			projectId,
			id,
			input,
			manager,
			...selfScope,
			activityStatus: manager ? undefined : data.status,
		});
		return mutationSuccess(saved.id);
	} catch (error) {
		return commandFailure(error, 'Failed to update Work Period');
	} finally {
		try {
			db?.release();
		} catch (error) {
			console.warn('[work-periods] failed to release PUT connection', error);
		}
	}
}

export async function DELETE(request: Request): Promise<Response> {
	let db;
	try {
		const user = await getCurrentUser(request);
		if (!user) return jsonError(401, 'UNAUTHORIZED', 'Unauthorized');
		const body = await readBody(request);
		const data = parseWorkPeriodSchema(deleteWorkPeriodSchema, body);
		const manager = data.manager;
		const requestedProjectId = data.projectId;
		db = await dbConnect();
		const access = await requireProjectAccess(request, requestedProjectId, {
			db,
			getLeadPolicy: loadLeadPolicy,
			...(manager ? {} : { allowExternalParticipation: true }),
		});
		if ('response' in access) return access.response;
		if (manager) {
			const denied = requireManagerEdit(access.rights);
			if (denied) return denied;
		} else {
			const denied = requireCurrentTeam(access.project, user);
			if (denied) return denied;
		}

		if (data.kind === 'legacy') {
			const deleted = await deleteLegacyDailyEntry({
				db,
				actor: user,
				project: access.project,
				assignmentId: data.assignmentId,
				entryIndex: data.entryIndex,
				revision: data.revision,
			});
			return mutationSuccess(deleted.id);
		}

		const project = access.project;
		const projectId = resolvedProjectId(project);
		const id = data.id;
		let selfScope: { employeeId?: number; externalUserId?: number } = {};
		if (!manager) {
			const worker = await resolveWorkPeriodWorker(db, user.id, {
				includeInactive: true,
			});
			const deniedWorker = requireSelfWorker(worker);
			if (deniedWorker) return deniedWorker;
			selfScope = workerScope(worker!);
		}
		const deleted = await deleteWorkPeriodCommand({
			db,
			actor: user,
			project,
			projectId,
			id,
			manager,
			...selfScope,
		});
		return mutationSuccess(deleted.id);
	} catch (error) {
		return commandFailure(error, 'Failed to delete Work Period');
	} finally {
		try {
			db?.release();
		} catch (error) {
			console.warn('[work-periods] failed to release DELETE connection', error);
		}
	}
}
