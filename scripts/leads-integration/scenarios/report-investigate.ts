import { strict as assert } from 'node:assert';
import { z } from 'zod';
import type { ScenarioContext } from '../client.ts';

const list = z.object({
	rows: z.array(
		z
			.object({
				id: z.number(),
				lead_id: z.number(),
				reopened_at: z.string().nullable().optional(),
				signals: z.array(z.string()).optional(),
			})
			.passthrough()
	),
	has_more: z.boolean(),
});

export async function leadAuditInvestigateScenario(context: ScenarioContext) {
	const marker = `${context.runTag}-Investigate`;
	const token = context.reportReader.sessionToken;
	const path = '/api/reports/lead-audit/investigate';
	const params = new URLSearchParams({
		from_date: '2026-05-01',
		to_date: '2026-05-31',
		search: marker,
	});
	const seed = async (name: string, stage: string) => {
		const id = await context.reader.seedReportLead({
			companyName: `${marker} ${name}`,
			recordedAt: '2026-04-01 09:00:00',
			stage,
		});
		context.trackLead(id);
		return id;
	};
	const closed = await seed('Closed twice', 'Disqualified');
	const unknown = await seed('Unknown closure date', 'Disqualified');
	const open = await seed('Open with multiple flags', 'New');
	const stage = async (from: string, to: string, at: string, reason: string) =>
		(
			await context.reader.fixtureWrite(
				`INSERT INTO lead_stage_history
			 (lead_id, from_stage, to_stage, change_source, reason, actor_user_id, recorded_at)
			 VALUES (?, ?, ?, 'explicit', ?, ?, ?)`,
				[closed, from, to, reason, context.creator.id, at]
			)
		).insertId;
	const first = await stage(
		'Attempting Contact',
		'Disqualified',
		'2026-05-01 09:00:00',
		'Outside service area'
	);
	await stage(
		'Disqualified',
		'Attempting Contact',
		'2026-05-10 09:00:00',
		'New enquiry details'
	);
	const second = await stage(
		'Attempting Contact',
		'Disqualified',
		'2026-05-31 23:59:59',
		'Scope still not supported'
	);
	await stage(
		'Attempting Contact',
		'Disqualified',
		'2026-06-01 00:00:00',
		'Outside period'
	);
	for (const [time, outcome] of [
		['2026-04-01 10:00:00', 'No Answer'],
		['2026-05-15 09:00:00', 'Connected'],
	]) {
		await context.reader.fixtureWrite(
			`INSERT INTO lead_activities (lead_id, activity_type, status, call_outcome, occurred_at, recorded_at)
			 VALUES (?, 'Call', 'Completed', ?, ?, ?)`,
			[closed, outcome, time, time]
		);
	}
	for (const day of ['2026-04-02', '2026-04-03']) {
		await context.reader.fixtureWrite(
			`INSERT INTO lead_activities (lead_id, activity_type, status, scheduled_for)
			 VALUES (?, 'Call', 'Scheduled', ?)`,
			[open, day]
		);
	}
	assert.equal((await context.http.get(`${path}?${params}`)).status, 401);
	for (const denied of [
		context.reportOnly.sessionToken,
		context.creator.sessionToken,
	]) {
		assert.equal(
			(await context.http.get(`${path}?${params}`, denied)).status,
			403
		);
	}
	const read = async (extra = '') => {
		const response = await context.http.get(`${path}?${params}${extra}`, token);
		assert.equal(response.status, 200, response.text);
		return z
			.object({ success: z.literal(true), data: z.unknown() })
			.parse(response.json()).data;
	};
	const decisions = list.parse(await read('&limit=1'));
	assert.deepEqual(
		decisions.rows.map((row) => row.id),
		[second]
	);
	assert.equal(decisions.has_more, true);
	const earlier = list.parse(await read('&limit=1&page=2'));
	assert.deepEqual(
		earlier.rows.map((row) => row.id),
		[first]
	);
	assert.equal(earlier.rows[0].lead_id, closed);
	assert.equal(earlier.rows[0].reopened_at, '2026-05-10 09:00:00');
	assert.equal(
		earlier.rows[0].reason,
		undefined,
		'narrative is fetched only on expansion'
	);
	assert.equal(earlier.has_more, false);
	const detail = z
		.object({
			decision: z.object({ reason: z.string(), actor: z.string() }),
			outreach_count: z.number(),
			last_contact_at: z.string().nullable(),
			first_outreach_seconds: z.number(),
		})
		.parse(await read(`&case_id=${first}`));
	assert.equal(detail.decision.reason, 'Outside service area');
	assert.ok(detail.decision.actor);
	assert.equal(detail.outreach_count, 1);
	assert.equal(
		detail.last_contact_at,
		null,
		'later contact cannot explain the first decision'
	);
	assert.equal(detail.first_outreach_seconds, 3600);
	const risks = list.parse(await read('&mode=open'));
	assert.deepEqual(
		risks.rows.map((row) => [row.id, row.signals]),
		[[open, ['overdue', 'untouched', 'unassigned']]]
	);
	const coverage = await context.http.get(
		`/api/reports/lead-audit?${params}&view=coverage`,
		token
	);
	assert.equal(coverage.status, 200, coverage.text);
	const stats = z
		.object({
			data: z.object({
				coverage: z.object({
					stats: z.array(
						z.object({ code: z.string(), count: z.number().nullable() })
					),
				}),
			}),
		})
		.parse(coverage.json());
	assert.equal(
		stats.data.coverage.stats.find(
			(stat) => stat.code === 'undated_disqualification'
		)?.count,
		1
	);
	assert.equal(
		risks.rows.some((row) => row.id === unknown),
		false
	);
}
