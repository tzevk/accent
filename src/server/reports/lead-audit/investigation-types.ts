export type InvestigationMode = 'decisions' | 'open';
export type InvestigationSignal =
	| 'overdue'
	| 'no_next_action'
	| 'untouched'
	| 'unassigned';

export type InvestigationCase = {
	id: number;
	lead_id: number;
	reference: string | null;
	company: string;
	stage: string | null;
} & (
	| { kind: 'decision'; decided_at: string; reopened_at: string | null }
	| { kind: 'open'; signals: InvestigationSignal[] }
);

export interface InvestigationList {
	rows: InvestigationCase[];
	page: number;
	has_more: boolean;
	observed_at: string;
	time_zone: string;
}

export interface InvestigationDetail {
	decision: {
		reason: string | null;
		actor: string | null;
		from_stage: string | null;
		decided_at: string;
		reopened_at: string | null;
	} | null;
	outreach_count: number;
	undated_outreach: number;
	last_contact_at: string | null;
	first_outreach_seconds: number | null;
	events: Array<{
		kind: 'outreach' | 'stage';
		id: number;
		at: string;
		label: string;
		outcome: string | null;
	}>;
}
