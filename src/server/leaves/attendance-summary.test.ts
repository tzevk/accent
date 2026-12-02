import { describe, expect, it, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import {
	refreshAttendanceSummaries,
	summarizeAttendanceRows,
} from './attendance-summary';

function fakeDb(query: () => Promise<unknown>): PoolConnection {
	// Drizzle/mysql2 drives the caller's connection through query().
	return { query } as unknown as PoolConnection;
}

describe('summarizeAttendanceRows', () => {
	it('projects paid codes, unpaid codes and half-day leave fractions', () => {
		const summary = summarizeAttendanceRows([
			{ status: 'P' },
			{ status: 'A' },
			{ status: 'WO' },
			{ status: 'H' },
			{ status: 'PL', leave_days: '0.5' },
			{ status: 'CL' },
			{ status: 'SL', leave_days: '0.5' },
			{ status: 'EL', leave_days: '0.5' },
			{ status: 'LWP', leave_days: '0.5' },
			{ status: 'UL' },
			{ status: 'HD', leave_days: '0.5' },
			{ status: 'HD' },
		]);

		expect(summary.totalPresent).toBe(1);
		expect(summary.totalAbsent).toBe(1);
		expect(summary.totalWeeklyOff).toBe(1);
		expect(summary.totalHoliday).toBe(1);
		expect(summary.totalPrivilegeLeave).toBe(0.5);
		expect(summary.totalCasualLeave).toBe(1);
		expect(summary.totalSickLeave).toBe(0.5);
		expect(summary.totalEarnedLeave).toBe(0.5);
		// LWP 0.5 + UL 1 + unpaid HD half 0.5.
		expect(summary.totalLwp).toBe(2);
		expect(summary.totalHalfDay).toBe(2);
	});

	it('keeps the existing working-hours convention and never adds leave hours', () => {
		const summary = summarizeAttendanceRows([
			{ status: 'P', in_time: '09:00:00', out_time: '18:00:00', idle_time: 60 },
			{ status: 'HD', in_time: '09:00:00', out_time: '17:00:00' },
			{ status: 'OT', in_time: '10:00:00', out_time: '20:00:00' },
			{
				status: 'PL',
				leave_days: '0.5',
				in_time: '09:00:00',
				out_time: '13:00:00',
			},
		]);

		// P 8h + HD 4h + OT 10h; the half-day paid leave adds no worked hours.
		expect(summary.totalWorkingHours).toBe(22);
		expect(summary.totalHalfDay).toBe(1);
		expect(summary.totalPrivilegeLeave).toBe(0.5);
	});

	it('treats a legacy NULL leave_days as a full application day', () => {
		const summary = summarizeAttendanceRows([
			{ status: 'PL' },
			{ status: 'EL', leave_days: null },
		]);

		expect(summary.totalPrivilegeLeave).toBe(1);
		expect(summary.totalEarnedLeave).toBe(1);
	});
});

describe('refreshAttendanceSummaries', () => {
	it('reads each unique month once and removes a month with no rows', async () => {
		const query = vi.fn(async () => [[], []]);
		await refreshAttendanceSummaries(fakeDb(query), 7, [
			'2026-08-01',
			'2026-08-02',
		]);

		// One month read plus the empty-month delete.
		expect(query).toHaveBeenCalledTimes(2);
	});

	it('upserts a month that still has attendance rows', async () => {
		const query = vi
			.fn()
			.mockResolvedValueOnce([
				[
					{ status: 'UL', leave_days: '0.5' },
					{ status: 'HD', leave_days: '0.5' },
				],
				[],
			])
			.mockResolvedValueOnce([undefined, undefined]);

		await refreshAttendanceSummaries(fakeDb(query), 7, ['2026-08-01']);

		expect(query).toHaveBeenCalledTimes(2);
	});

	it('deduplicates months across the supplied dates', async () => {
		const query = vi.fn(async () => [[], []]);
		await refreshAttendanceSummaries(fakeDb(query), 7, [
			'2026-08-01',
			'2026-08-31',
			'2026-09-01',
		]);

		// Two months: select + delete for each.
		expect(query).toHaveBeenCalledTimes(4);
	});

	it('rejects an impossible calendar date before reading', async () => {
		const query = vi.fn(async () => [[], []]);
		await expect(
			refreshAttendanceSummaries(fakeDb(query), 7, ['2026-02-31'])
		).rejects.toThrow('Invalid attendance date: 2026-02-31');
		expect(query).not.toHaveBeenCalled();
	});

	it('refuses a malformed SELECT result instead of deleting the month', async () => {
		const query = vi.fn(async () => ({ affectedRows: 0 }));

		await expect(
			refreshAttendanceSummaries(fakeDb(query), 7, ['2026-08-01'])
		).rejects.toThrow('Unexpected employee_attendance query result');
		expect(query).toHaveBeenCalledTimes(1);
	});
});
