import { describe, expect, it } from 'vitest';
import type { WorkPeriodStoreDb } from '@/server/work-periods/store';
import { hoursFromEvidence, readTimesheetEvidence } from './evidence';

function fakeDb(rows: unknown[]): WorkPeriodStoreDb {
	return { execute: async () => [rows, []] } as unknown as WorkPeriodStoreDb;
}

const june30NightIst = Date.parse('2024-06-30T23:00:00+05:30');
const july1NightIst = Date.parse('2024-07-01T01:00:00+05:30');

describe('readTimesheetEvidence', () => {
	it('clips a Work Period at the IST month boundary and keeps only in-month legacy entries', async () => {
		const db = fakeDb([
			{
				source: 'work_period',
				id: 'wp-1',
				assignment_id: 'a-1',
				start_ms: june30NightIst,
				end_ms: july1NightIst,
				daily_entries: null,
			},
			{
				source: 'legacy',
				id: null,
				assignment_id: 'a-2',
				start_ms: null,
				end_ms: null,
				daily_entries: JSON.stringify([
					{ date: '2024-06-15', hours: 99 },
					{ date: '2024-07-02T10:00:00', hours: '1.5' },
					{ date: '2024-08-99', hours: 'bad' },
				]),
			},
		]);

		const evidence = await readTimesheetEvidence(db, {
			employeeId: 42,
			month: '2024-07',
		});

		// One clipped hour in July plus 1.5 legacy hours.
		expect(evidence.payable_hours).toBe('2.500000000');
		const payload = JSON.parse(evidence.payload) as {
			legacy_entries: unknown[];
			work_periods: unknown[];
		};
		expect(payload.work_periods).toHaveLength(1);
		expect(payload.legacy_entries).toEqual([
			{ assignment_id: 'a-2', date: '2024-07-02', hours: '1.5' },
		]);
	});

	it('records an explicit zero when the month has no work evidence', async () => {
		const evidence = await readTimesheetEvidence(fakeDb([]), {
			employeeId: 42,
			month: '2024-07',
		});

		expect(evidence.payable_hours).toBe('0.000000000');
		expect(evidence.revision).toMatch(/^[a-f0-9]{64}$/);
	});
});

describe('hoursFromEvidence', () => {
	it('refuses stored evidence whose legacy entry falls outside the submitted month', () => {
		expect(() =>
			hoursFromEvidence({
				employee_id: 42,
				month: '2024-07',
				work_periods: [],
				legacy_entries: [
					{ assignment_id: 'a-1', date: '2024-08-01', hours: '1' },
				],
			})
		).toThrow('outside the submitted month');
	});
});
