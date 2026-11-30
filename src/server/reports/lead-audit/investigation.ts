import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { ACTIVE_LEAD_STAGES } from '@/lib/lead-stages';
import { buildQueueCondition } from '@/server/leads/queues';
import type { DbConnection } from '@/server/leads/shared';
import type {
	InvestigationCase,
	InvestigationDetail,
	InvestigationList,
	InvestigationMode,
	InvestigationSignal,
} from './investigation-types';
import { nextDay } from './period';
import { buildLeadAuditFilterCondition } from './sql';
import type {
	LeadAuditClock,
	LeadAuditFilters,
	LeadAuditPagination,
} from './types';

const risks = [
	'overdue',
	'no_next_action',
	'untouched',
	'unassigned',
] as const satisfies readonly InvestigationSignal[];
const openStages = sql.join(
	['New', ...ACTIVE_LEAD_STAGES].map((stage) => sql`${stage}`),
	sql`, `
);
const leadColumns = sql`l.id AS lead_id, l.lead_id AS reference, l.company_name AS company, l.enquiry_status AS stage`;
const reopenDate = sql`(SELECT DATE_FORMAT(MIN(r.recorded_at), '%Y-%m-%d %H:%i:%s')
	FROM lead_stage_history r
	WHERE r.lead_id = h.lead_id AND r.change_source = 'explicit'
	AND r.from_stage = 'Disqualified' AND r.to_stage = 'Attempting Contact'
	AND (r.recorded_at, r.id) > (h.recorded_at, h.id))`;

type CaseIdentity = Pick<
	InvestigationCase,
	'id' | 'lead_id' | 'reference' | 'company' | 'stage'
>;
type DecisionRow = CaseIdentity & NonNullable<InvestigationDetail['decision']>;
type OpenRow = CaseIdentity & Record<InvestigationSignal, number>;

/** Adapt the report's trusted, static predicates without interpolating their input values as SQL. */
function bindCondition(text: string, values: unknown[]): SQL {
	const [head, ...tail] = text.split('?');
	return sql.join([
		sql.raw(head),
		...tail.flatMap((part, index) => [sql`${values[index]}`, sql.raw(part)]),
	]);
}

function decisionScope(filters: LeadAuditFilters): SQL {
	return sql`h.change_source = 'explicit' AND h.to_stage = 'Disqualified'
		AND h.recorded_at >= ${`${filters.fromDate} 00:00:00`}
		AND h.recorded_at < ${`${nextDay(filters.toDate)} 00:00:00`}`;
}

function openCases(base: SQL): SQL {
	const flags = risks.map((risk) => {
		const { clause, params } = buildQueueCondition(risk, null);
		return sql`(${bindCondition(clause, params)}) AS ${sql.identifier(risk)}`;
	});
	return sql`SELECT * FROM (
		SELECT l.id, ${leadColumns}, ${sql.join(flags, sql`, `)}
		FROM leads l WHERE ${base} AND l.enquiry_status IN (${openStages})
	) scoped WHERE overdue OR no_next_action OR untouched OR unassigned`;
}

async function selectRows<T>(db: DbConnection, statement: SQL): Promise<T[]> {
	const [rows] = await drizzle({ client: db as PoolConnection }).execute(
		statement
	);
	return rows as T[];
}

export async function readInvestigationList(
	db: DbConnection,
	filters: LeadAuditFilters,
	clock: LeadAuditClock,
	mode: InvestigationMode,
	{ page, limit }: LeadAuditPagination
): Promise<InvestigationList> {
	const { sql: condition, params } = buildLeadAuditFilterCondition(filters);
	const base = bindCondition(condition, params);
	const window = sql`LIMIT ${limit + 1} OFFSET ${(page - 1) * limit}`;
	const rows: InvestigationCase[] =
		mode === 'decisions'
			? (
					await selectRows<
						Omit<DecisionRow, 'reason' | 'actor' | 'from_stage'>
					>(
						db,
						sql`
			SELECT h.id, ${leadColumns}, DATE_FORMAT(h.recorded_at, '%Y-%m-%d %H:%i:%s') AS decided_at, ${reopenDate} AS reopened_at
			FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id
			WHERE ${base} AND ${decisionScope(filters)}
			ORDER BY h.recorded_at DESC, h.id DESC ${window}
		`
					)
				).map((row) => ({ kind: 'decision', ...row }))
			: (
					await selectRows<OpenRow>(
						db,
						sql`${openCases(base)} ORDER BY overdue DESC, id DESC ${window}`
					)
				).map(({ id, lead_id, reference, company, stage, ...flags }) => ({
					kind: 'open',
					id,
					lead_id,
					reference,
					company,
					stage,
					signals: risks.filter((risk) => flags[risk] === 1),
				}));
	const hasMore = rows.length > limit;
	if (hasMore) rows.pop();
	return {
		rows,
		has_more: hasMore,
		page,
		observed_at: clock.generatedAt,
		time_zone: clock.timeZone.label,
	};
}

export async function readInvestigationDetail(
	db: DbConnection,
	filters: LeadAuditFilters,
	clock: LeadAuditClock,
	mode: InvestigationMode,
	id: number
): Promise<InvestigationDetail | null> {
	const { sql: condition, params } = buildLeadAuditFilterCondition(filters);
	const base = bindCondition(condition, params);
	let leadId: number;
	let decision: InvestigationDetail['decision'] = null;
	if (mode === 'decisions') {
		const [row] = await selectRows<DecisionRow>(
			db,
			sql`
			SELECT h.lead_id, h.reason, h.from_stage, NULLIF(TRIM(u.full_name), '') AS actor,
				DATE_FORMAT(h.recorded_at, '%Y-%m-%d %H:%i:%s') AS decided_at, ${reopenDate} AS reopened_at
			FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id
			LEFT JOIN users u ON u.id = h.actor_user_id
			WHERE h.id = ${id} AND ${base} AND ${decisionScope(filters)}
		`
		);
		if (!row) return null;
		leadId = row.lead_id;
		decision = {
			reason: row.reason,
			actor: row.actor,
			from_stage: row.from_stage,
			decided_at: row.decided_at,
			reopened_at: row.reopened_at,
		};
	} else {
		const [row] = await selectRows<OpenRow>(
			db,
			openCases(sql`${base} AND l.id = ${id}`)
		);
		if (!row) return null;
		leadId = row.lead_id;
	}

	// History has second precision. Occurrence in the same second is not proof
	// of work before this decision; stage history can additionally use its IDs.
	const cutoff = decision?.decided_at ?? clock.generatedAt;
	const datedBefore = decision
		? sql`a.occurred_at < ${cutoff}`
		: sql`a.occurred_at <= ${cutoff}`;
	const undated = sql`a.id IS NOT NULL AND a.occurred_at IS NULL AND (a.recorded_at IS NULL OR a.recorded_at <= ${cutoff})`;
	const outreach = sql`a.lead_id = ${leadId} AND a.status = 'Completed'
		AND a.activity_type IN ('Call', 'Email', 'Meeting') AND (a.isDelete = 0 OR a.isDelete IS NULL)`;
	const contact = sql`((a.activity_type = 'Call' AND a.call_outcome = 'Connected') OR
		(a.activity_type = 'Email' AND a.reply_confirmed = 1))`;
	const stageBefore = decision
		? sql`(s.recorded_at, s.id) < (${cutoff}, ${id})`
		: sql`s.recorded_at <= ${cutoff}`;
	const [[facts], events] = await Promise.all([
		selectRows<
			Pick<
				InvestigationDetail,
				| 'outreach_count'
				| 'undated_outreach'
				| 'last_contact_at'
				| 'first_outreach_seconds'
			>
		>(
			db,
			sql`
			SELECT COUNT(CASE WHEN ${datedBefore} THEN 1 END) AS outreach_count,
				COUNT(CASE WHEN ${undated} THEN 1 END) AS undated_outreach,
				DATE_FORMAT(MAX(CASE WHEN ${datedBefore} AND ${contact} THEN a.occurred_at END), '%Y-%m-%d %H:%i:%s') AS last_contact_at,
				TIMESTAMPDIFF(SECOND, l.created_at, MIN(CASE WHEN ${datedBefore} THEN a.occurred_at END)) AS first_outreach_seconds
			FROM leads l LEFT JOIN lead_activities a ON ${outreach}
			WHERE l.id = ${leadId} GROUP BY l.id, l.created_at
		`
		),
		selectRows<InvestigationDetail['events'][number]>(
			db,
			sql`
			SELECT 'outreach' AS kind, a.id, DATE_FORMAT(a.occurred_at, '%Y-%m-%d %H:%i:%s') AS at, a.activity_type AS label,
				CASE WHEN a.activity_type = 'Call' THEN a.call_outcome
					WHEN a.activity_type = 'Email' AND a.reply_confirmed = 1 THEN 'Reply confirmed'
					WHEN a.activity_type = 'Email' AND a.reply_confirmed = 0 THEN 'No reply confirmed' END AS outcome
			FROM lead_activities a WHERE ${outreach} AND ${datedBefore}
			UNION ALL
			SELECT 'stage', s.id, DATE_FORMAT(s.recorded_at, '%Y-%m-%d %H:%i:%s'), s.to_stage, NULL
			FROM lead_stage_history s WHERE s.lead_id = ${leadId} AND ${stageBefore}
			ORDER BY at DESC, kind, id DESC LIMIT 6
		`
		),
	]);
	const unknownOutreach = Number(facts.undated_outreach);
	const seconds =
		facts.first_outreach_seconds === null
			? null
			: Number(facts.first_outreach_seconds);
	return {
		decision,
		events,
		outreach_count: Number(facts.outreach_count),
		undated_outreach: unknownOutreach,
		last_contact_at: facts.last_contact_at,
		first_outreach_seconds:
			!unknownOutreach && seconds !== null && seconds >= 0 ? seconds : null,
	};
}
