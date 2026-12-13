import { describe, it, expect } from 'vitest';
import { capProjectDays, timesheetHourRows } from '@/lib/timesheet-cap';

it('counts overtime once in daily and monthly totals, including overtime-only dates', () => {
	const rows = timesheetHourRows({
		daily: { '2044-04-01': 8, '2044-04-02': 8 },
		overtime_daily: { '2044-04-01': 2, '2044-04-03': 0.5 },
		normal: 16,
		overtime: 2.5,
		total: 18.5,
	});
	expect(rows.map((row) => row.daily('2044-04-01'))).toEqual([8, 2, 10]);
	expect(rows.map((row) => row.total)).toEqual([16, 2.5, 18.5]);
	expect(rows[2].daily('2044-04-02')).toBe(8);
	expect(rows[2].daily('2044-04-03')).toBe(0.5);
	expect(rows[2].daily('2044-04-04')).toBe(0);
});

function project(days: Record<string, number>) {
	const total_hours = Object.values(days).reduce((a, b) => a + b, 0);
	return { days, total_hours };
}

describe('capProjectDays', () => {
	it('passes hours through when daily totals are within the standard day', () => {
		const projects = [
			project({ '2026-04-01': 4, '2026-04-02': 1 / 60 }),
			project({ '2026-04-01': 4 }),
		];
		const capped = capProjectDays(projects);
		expect(capped).toEqual(projects);
		expect(capped[0].total_hours * 3600).toBe(4 * 3600 + 60);
	});

	it('caps a single project day to 8 hours', () => {
		const projects = [project({ '2026-04-01': 10 })];
		const capped = capProjectDays(projects);
		expect(capped[0].days).toEqual({ '2026-04-01': 8 });
		expect(capped[0].total_hours).toBe(8);
	});

	it('distributes the daily cap proportionally across projects', () => {
		const projects = [
			project({ '2026-04-01': 6 }),
			project({ '2026-04-01': 7 }),
		];
		const capped = capProjectDays(projects);
		// 13h logged → 8h normal, split 6:7
		expect(capped[0].days['2026-04-01']).toBeCloseTo(48 / 13, 10);
		expect(capped[1].days['2026-04-01']).toBeCloseTo(56 / 13, 10);
		const dailySum =
			capped[0].days['2026-04-01'] + capped[1].days['2026-04-01'];
		expect(dailySum).toBe(8);
		expect(capped[0].total_hours).toBeCloseTo(48 / 13, 10);
		expect(capped[1].total_hours).toBeCloseTo(56 / 13, 10);
	});

	it('caps per day independently', () => {
		const projects = [project({ '2026-04-01': 10, '2026-04-02': 5 })];
		const capped = capProjectDays(projects);
		expect(capped[0].days).toEqual({ '2026-04-01': 8, '2026-04-02': 5 });
		expect(capped[0].total_hours).toBe(13);
	});

	it('respects a custom standard working day', () => {
		const projects = [project({ '2026-04-01': 10 })];
		const capped = capProjectDays(projects, 9);
		expect(capped[0].days).toEqual({ '2026-04-01': 9 });
	});

	it('falls back to 8 hours for a zero or missing standard day', () => {
		const projects = [project({ '2026-04-01': 10 })];
		expect(capProjectDays(projects, 0)[0].days).toEqual({
			'2026-04-01': 8,
		});
		expect(capProjectDays(projects, undefined)[0].days).toEqual({
			'2026-04-01': 8,
		});
	});

	it('is a no-op for empty input or zero-hour days', () => {
		expect(capProjectDays([])).toEqual([]);
		const projects = [project({ '2026-04-01': 0 })];
		expect(capProjectDays(projects)).toEqual(projects);
	});
});
