import { describe, it, expect } from 'vitest';
import {
	buildMonthGrid,
	eligibleForOverlap,
	MAX_REPORT_YEAR,
	MIN_REPORT_YEAR,
	normalizeYear,
	overlapIdentity,
	type OverlapApplication,
} from '@/app/reports/leave-overlaps/data-source';

const app = (overrides: Partial<OverlapApplication>): OverlapApplication => ({
	id: 1,
	user_id: 1,
	applicant_name: 'Test User',
	start_date: '2026-09-10',
	end_date: '2026-09-12',
	reason: 'Vacation',
	status: 'approved',
	...overrides,
});

describe('eligibleForOverlap', () => {
	it('counts pending and approved only', () => {
		expect(eligibleForOverlap('pending')).toBe(true);
		expect(eligibleForOverlap('approved')).toBe(true);
		expect(eligibleForOverlap('rejected')).toBe(false);
		expect(eligibleForOverlap('')).toBe(false);
	});
});

describe('normalizeYear', () => {
	it('clamps the report year to the fetch range', () => {
		expect(normalizeYear(1999)).toBe(MIN_REPORT_YEAR);
		expect(normalizeYear(2101)).toBe(MAX_REPORT_YEAR);
		expect(normalizeYear(2026.9)).toBe(2026);
	});

	it('falls back to the given year when the input is empty or unusable', () => {
		expect(normalizeYear(0, 2024)).toBe(2024);
		expect(normalizeYear(Number.NaN, 2024)).toBe(2024);
	});
});

describe('overlapIdentity', () => {
	it('keys linked accounts by employee id, legacy accounts by user id', () => {
		expect(overlapIdentity(app({ user_id: 7, employee_id: 42 }))).toBe(
			'employee:42'
		);
		expect(overlapIdentity(app({ user_id: 7, employee_id: null }))).toBe(
			'user:7'
		);
		expect(overlapIdentity(app({ user_id: 7 }))).toBe('user:7');
	});

	it('rejects unusable employee ids instead of matching them', () => {
		expect(overlapIdentity(app({ user_id: 7, employee_id: 0 }))).toBe('user:7');
		expect(overlapIdentity(app({ user_id: 7, employee_id: -3 }))).toBe(
			'user:7'
		);
	});
});

describe('buildMonthGrid', () => {
	it('flags days where two employees intersect and paints both cells', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-09-10',
				end_date: '2026-09-12',
			}),
			app({
				id: 2,
				user_id: 2,
				applicant_name: 'Ravi',
				start_date: '2026-09-11',
				end_date: '2026-09-15',
			}),
		]);
		// September: day 11 -> index 10, day 12 -> index 11
		expect(grid.days[10]?.overlapping).toBe(true);
		expect(grid.days[10]?.overlapCount).toBe(2);
		expect(grid.days[9]?.overlapping).toBe(false);
		const asha = grid.rows.find((r) => r.userId === 1);
		expect(asha?.identity).toBe('user:1');
		expect(asha?.employeeId).toBeNull();
		expect(asha?.cells[10]?.status).toBe('approved');
		expect(asha?.cells[10]?.overlapping).toBe(true);
	});

	it('collapses two accounts linked to the same employee', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				employee_id: 42,
				applicant_name: 'Asha',
				start_date: '2026-09-10',
				end_date: '2026-09-12',
			}),
			app({
				id: 2,
				user_id: 2,
				employee_id: 42,
				applicant_name: 'Asha',
				start_date: '2026-09-11',
				end_date: '2026-09-12',
			}),
		]);
		expect(grid.rows).toHaveLength(1);
		expect(grid.rows[0]?.identity).toBe('employee:42');
		expect(grid.rows[0]?.employeeId).toBe(42);
		expect(grid.days[10]?.overlapCount).toBe(1);
		expect(grid.days[10]?.overlapping).toBe(false);
	});

	it('keeps legacy unlinked accounts distinct for overlap counting', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				employee_id: null,
				applicant_name: 'Asha',
				start_date: '2026-09-10',
				end_date: '2026-09-12',
			}),
			app({
				id: 2,
				user_id: 2,
				employee_id: null,
				applicant_name: 'Ravi',
				start_date: '2026-09-11',
				end_date: '2026-09-12',
			}),
		]);
		expect(grid.rows.map((r) => r.identity).sort()).toEqual([
			'user:1',
			'user:2',
		]);
		expect(grid.days[10]?.overlapCount).toBe(2);
		expect(grid.days[10]?.overlapping).toBe(true);
	});

	it('uses the company weekly-off rule for the date header', () => {
		const grid = buildMonthGrid(2026, 8, []);
		// September 2026: Saturdays 5, 12, 19, 26 — only the 2nd/4th are off.
		expect(grid.days[4]?.isWeeklyOff).toBe(false);
		expect(grid.days[11]?.isWeeklyOff).toBe(true);
		expect(grid.days[18]?.isWeeklyOff).toBe(false);
		expect(grid.days[25]?.isWeeklyOff).toBe(true);
		// And every Sunday is off.
		expect(grid.days[5]?.isWeeklyOff).toBe(true);
	});

	it('ignores impossible calendar dates instead of rolling them over', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-09-31',
				end_date: '2026-09-31',
			}),
		]);
		expect(grid.rows).toHaveLength(0);
		expect(grid.days.some((d) => d.overlapping)).toBe(false);
	});

	it('ignores rejected applications entirely', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({ id: 1, user_id: 1, applicant_name: 'Asha', status: 'approved' }),
			app({ id: 2, user_id: 2, applicant_name: 'Ravi', status: 'rejected' }),
		]);
		expect(grid.days.some((d) => d.overlapping)).toBe(false);
		expect(grid.rows).toHaveLength(1);
	});

	it('clips month-spanning leaves and counts only clipped days', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-08-30',
				end_date: '2026-09-02',
			}),
		]);
		expect(grid.rows[0]?.total).toBe(2);
		expect(grid.rows[0]?.cells[0]?.status).toBe('approved');
		expect(grid.rows[0]?.cells[2]?.status).toBe(null);
	});

	it('merges one employee into a single row with joined reasons', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-09-03',
				end_date: '2026-09-04',
				reason: 'Trip',
			}),
			app({
				id: 2,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-09-20',
				end_date: '2026-09-21',
				reason: 'Fever',
				status: 'pending',
			}),
		]);
		expect(grid.rows).toHaveLength(1);
		expect(grid.rows[0]?.total).toBe(4);
		expect(grid.rows[0]?.reasons).toBe('Trip; Fever');
		expect(grid.rows[0]?.cells[2]?.status).toBe('approved');
		expect(grid.rows[0]?.cells[19]?.status).toBe('pending');
	});

	it('omits employees with no leave in the month', () => {
		const grid = buildMonthGrid(2026, 8, [
			app({
				id: 1,
				user_id: 1,
				applicant_name: 'Asha',
				start_date: '2026-10-01',
				end_date: '2026-10-02',
			}),
		]);
		expect(grid.rows).toHaveLength(0);
		expect(grid.days).toHaveLength(30);
	});
});
