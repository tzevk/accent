/**
 * Unified audit log reads across the three source tables.
 *
 * The source tables carry different character sets and collations
 * (`audit_logs` is utf8mb3; the others utf8mb4), so text columns are never
 * UNIONed. The merge query unions only a numeric source marker, the row id and
 * the event time, taking a bounded candidate window per source in the same
 * newest-first order. The outer query orders that window, then the page rows
 * are loaded per source by id and restored to that order.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
	AUDITED_ACTIVITY_ACTIONS,
	AUDIT_SOURCES,
	type AuditLogEntry,
	type AuditSource,
} from '@/lib/audit-log';

export type AuditLogDb = Pick<MySql2Database<Record<string, never>>, 'execute'>;

export interface AuditLogFilters {
	action?: string;
	resource?: string;
	userId?: number;
	startDate?: string;
	endDate?: string;
	search?: string;
}

export interface AuditLogQuery extends AuditLogFilters {
	page: number;
	limit: number;
	source?: AuditSource;
}

export interface AuditLogPage {
	entries: AuditLogEntry[];
	total: number;
	resources: string[];
}

type Row = Record<string, unknown>;

interface SourceSpec {
	code: number;
	table: SQL;
	occurredAt: SQL;
	id: SQL;
	actorId: SQL;
	action: SQL;
	resource: SQL;
}

const SOURCE_SPECS: Record<AuditSource, SourceSpec> = {
	access: {
		code: 0,
		table: sql`audit_logs al`,
		occurredAt: sql`al.created_at`,
		id: sql`al.id`,
		actorId: sql`al.user_id`,
		action: sql`al.action`,
		resource: sql`al.resource`,
	},
	payroll: {
		code: 1,
		table: sql`payroll_audit_logs pal`,
		occurredAt: sql`pal.performed_at`,
		id: sql`pal.id`,
		actorId: sql`pal.performed_by`,
		action: sql`pal.action`,
		resource: sql`pal.entity_type`,
	},
	activity: {
		code: 2,
		table: sql`user_activity_logs ual`,
		occurredAt: sql`ual.created_at`,
		id: sql`ual.id`,
		actorId: sql`ual.user_id`,
		action: sql`ual.action_type`,
		resource: sql`ual.resource_type`,
	},
};

function isRow(value: unknown): value is Row {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsOf(value: unknown): Row[] {
	if (Array.isArray(value)) {
		const first: unknown = value[0];
		if (Array.isArray(first)) return first.filter(isRow);
		return value.filter(isRow);
	}
	if (value !== null && typeof value === 'object' && 'rows' in value) {
		const rows = value.rows;
		return Array.isArray(rows) ? rows.filter(isRow) : [];
	}
	return [];
}

async function execute(db: AuditLogDb, query: SQL): Promise<Row[]> {
	const result = (await db.execute(query)) as unknown;
	return rowsOf(result);
}

function text(value: unknown): string {
	return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
	return value === null || value === undefined ? null : String(value);
}

function numberValue(value: unknown): number {
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : 0;
}

function optionalNumber(value: unknown): number | null {
	if (value === null || value === undefined || value === '') return null;
	const number = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

/**
 * Parse one stored JSON field independently. Invalid text stays the raw stored
 * string so one malformed field never fails the whole page.
 */
function parseStoredJson(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function escapeLike(value: string): string {
	return value.replace(/[!%_]/g, (char) => `!${char}`);
}

function nextCalendarDate(date: string): string {
	const [year, month, day] = date.split('-').map(Number);
	const next = new Date(Date.UTC(2000, 0, 1));
	next.setUTCFullYear(year, month - 1, day + 1);
	return [
		String(next.getUTCFullYear()).padStart(4, '0'),
		String(next.getUTCMonth() + 1).padStart(2, '0'),
		String(next.getUTCDate()).padStart(2, '0'),
	].join('-');
}

/**
 * Eligible `user_activity_logs` rows.
 *
 * `track-activity` accepts any signed-in user and any action type. It spreads
 * the client `details` and then always stamps a top-level `referer` key, so
 * client telemetry is exactly the rows whose `details` JSON has a top-level
 * `referer` path. Excluding those rows stops a user posting forged audit
 * entries (for example a fake `create` or `delete`). No server `logActivity`
 * caller writes a top-level `referer` key, so real server-recorded business
 * changes and sign-ins stay visible; rows with NULL `details` stay eligible.
 *
 * The action-type condition stays directly on the indexed column, and the
 * payroll-prefixed resource exclusion keeps NULL resource types visible while
 * escaping the LIKE underscore.
 */
function activityBaseConditions(allowPayroll: boolean): SQL[] {
	const auditedActions = sql.join(
		AUDITED_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
		sql`, `
	);
	const conditions: SQL[] = [
		sql`ual.action_type IN (${auditedActions})`,
		sql`(ual.details IS NULL OR JSON_CONTAINS_PATH(ual.details, 'one', '$.referer') = 0)`,
	];
	if (!allowPayroll) {
		conditions.push(
			sql`(ual.resource_type IS NULL OR ual.resource_type NOT LIKE 'payroll!_%' ESCAPE '!')`
		);
	}
	return conditions;
}

function baseConditions(source: AuditSource, allowPayroll: boolean): SQL[] {
	return source === 'activity' ? activityBaseConditions(allowPayroll) : [];
}

function filterConditions(
	source: AuditSource,
	filters: AuditLogFilters
): SQL[] {
	const spec = SOURCE_SPECS[source];
	const conditions: SQL[] = [];
	if (filters.userId !== undefined) {
		conditions.push(sql`${spec.actorId} = ${filters.userId}`);
	}
	if (filters.action !== undefined) {
		conditions.push(sql`${spec.action} = ${filters.action}`);
	}
	if (filters.resource !== undefined) {
		conditions.push(sql`${spec.resource} = ${filters.resource}`);
	}
	if (filters.startDate !== undefined) {
		conditions.push(
			sql`${spec.occurredAt} >= ${`${filters.startDate} 00:00:00`}`
		);
	}
	if (filters.endDate !== undefined) {
		conditions.push(
			sql`${spec.occurredAt} < ${`${nextCalendarDate(filters.endDate)} 00:00:00`}`
		);
	}
	if (filters.search !== undefined && filters.search !== '') {
		const pattern = `%${escapeLike(filters.search)}%`;
		if (source === 'access') {
			conditions.push(sql`al.username LIKE ${pattern} ESCAPE '!'`);
		} else {
			conditions.push(
				sql`(u.full_name LIKE ${pattern} ESCAPE '!' OR u.username LIKE ${pattern} ESCAPE '!')`
			);
		}
	}
	return conditions;
}

function whereClause(conditions: SQL[]): SQL {
	return conditions.length === 0
		? sql``
		: sql` WHERE ${sql.join(conditions, sql` AND `)}`;
}

function needsActorJoin(
	source: AuditSource,
	filters: AuditLogFilters
): boolean {
	return (
		source !== 'access' && filters.search !== undefined && filters.search !== ''
	);
}

function fromClause(source: AuditSource, withActorJoin: boolean): SQL {
	const spec = SOURCE_SPECS[source];
	if (!withActorJoin || source === 'access') return spec.table;
	return sql`${spec.table} LEFT JOIN users u ON u.id = ${spec.actorId}`;
}

function sourceFromWhere(
	source: AuditSource,
	filters: AuditLogFilters,
	allowPayroll: boolean
): { from: SQL; where: SQL } {
	return {
		from: fromClause(source, needsActorJoin(source, filters)),
		where: whereClause([
			...baseConditions(source, allowPayroll),
			...filterConditions(source, filters),
		]),
	};
}

async function countSource(
	db: AuditLogDb,
	source: AuditSource,
	filters: AuditLogFilters,
	allowPayroll: boolean
): Promise<number> {
	const { from, where } = sourceFromWhere(source, filters, allowPayroll);
	const rows = await execute(
		db,
		sql`SELECT COUNT(*) AS total FROM ${from}${where}`
	);
	const total = Number(rows[0]?.total);
	return Number.isFinite(total) && total > 0 ? total : 0;
}

function branchQuery(
	source: AuditSource,
	filters: AuditLogFilters,
	allowPayroll: boolean,
	candidateLimit: number
): SQL {
	const spec = SOURCE_SPECS[source];
	const { from, where } = sourceFromWhere(source, filters, allowPayroll);
	return sql`(
		SELECT CAST(${spec.code} AS UNSIGNED) AS source_code,
		       ${spec.id} AS id,
		       ${spec.occurredAt} AS occurred_at
		FROM ${from}${where}
		ORDER BY ${spec.occurredAt} DESC, ${spec.id} DESC
		LIMIT ${candidateLimit}
	)`;
}

function sourceFromCode(code: number): AuditSource | null {
	switch (code) {
		case 0:
			return 'access';
		case 1:
			return 'payroll';
		case 2:
			return 'activity';
		default:
			return null;
	}
}

interface MergedKey {
	source: AuditSource;
	id: number;
}

async function loadMergedKeys(
	db: AuditLogDb,
	sources: readonly AuditSource[],
	filters: AuditLogFilters,
	allowPayroll: boolean,
	limit: number,
	offset: number
): Promise<MergedKey[]> {
	if (sources.length === 0) return [];
	const candidateLimit = offset + limit;
	const branches = sources.map((source) =>
		branchQuery(source, filters, allowPayroll, candidateLimit)
	);
	const rows = await execute(
		db,
		sql`
			SELECT source_code, id, occurred_at
			FROM (${sql.join(branches, sql` UNION ALL `)}) AS merged
			ORDER BY occurred_at DESC, source_code ASC, id DESC
			LIMIT ${limit} OFFSET ${offset}
		`
	);
	const keys: MergedKey[] = [];
	for (const row of rows) {
		const source = sourceFromCode(Number(row.source_code));
		const id = optionalNumber(row.id);
		if (source !== null && id !== null && Number.isInteger(id)) {
			keys.push({ source, id });
		}
	}
	return keys;
}

async function loadSourceRows(
	db: AuditLogDb,
	source: AuditSource,
	ids: readonly number[]
): Promise<Row[]> {
	if (ids.length === 0) return [];
	const idList = sql.join(
		ids.map((id) => sql`${id}`),
		sql`, `
	);
	switch (source) {
		case 'access':
			return execute(
				db,
				sql`
					SELECT al.id, al.user_id, al.username, al.action, al.resource,
					       al.resource_id, al.old_value, al.new_value,
					       NULL AS description, NULL AS status,
					       al.ip_address, al.user_agent, al.created_at
					FROM audit_logs al
					WHERE al.id IN (${idList})
				`
			);
		case 'payroll':
			return execute(
				db,
				sql`
					SELECT pal.id,
					       pal.performed_by AS user_id,
					       COALESCE(NULLIF(u.full_name, ''), u.username) AS username,
					       pal.action,
					       pal.entity_type AS resource,
					       pal.entity_id AS resource_id,
					       pal.old_values AS old_value,
					       pal.new_values AS new_value,
					       pal.remarks AS remarks,
					       pal.month AS month,
					       pal.year AS year,
					       NULL AS ip_address,
					       NULL AS user_agent,
					       pal.performed_at AS created_at
					FROM payroll_audit_logs pal
					LEFT JOIN users u ON u.id = pal.performed_by
					WHERE pal.id IN (${idList})
				`
			);
		case 'activity':
			return execute(
				db,
				sql`
					SELECT ual.id,
					       ual.user_id,
					       COALESCE(NULLIF(u.full_name, ''), u.username) AS username,
					       ual.action_type AS action,
					       ual.resource_type AS resource,
					       ual.resource_id,
					       NULL AS old_value,
					       ual.details AS new_value,
					       ual.description,
					       ual.status,
					       ual.ip_address,
					       ual.user_agent,
					       ual.created_at
					FROM user_activity_logs ual
					LEFT JOIN users u ON u.id = ual.user_id
					WHERE ual.id IN (${idList})
				`
			);
	}
}

function payrollDescription(row: Row): string | null {
	const remarks = optionalText(row.remarks);
	if (remarks !== null && remarks.trim() !== '') return remarks;
	const month = optionalNumber(row.month);
	const year = optionalNumber(row.year);
	if (year !== null && month !== null) {
		return `${year}-${String(month).padStart(2, '0')}`;
	}
	if (year !== null) return String(year);
	if (month !== null) return String(month);
	return null;
}

function timestampText(value: unknown): string {
	// The shared mysql2 pool sets dateStrings: true, so timestamps arrive as
	// server-timezone strings. Pass them through without a JS timezone shift.
	return typeof value === 'string' ? value : text(value);
}

function toEntry(source: AuditSource, row: Row): AuditLogEntry {
	const id = numberValue(row.id);
	return {
		key: `${source}:${id}`,
		source,
		id,
		user_id: numberValue(row.user_id),
		username: optionalText(row.username),
		action: text(row.action),
		resource: optionalText(row.resource),
		resource_id: optionalNumber(row.resource_id),
		old_value: parseStoredJson(row.old_value),
		new_value: parseStoredJson(row.new_value),
		description:
			source === 'payroll'
				? payrollDescription(row)
				: source === 'activity'
					? optionalText(row.description)
					: null,
		status: source === 'activity' ? optionalText(row.status) : null,
		ip_address: optionalText(row.ip_address),
		user_agent: optionalText(row.user_agent),
		created_at: timestampText(row.created_at),
	};
}

async function loadEntriesInOrder(
	db: AuditLogDb,
	merged: readonly MergedKey[]
): Promise<AuditLogEntry[]> {
	const idsBySource = new Map<AuditSource, number[]>();
	for (const item of merged) {
		const ids = idsBySource.get(item.source) ?? [];
		ids.push(item.id);
		idsBySource.set(item.source, ids);
	}
	const byKey = new Map<string, AuditLogEntry>();
	for (const source of AUDIT_SOURCES) {
		const ids = idsBySource.get(source);
		if (!ids || ids.length === 0) continue;
		const rows = await loadSourceRows(db, source, Array.from(new Set(ids)));
		for (const row of rows) {
			const entry = toEntry(source, row);
			byKey.set(entry.key, entry);
		}
	}
	const entries: AuditLogEntry[] = [];
	for (const item of merged) {
		const entry = byKey.get(`${item.source}:${item.id}`);
		if (entry) entries.push(entry);
	}
	return entries;
}

async function loadResourceKeys(
	db: AuditLogDb,
	permittedSources: readonly AuditSource[],
	allowPayroll: boolean
): Promise<string[]> {
	const keys = new Set<string>();
	for (const source of permittedSources) {
		let rows: Row[];
		if (source === 'access') {
			rows = await execute(
				db,
				sql`
					SELECT DISTINCT resource
					FROM audit_logs
					WHERE resource IS NOT NULL AND resource <> ''
				`
			);
		} else if (source === 'payroll') {
			rows = await execute(
				db,
				sql`
					SELECT DISTINCT entity_type AS resource
					FROM payroll_audit_logs
					WHERE entity_type IS NOT NULL AND entity_type <> ''
				`
			);
		} else {
			const conditions = [
				...activityBaseConditions(allowPayroll),
				sql`ual.resource_type IS NOT NULL`,
				sql`ual.resource_type <> ''`,
			];
			rows = await execute(
				db,
				sql`
					SELECT DISTINCT ual.resource_type AS resource
					FROM user_activity_logs ual${whereClause(conditions)}
				`
			);
		}
		for (const row of rows) {
			const resource = optionalText(row.resource);
			if (resource) keys.add(resource);
		}
	}
	return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function queryAuditLogs(
	db: AuditLogDb,
	request: AuditLogQuery,
	permittedSources: readonly AuditSource[]
): Promise<AuditLogPage> {
	const permitted = new Set(permittedSources);
	const allowPayroll = permitted.has('payroll');
	const sourceFilter = request.source;
	const selected: AuditSource[] = sourceFilter
		? permitted.has(sourceFilter)
			? [sourceFilter]
			: []
		: AUDIT_SOURCES.filter((source) => permitted.has(source));
	const filters: AuditLogFilters = {
		action: request.action,
		resource: request.resource,
		userId: request.userId,
		startDate: request.startDate,
		endDate: request.endDate,
		search: request.search,
	};

	let total = 0;
	for (const source of selected) {
		total += await countSource(db, source, filters, allowPayroll);
	}

	const offset = (request.page - 1) * request.limit;
	let entries: AuditLogEntry[] = [];
	if (total > 0 && offset < total) {
		const merged = await loadMergedKeys(
			db,
			selected,
			filters,
			allowPayroll,
			request.limit,
			offset
		);
		entries = await loadEntriesInOrder(db, merged);
	}

	const resources = await loadResourceKeys(db, permittedSources, allowPayroll);

	return { entries, total, resources };
}
