/**
 * Dashboard activity history — bounded canonical and legacy Work Period pages.
 *
 * Canonical `work_periods` rows and raw legacy `daily_entries` are merged in
 * SQL so filters, ordering, totals, and pagination describe every matching
 * record rather than the rows already loaded. Per-row mutation flags share
 * current Project membership authorization; the route resolves the target
 * Employee and the acting account whose legacy revisions may be exposed.
 */
import { sql, type SQL } from 'drizzle-orm';
import { formatIstLocal, istDate } from '@/lib/work-periods';
import { isUserInProjectTeam } from '@/utils/project-access';
import { legacyEntriesRevision } from './deleted-entries';
import type { WorkPeriodStoreDb } from './store';
import type {
	WorkPeriodHistoryDirection,
	WorkPeriodHistorySort,
} from './validation';

const MS_PER_HOUR = 60 * 60 * 1000;

const SORTABLE_WORK_PERIOD_ID =
	/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const UUIDV7_SQL_PATTERN =
	'^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$';

const PROJECT_NAME_SQL = sql`COALESCE(NULLIF(p.project_title, ''), NULLIF(p.name, ''), '')`;

const EMPLOYEE_NAME_SQL = sql`TRIM(CONCAT(COALESCE(e.first_name, ''), ' ', COALESCE(e.last_name, '')))`;

/** Internal Employee name, or the External Team Member's User Account name. */
const WORKER_NAME_SQL = sql`COALESCE(
	NULLIF(${EMPLOYEE_NAME_SQL}, ''),
	NULLIF(TRIM(COALESCE(eu.full_name, '')), ''),
	''
)`;

const VENDOR_NAME_SQL = sql`NULLIF(TRIM(COALESCE(v.vendor_name, '')), '')`;

const CANONICAL_PAGE_EXTRAS = sql`
	wp.id AS period_id,
	wp.assignment_id AS period_assignment_id,
	uaa.activity_id AS period_activity_id,
	wp.employee_id AS period_employee_id,
	wp.external_user_id AS period_external_user_id,
	CASE WHEN wp.external_user_id IS NULL THEN 'employee' ELSE 'external' END AS period_member_kind,
	uaa.user_id AS period_user_id,
	${WORKER_NAME_SQL} AS employee_name,
	${VENDOR_NAME_SQL} AS period_vendor_name,
	NULL AS entry_index,
	NULL AS entry_json,
	NULL AS legacy_raw,
	NULL AS legacy_project_team,
	NULL AS legacy_project_is_deleted,
	p.project_team AS period_project_team,
	p.isDelete AS period_project_is_deleted
`;

const LEGACY_PAGE_EXTRAS = sql`
	NULL AS period_id,
	uaa.id AS period_assignment_id,
	NULL AS period_activity_id,
	NULL AS period_employee_id,
	NULL AS period_external_user_id,
	NULL AS period_member_kind,
	NULL AS period_user_id,
	NULL AS employee_name,
	NULL AS period_vendor_name,
	(jt.ord - 1) AS entry_index,
	jt.entry_json AS entry_json,
	uaa.daily_entries AS legacy_raw,
	p.project_team AS legacy_project_team,
	p.isDelete AS legacy_project_is_deleted,
	NULL AS period_project_team,
	NULL AS period_project_is_deleted
`;

export interface DashboardHistoryPeriod {
	id: string;
	assignmentId: string;
	projectId: number | null;
	activityId: string | null;
	employeeId: number | null;
	externalUserId: number | null;
	memberKind: 'employee' | 'external';
	vendorName: string | null;
	userId: number;
	start: string;
	end: string;
	quantity: number;
	dateCompleted: string;
	remarks: string;
	durationSeconds: number;
	editable: boolean;
	deletable: boolean;
	status: string;
	projectCode: string;
	projectName: string;
	discipline: string;
	activityName: string;
	subActivityName: string;
	employeeName: string;
	defaultManhours: number | null;
}

export interface DashboardHistoryRow {
	kind: 'period' | 'legacy';
	key: string;
	period: DashboardHistoryPeriod | null;
	assignmentId: string | null;
	entryIndex: number | null;
	revision: string | null;
	deletable: boolean;
	memberKind: 'employee' | 'external';
	vendorName: string | null;
	entry: Record<string, unknown> | null;
	projectId: number | null;
	projectCode: string;
	projectName: string;
	discipline: string;
	activityName: string;
	subActivityName: string;
	defaultManhours: number;
	start: string;
	end: string;
	manhours: number;
	rangeManhours: number;
	quantity: number;
	rangeQuantity: number;
	dateCompleted: string;
	addedOrder: string;
	remarks: string;
	status: string;
}

export interface ReadDashboardHistoryOptions {
	userId: number;
	/**
	 * Canonical periods belong to exactly one worker identity: the target
	 * account's live Employee link or its External Team Member User Account.
	 */
	employeeId?: number | null;
	externalUserId?: number | null;
	/** Dashboard worker identity for legacy rows and fallbacks. */
	memberKind?: 'employee' | 'external';
	vendorName?: string | null;
	offset: number;
	limit: number;
	sort: WorkPeriodHistorySort;
	direction: WorkPeriodHistoryDirection;
	/** Inclusive lower epoch-ms bound, or undefined for all time. */
	fromMs?: number;
	/** Exclusive upper epoch-ms bound (the day after To at IST midnight). */
	toMsExclusive?: number;
	search?: string;
	status?: string;
	/**
	 * The acting user when the target dashboard belongs to them, even without a
	 * live Employee link. Omit or pass null for an admin monitoring someone
	 * else: legacy revisions stay hidden.
	 */
	revisionActor?: { id: number; email?: string | null } | null;
	/** Self-service mutation availability for the target dashboard. */
	canLog?: boolean;
}

export interface DashboardHistoryPage {
	rows: DashboardHistoryRow[];
	totalCount: number;
	totalManhours: number;
	totalQuantity: number;
	statusOptions: string[];
	nextOffset: number | null;
}

type SqlRow = Record<string, unknown>;

interface HistoryBounds {
	hasRange: boolean;
	fromMs: number;
	toMsExclusive: number;
	fromDate: string;
	toDate: string;
}

interface PageExtras {
	canonical: SQL;
	legacy: SQL;
}

/** Normalize Drizzle/mysql2's row-or-header result tuple for this reader. */
async function execute(db: WorkPeriodStoreDb, query: SQL): Promise<SqlRow[]> {
	const result = (await db.execute(query)) as unknown as [unknown, unknown];
	return rowsOf(result[0]);
}

function rowsOf(value: unknown): SqlRow[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(row): row is SqlRow =>
			row !== null && typeof row === 'object' && !Array.isArray(row)
	);
}

function text(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		return value.toString('utf8');
	}
	return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
	return value === null || value === undefined ? null : text(value);
}

function numberValue(value: unknown): number {
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : 0;
}

function optionalNumber(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

function optionalInteger(value: unknown): number | null {
	const number = optionalNumber(value);
	return number === null ? null : Math.trunc(number);
}

function istLocalText(ms: number): string {
	return Number.isFinite(ms) ? formatIstLocal(ms) : '';
}

function parseEntry(value: unknown): Record<string, unknown> | null {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	} else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		try {
			parsed = JSON.parse(value.toString('utf8'));
		} catch {
			return null;
		}
	}
	return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: null;
}

function parseRawEntries(value: unknown): unknown[] | null {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	} else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		try {
			parsed = JSON.parse(value.toString('utf8'));
		} catch {
			return null;
		}
	}
	return Array.isArray(parsed) ? parsed : null;
}

function parseStatusOptions(value: unknown): string[] {
	return parseRawEntries(value)?.map(text).filter(Boolean) ?? [];
}

function historyBounds(options: ReadDashboardHistoryOptions): HistoryBounds {
	const hasRange =
		options.fromMs !== undefined && options.toMsExclusive !== undefined;
	const fromMs = hasRange ? options.fromMs! : 0;
	const toMsExclusive = hasRange ? options.toMsExclusive! : 0;
	return {
		hasRange,
		fromMs,
		toMsExclusive,
		fromDate: hasRange ? istDate(fromMs) : '',
		// toMsExclusive is the midnight after the inclusive To date.
		toDate: hasRange ? istDate(toMsExclusive - 1) : '',
	};
}

function baseHistorySql(
	options: ReadDashboardHistoryOptions,
	bounds: HistoryBounds,
	extras?: PageExtras
): SQL {
	const canonicalRangeMs = bounds.hasRange
		? sql`GREATEST(0, LEAST(wp.end_ms, ${bounds.toMsExclusive}) - GREATEST(wp.start_ms, ${bounds.fromMs}))`
		: sql`(wp.end_ms - wp.start_ms)`;

	const canonicalRangeQuantity = bounds.hasRange
		? sql`CASE
			WHEN wp.date_completed >= ${bounds.fromDate}
			  AND wp.date_completed <= ${bounds.toDate}
			THEN wp.quantity
			ELSE 0
		END`
		: sql`wp.quantity`;

	const canonicalAddedBucket = sql`CASE
		WHEN wp.id REGEXP ${UUIDV7_SQL_PATTERN} THEN '1'
		ELSE '0'
	END`;

	const canonicalAddedText = sql`CASE
		WHEN wp.id REGEXP ${UUIDV7_SQL_PATTERN} THEN wp.id
		ELSE CONCAT(DATE_FORMAT(wp.date_completed, '%Y-%m-%d'), wp.start_ms)
	END`;

	const canonicalSearchText = sql`LOWER(CONCAT_WS(' ',
		p.project_code,
		${PROJECT_NAME_SQL},
		uaa.discipline_name,
		uaa.activity_name,
		uaa.sub_activity_name,
		${WORKER_NAME_SQL},
		${VENDOR_NAME_SQL},
		wp.remarks,
		uaa.status
	))`;

	const canonicalOwnerFilter =
		options.externalUserId !== undefined && options.externalUserId !== null
			? sql`wp.external_user_id = ${options.externalUserId}`
			: sql`wp.employee_id = ${options.employeeId ?? null}`;

	const canonicalRangeFilter = bounds.hasRange
		? sql` AND (
			(wp.end_ms > ${bounds.fromMs} AND wp.start_ms < ${bounds.toMsExclusive})
			OR (
				wp.quantity > 0
				AND wp.date_completed >= ${bounds.fromDate}
				AND wp.date_completed <= ${bounds.toDate}
			)
		)`
		: sql``;

	const legacyHours = sql`COALESCE(
		CAST(NULLIF(NULLIF(JSON_UNQUOTE(jt.entry_hours), ''), 'null') AS DECIMAL(20, 6)),
		0
	)`;

	const legacyQuantity = sql`COALESCE(
		CAST(NULLIF(NULLIF(JSON_UNQUOTE(jt.entry_qty), ''), 'null') AS DECIMAL(20, 6)),
		0
	)`;

	const legacyDate = sql`LEFT(COALESCE(NULLIF(JSON_UNQUOTE(jt.entry_date), 'null'), ''), 10)`;
	const legacyRemarks = sql`COALESCE(NULLIF(JSON_UNQUOTE(jt.entry_remarks), 'null'), '')`;
	const legacyStatus = sql`COALESCE(NULLIF(uaa.status, ''), 'Not Started')`;
	const legacyPlannedMs = sql`(${legacyHours} * 3600000)`;

	const legacySearchText = sql`LOWER(CONCAT_WS(' ',
		p.project_code,
		${PROJECT_NAME_SQL},
		uaa.discipline_name,
		uaa.activity_name,
		uaa.sub_activity_name,
		${legacyRemarks},
		${legacyStatus}
	))`;

	const legacyRangeFilter = bounds.hasRange
		? sql` AND ${legacyDate} >= ${bounds.fromDate} AND ${legacyDate} <= ${bounds.toDate}`
		: sql``;

	const canonicalExtra = extras ? sql`, ${extras.canonical}` : sql``;
	const legacyExtra = extras ? sql`, ${extras.legacy}` : sql``;

	return sql`
		SELECT
			'period' AS kind,
			CONCAT('period:', wp.id) AS row_key,
			uaa.project_id AS project_id,
			COALESCE(p.project_code, '') AS project_code,
			${PROJECT_NAME_SQL} AS project_name,
			COALESCE(uaa.discipline_name, '') AS discipline,
			COALESCE(uaa.activity_name, 'Unnamed Activity') AS activity_name,
			COALESCE(uaa.sub_activity_name, '') AS sub_activity_name,
			uaa.default_manhours AS default_manhours,
			wp.start_ms AS start_ms,
			wp.end_ms AS end_ms,
			wp.quantity AS quantity_num,
			${canonicalRangeMs} AS range_ms,
			${canonicalRangeQuantity} AS range_quantity,
			DATE_FORMAT(wp.date_completed, '%Y-%m-%d') AS date_completed,
			COALESCE(wp.remarks, '') AS remarks,
			COALESCE(NULLIF(uaa.status, ''), 'Not Started') AS status,
			${canonicalAddedBucket} AS added_bucket,
			${canonicalAddedText} AS added_text,
			${canonicalSearchText} AS search_text,
			(wp.end_ms - wp.start_ms) AS planned_ms${canonicalExtra}
		FROM work_periods AS wp
		INNER JOIN user_activity_assignments AS uaa ON uaa.id = wp.assignment_id
		INNER JOIN projects AS p
			ON p.project_id = uaa.project_id
			AND (p.isDelete = 0 OR p.isDelete IS NULL)
		LEFT JOIN employees AS e ON e.id = wp.employee_id AND e.isDelete = 0
		LEFT JOIN users AS eu ON eu.id = wp.external_user_id AND eu.isDelete = 0
		LEFT JOIN vendors AS v ON v.id = eu.vendor_id AND v.isDelete = 0
		WHERE ${canonicalOwnerFilter}${canonicalRangeFilter}
		UNION ALL
		SELECT
			'legacy' AS kind,
			CONCAT('legacy:', uaa.id, ':', jt.ord - 1) AS row_key,
			uaa.project_id AS project_id,
			COALESCE(p.project_code, '') AS project_code,
			${PROJECT_NAME_SQL} AS project_name,
			COALESCE(uaa.discipline_name, '') AS discipline,
			COALESCE(uaa.activity_name, 'Unnamed Activity') AS activity_name,
			COALESCE(uaa.sub_activity_name, '') AS sub_activity_name,
			uaa.default_manhours AS default_manhours,
			NULL AS start_ms,
			NULL AS end_ms,
			${legacyQuantity} AS quantity_num,
			${legacyPlannedMs} AS range_ms,
			${legacyQuantity} AS range_quantity,
			${legacyDate} AS date_completed,
			${legacyRemarks} AS remarks,
			${legacyStatus} AS status,
			'0' AS added_bucket,
			${legacyDate} AS added_text,
			${legacySearchText} AS search_text,
			${legacyPlannedMs} AS planned_ms${legacyExtra}
		FROM user_activity_assignments AS uaa
		LEFT JOIN projects AS p ON p.project_id = uaa.project_id
		CROSS JOIN JSON_TABLE(
			CASE
				WHEN JSON_VALID(uaa.daily_entries)
					THEN CASE
						WHEN JSON_TYPE(uaa.daily_entries) = 'ARRAY'
							THEN uaa.daily_entries
						ELSE '[]'
					END
				ELSE '[]'
			END,
			'$[*]' COLUMNS (
				ord FOR ORDINALITY,
				entry_json JSON PATH '$',
				entry_date JSON PATH '$.date',
				entry_hours JSON PATH '$.hours',
				entry_qty JSON PATH '$.qty_done',
				entry_remarks JSON PATH '$.remarks'
			)
		) AS jt
		WHERE uaa.user_id = ${options.userId}
			AND JSON_TYPE(jt.entry_json) = 'OBJECT'${legacyRangeFilter}
	`;
}

function historyFilters(options: ReadDashboardHistoryOptions): SQL {
	const filters: SQL[] = [];
	const search = options.search?.trim().toLowerCase();
	if (search) filters.push(sql`LOCATE(${search}, search_text) > 0`);
	const status = options.status?.trim();
	if (status && status !== 'all') filters.push(sql`status = ${status}`);
	return filters.length > 0
		? sql` WHERE ${sql.join(filters, sql` AND `)}`
		: sql``;
}

function historyOrder(options: ReadDashboardHistoryOptions): SQL {
	const direction = options.direction === 'asc' ? sql`ASC` : sql`DESC`;
	switch (options.sort) {
		case 'added':
			return sql`added_bucket ${direction}, added_text ${direction}, row_key ASC`;
		case 'project_code':
			return sql`LOWER(CONCAT(project_code, ' ', project_name)) ${direction}, row_key ASC`;
		case 'discipline':
			return sql`LOWER(discipline) ${direction}, row_key ASC`;
		case 'activity_name':
			return sql`LOWER(activity_name) ${direction}, row_key ASC`;
		case 'sub_activity_name':
			return sql`LOWER(sub_activity_name) ${direction}, row_key ASC`;
		case 'default_manhours':
			return sql`COALESCE(default_manhours, 0) ${direction}, row_key ASC`;
		case 'planned_hours':
			return sql`planned_ms ${direction}, row_key ASC`;
		case 'qty_completed':
			return sql`quantity_num ${direction}, row_key ASC`;
		case 'due_date':
			return sql`date_completed ${direction}, row_key ASC`;
		case 'status':
			return sql`LOWER(status) ${direction}, row_key ASC`;
	}
}

function legacyRevisionFor(
	row: SqlRow,
	options: ReadDashboardHistoryOptions,
	cache: Map<string, string | null>
): string | null {
	const actor = options.revisionActor;
	if (!actor || actor.id !== options.userId) return null;
	const assignmentId = text(row.period_assignment_id);
	if (!assignmentId) return null;
	const cached = cache.get(assignmentId);
	if (cached !== undefined) return cached;

	const projectIsDeleted = row.legacy_project_is_deleted;
	const activeProject =
		projectIsDeleted !== null &&
		projectIsDeleted !== undefined &&
		Number(projectIsDeleted) === 0;
	const entries = parseRawEntries(row.legacy_raw);
	let revision: string | null = null;
	if (
		activeProject &&
		entries !== null &&
		entries.length > 0 &&
		isUserInProjectTeam(row.legacy_project_team, actor.id, actor.email)
	) {
		revision = legacyEntriesRevision(entries);
	}
	cache.set(assignmentId, revision);
	return revision;
}

function periodHistoryRow(
	row: SqlRow,
	options: ReadDashboardHistoryOptions
): DashboardHistoryRow {
	const id = text(row.period_id);
	const assignmentId = text(row.period_assignment_id);
	const startMs = numberValue(row.start_ms);
	const endMs = numberValue(row.end_ms);
	const start = istLocalText(startMs);
	const end = istLocalText(endMs);
	const quantity = numberValue(row.quantity_num);
	const dateCompleted = text(row.date_completed);
	const remarks = text(row.remarks);
	const status = text(row.status) || 'Not Started';
	const projectId = optionalNumber(row.project_id);
	const projectCode = text(row.project_code);
	const projectName = text(row.project_name);
	const discipline = text(row.discipline);
	const activityName = text(row.activity_name);
	const subActivityName = text(row.sub_activity_name);
	const employeeName = text(row.employee_name);
	const durationSeconds = (endMs - startMs) / 1000;
	const actor = options.revisionActor;
	const projectIsDeleted = row.period_project_is_deleted;
	const deletable = Boolean(
		actor &&
		actor.id === options.userId &&
		String(row.period_user_id) === String(options.userId) &&
		projectIsDeleted !== null &&
		projectIsDeleted !== undefined &&
		Number(projectIsDeleted) === 0 &&
		isUserInProjectTeam(row.period_project_team, actor.id, actor.email) &&
		options.canLog !== false
	);
	const editable = deletable;
	const memberKind: 'employee' | 'external' =
		text(row.period_member_kind) === 'external'
			? 'external'
			: (options.memberKind ?? 'employee');
	const vendorName =
		optionalText(row.period_vendor_name) ??
		(memberKind === 'external' ? (options.vendorName ?? null) : null);
	const period: DashboardHistoryPeriod = {
		id,
		assignmentId,
		projectId,
		activityId: optionalText(row.period_activity_id),
		employeeId: optionalNumber(row.period_employee_id),
		externalUserId: optionalNumber(row.period_external_user_id),
		memberKind,
		vendorName,
		userId: numberValue(row.period_user_id),
		start,
		end,
		quantity,
		dateCompleted,
		remarks,
		durationSeconds,
		editable,
		deletable,
		status,
		projectCode,
		projectName,
		discipline,
		activityName,
		subActivityName,
		employeeName,
		defaultManhours: optionalNumber(row.default_manhours),
	};
	return {
		kind: 'period',
		key: text(row.row_key),
		period,
		assignmentId: null,
		entryIndex: null,
		revision: null,
		deletable,
		memberKind,
		vendorName,
		entry: null,
		projectId,
		projectCode,
		projectName,
		discipline,
		activityName,
		subActivityName,
		defaultManhours: numberValue(period.defaultManhours),
		start,
		end,
		manhours: durationSeconds / 3600,
		rangeManhours: numberValue(row.range_ms) / MS_PER_HOUR,
		quantity,
		rangeQuantity: numberValue(row.range_quantity),
		dateCompleted,
		addedOrder: SORTABLE_WORK_PERIOD_ID.test(id)
			? `1${id}`
			: `0${dateCompleted}${start}`,
		remarks,
		status,
	};
}

function legacyHistoryRow(
	row: SqlRow,
	options: ReadDashboardHistoryOptions,
	revisionCache: Map<string, string | null>
): DashboardHistoryRow {
	const assignmentId = text(row.period_assignment_id) || null;
	const entry = parseEntry(row.entry_json);
	const entryDate =
		entry !== null &&
		typeof entry.date === 'string' &&
		entry.date.trim() !== '';
	const revision = entryDate
		? legacyRevisionFor(row, options, revisionCache)
		: null;
	const dateCompleted = text(row.date_completed);
	const memberKind: 'employee' | 'external' =
		options.memberKind ??
		(options.externalUserId !== undefined && options.externalUserId !== null
			? 'external'
			: 'employee');
	return {
		kind: 'legacy',
		key: text(row.row_key),
		period: null,
		assignmentId,
		entryIndex: optionalInteger(row.entry_index),
		revision,
		deletable: revision !== null,
		memberKind,
		vendorName: memberKind === 'external' ? (options.vendorName ?? null) : null,
		entry: entry,
		projectId: optionalNumber(row.project_id),
		projectCode: text(row.project_code),
		projectName: text(row.project_name),
		discipline: text(row.discipline),
		activityName: text(row.activity_name),
		subActivityName: text(row.sub_activity_name),
		defaultManhours: numberValue(row.default_manhours),
		start: '',
		end: '',
		manhours: numberValue(row.planned_ms) / MS_PER_HOUR,
		rangeManhours: numberValue(row.range_ms) / MS_PER_HOUR,
		quantity: numberValue(row.quantity_num),
		rangeQuantity: numberValue(row.range_quantity),
		dateCompleted,
		addedOrder: `0${dateCompleted}`,
		remarks: text(row.remarks),
		status: text(row.status) || 'Not Started',
	};
}

export async function readDashboardHistory(
	db: WorkPeriodStoreDb,
	options: ReadDashboardHistoryOptions
): Promise<DashboardHistoryPage> {
	const bounds = historyBounds(options);
	const filters = historyFilters(options);
	const order = historyOrder(options);

	const pageBase = baseHistorySql(options, bounds, {
		canonical: CANONICAL_PAGE_EXTRAS,
		legacy: LEGACY_PAGE_EXTRAS,
	});
	const totalBase = baseHistorySql(options, bounds);

	// One statement so the page, totals, and status options share the same
	// read snapshot. The page branch keeps only its bounded slice; the total
	// branch stays column-light, and the scalar metadata is joined to the
	// page so an empty or out-of-range page still reports the full selection.
	const resultRows = await execute(
		db,
		sql`
			WITH page_history AS (${pageBase}),
			total_history AS (${totalBase}),
			filtered_page_history AS (
				SELECT * FROM page_history${filters}
			),
			filtered_total_history AS (
				SELECT * FROM total_history${filters}
			),
			history_page AS (
				SELECT *
				FROM filtered_page_history
				ORDER BY ${order}
				LIMIT ${options.limit} OFFSET ${options.offset}
			),
			history_metadata AS (
				SELECT
					COUNT(*) AS total_count,
					COALESCE(SUM(range_ms), 0) AS total_range_ms,
					COALESCE(SUM(range_quantity), 0) AS total_quantity
				FROM filtered_total_history
			),
			history_statuses AS (
				SELECT JSON_ARRAYAGG(DISTINCT status ORDER BY status ASC) AS status_json
				FROM total_history
				WHERE status <> ''
			)
			SELECT
				history_page.*,
				history_metadata.total_count,
				history_metadata.total_range_ms,
				history_metadata.total_quantity,
				history_statuses.status_json
			FROM history_metadata
			CROSS JOIN history_statuses
			LEFT JOIN history_page ON 1 = 1
			ORDER BY ${order}
		`
	);

	const metadata = resultRows[0] ?? {};
	const totalCount = numberValue(metadata.total_count);
	const revisionCache = new Map<string, string | null>();
	const rows = resultRows
		.filter((row) => text(row.kind) !== '')
		.map((row) =>
			text(row.kind) === 'legacy'
				? legacyHistoryRow(row, options, revisionCache)
				: periodHistoryRow(row, options)
		);

	return {
		rows,
		totalCount,
		totalManhours: numberValue(metadata.total_range_ms) / MS_PER_HOUR,
		totalQuantity: numberValue(metadata.total_quantity),
		statusOptions: parseStatusOptions(metadata.status_json),
		nextOffset:
			options.offset + rows.length < totalCount
				? options.offset + rows.length
				: null,
	};
}
