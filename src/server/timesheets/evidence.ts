import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { add, div, R } from '@/lib/money';
import { parseIstLocal } from '@/lib/work-periods';
import type { WorkPeriodStoreDb } from '@/server/work-periods/store';

export const timesheetMonth = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/);
export const evidenceRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const recordedHours = z.string().regex(/^\d{1,7}\.\d{9}$/);

const legacyHours = z
	.union([
		z.number().nonnegative(),
		z
			.string()
			.trim()
			.regex(/^\d+(?:\.\d+)?$/),
	])
	.transform(String);
const legacyDate = z
	.string()
	.refine((date) => parseIstLocal(`${date}T00:00`) !== null);
const intervalFields = {
	id: z.string().min(1),
	assignment_id: z.string().min(1),
	start_ms: z
		.union([z.number(), z.string().regex(/^-?\d+$/)])
		.transform(Number)
		.pipe(z.number().int()),
	end_ms: z
		.union([z.number(), z.string().regex(/^-?\d+$/)])
		.transform(Number)
		.pipe(z.number().int()),
};
const interval = z
	.object(intervalFields)
	.refine(({ start_ms, end_ms }) => end_ms > start_ms);

const sourceRow = z.discriminatedUnion('source', [
	z.object({ source: z.literal('work_period'), ...intervalFields }),
	z.object({
		source: z.literal('legacy'),
		assignment_id: z.string().min(1),
		daily_entries: z.string(),
	}),
]);
const rawLegacyEntry = z.object({ date: z.string(), hours: z.unknown() });
export const timesheetEvidence = z
	.object({
		employee_id: z.number().int().positive(),
		month: timesheetMonth,
		work_periods: z.array(interval),
		legacy_entries: z.array(
			z.object({
				assignment_id: z.string().min(1),
				date: legacyDate,
				hours: legacyHours,
			})
		),
	})
	.strict();
type TimesheetEvidence = z.infer<typeof timesheetEvidence>;

function monthInterval(month: string) {
	timesheetMonth.parse(month);
	const [year, ordinal] = month.split('-').map(Number);
	const next =
		ordinal === 12
			? `${year + 1}-01`
			: `${year}-${String(ordinal + 1).padStart(2, '0')}`;
	const start = parseIstLocal(`${month}-01T00:00`);
	const end = parseIstLocal(`${next}-01T00:00`);
	if (start === null || end === null)
		throw new RangeError('Invalid Timesheet month');
	return { start, end };
}

export function hoursFromEvidence(evidence: TimesheetEvidence): string {
	const { start, end } = monthInterval(evidence.month);
	let elapsedMs = 0;
	for (const period of evidence.work_periods) {
		const overlap =
			Math.min(end, period.end_ms) - Math.max(start, period.start_ms);
		if (overlap <= 0)
			throw new Error('Work Period is outside the submitted month');
		elapsedMs += overlap;
	}
	let hours = div(elapsedMs, 3_600_000);
	for (const entry of evidence.legacy_entries) {
		if (!entry.date.startsWith(`${evidence.month}-`)) {
			throw new Error('Daily Activity Entry is outside the submitted month');
		}
		hours = add(hours, R(entry.hours));
	}
	return recordedHours.parse(hours.toFixed(9));
}

export function hashEvidence(payload: string): string {
	return createHash('sha256').update(payload).digest('hex');
}

/** Read both time sources in one database snapshot. Never read the grid's projection. */
export async function readTimesheetEvidence(
	db: WorkPeriodStoreDb,
	{ employeeId, month }: { employeeId: number; month: string }
) {
	const { start, end } = monthInterval(month);
	const [rows] = await db.execute(sql`
		SELECT 'work_period' AS source, wp.assignment_id, wp.id,
		       wp.start_ms, wp.end_ms, NULL AS daily_entries
		FROM work_periods wp
		JOIN user_activity_assignments a
		  ON a.id = wp.assignment_id AND a.status <> 'Cancelled'
		WHERE wp.employee_id = ${employeeId} AND wp.start_ms < ${end} AND wp.end_ms > ${start}
		UNION ALL
		SELECT 'legacy', a.id, NULL, NULL, NULL, a.daily_entries
		FROM user_activity_assignments a
		LEFT JOIN users u ON u.id = a.user_id AND u.isDelete = 0
		WHERE a.status <> 'Cancelled' AND a.daily_entries IS NOT NULL
		  AND (a.employee_id = ${employeeId} OR (a.employee_id IS NULL AND u.employee_id = ${employeeId}))
		ORDER BY source, assignment_id, id
	`);

	const evidence: TimesheetEvidence = {
		employee_id: employeeId,
		month,
		work_periods: [],
		legacy_entries: [],
	};
	for (const row of z.array(sourceRow).parse(rows)) {
		if (row.source === 'work_period') {
			evidence.work_periods.push(interval.parse(row));
			continue;
		}
		for (const entry of z
			.array(rawLegacyEntry)
			.parse(JSON.parse(row.daily_entries))) {
			// Entries outside the submitted month never enter the evidence, so a
			// malformed historical entry cannot block an unrelated month. An
			// in-month entry keeps the live reader's YYYY-MM-DD prefix rule and
			// is normalised to that day; an invalid in-month day fails closed.
			if (!entry.date.startsWith(`${month}-`)) continue;
			const date = legacyDate.parse(entry.date.slice(0, 10));
			evidence.legacy_entries.push({
				assignment_id: row.assignment_id,
				date,
				hours: legacyHours.parse(entry.hours),
			});
		}
	}
	const payload = JSON.stringify(evidence);
	return {
		payload,
		revision: hashEvidence(payload),
		payable_hours: hoursFromEvidence(evidence),
	};
}
