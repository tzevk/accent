import { afterEach, describe, it, expect, vi } from 'vitest';
import {
	statusKind,
	hoursForStatus,
	leaveDaysForStatus,
	hasApplicationLeave,
	monthBounds,
	weekdayFor,
	dayTypeFor,
	isScheduledWeeklyOff,
	buildDays,
	buildSummary,
	monthLabel,
	buildProjectRows,
	computeMonthlyHours,
	computeProjectMonthlyHours,
	buildExternalSummary,
	fetchTimesheetMeta,
	fetchTimesheetData,
	fetchExternalTimesheetData,
} from '@/app/reports/timesheet-report/data-source';

const mocks = vi.hoisted(() => ({ query: vi.fn(), withDb: vi.fn() }));
vi.mock('@/utils/database', () => ({
	query: mocks.query,
	withDb: mocks.withDb,
}));

mocks.withDb.mockImplementation(async (work: (db: unknown) => unknown) =>
	work({
		query: async (query: string | { sql?: string }, params: unknown[] = []) => {
			const text = typeof query === 'string' ? query : String(query?.sql ?? '');
			return mocks.query(text, params);
		},
	})
);

afterEach(() => {
	vi.useRealTimers();
});

describe('fetchTimesheetMeta', () => {
	it('offers the current Asia/Kolkata month near UTC midnight', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-31T20:00:00.000Z'));
		mocks.query.mockReset();
		mocks.query
			.mockResolvedValueOnce([
				[
					{
						id: 7,
						employee_id: 'EMP-007',
						name: 'Eligible Employee',
					},
				],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]]);

		const meta = await fetchTimesheetMeta();

		expect(meta.months).toContain('2026-02');
		expect(meta.latest_month).toBe('2026-02');
	});
});

describe('fetchTimesheetData', () => {
	it('reads leave_days and bounds non-optional holidays by the real month end', async () => {
		mocks.query.mockReset();
		let holidaySql = '';
		let holidayParams: unknown[] = [];
		let attendanceSql = '';
		mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
			if (sql.includes('FROM employees')) {
				return [
					[
						{
							id: 7,
							employee_id: 'EMP-007',
							name: 'Eligible Employee',
							department: 'Engineering',
							position: 'Engineer',
							designation: null,
						},
					],
				];
			}
			if (sql.includes('FROM employee_attendance')) {
				attendanceSql = sql;
				return [
					[
						{
							date: '2026-02-16',
							status: 'PL',
							leave_days: '0.5',
							overtime_hours: 0,
							is_weekly_off: 0,
							is_holiday: 0,
						},
					],
				];
			}
			if (sql.includes('FROM holiday_master')) {
				holidaySql = sql;
				holidayParams = params ?? [];
				return [
					[
						{
							name: 'Month-end Holiday',
							date: '2026-02-28',
						},
					],
				];
			}
			return [[]];
		});

		const data = await fetchTimesheetData(7, '2026-02');

		expect(attendanceSql).toContain('leave_days');
		expect(holidaySql).toContain('COALESCE(is_optional, 0) = 0');
		expect(holidayParams).toEqual(['2026-02-01', '2026-02-28']);
		expect(data.days[15]).toMatchObject({
			date: '2026-02-16',
			status: 'PL',
			leave_days: 0.5,
			hours: 0,
		});
		// The 28th is inside the query range and keeps its holiday identity.
		expect(data.days[27]).toMatchObject({
			date: '2026-02-28',
			day_type: 'holiday',
			holiday_name: 'Month-end Holiday',
		});
		expect(data.summary.leave_days).toBe(0.5);
	});
});

describe('statusKind', () => {
	it('classifies working statuses', () => {
		expect(statusKind('P')).toBe('present');
		expect(statusKind('p')).toBe('present');
		expect(statusKind('OT')).toBe('present'); // OT days still count as present
		expect(statusKind('HD')).toBe('half_day');
	});

	it('classifies non-working statuses', () => {
		expect(statusKind('WO')).toBe('weekly_off');
		expect(statusKind('H')).toBe('holiday');
		expect(statusKind('A')).toBe('absent');
		expect(statusKind('PL')).toBe('leave');
		expect(statusKind('CL')).toBe('leave');
		expect(statusKind('SL')).toBe('leave');
		expect(statusKind('UL')).toBe('leave');
		expect(statusKind('LWP')).toBe('leave');
	});

	it('falls back for empty or unknown values', () => {
		expect(statusKind(null)).toBe('other');
		expect(statusKind(undefined)).toBe('other');
		expect(statusKind('')).toBe('other');
		expect(statusKind('XYZ')).toBe('other');
	});
});

describe('hoursForStatus', () => {
	it('credits the standard working hours for present days', () => {
		expect(hoursForStatus('P')).toBe(8);
		expect(hoursForStatus('OT')).toBe(8);
	});

	it('credits half-day hours for half days', () => {
		expect(hoursForStatus('HD')).toBe(4);
	});

	it('credits zero for non-working days', () => {
		expect(hoursForStatus('WO')).toBe(0);
		expect(hoursForStatus('H')).toBe(0);
		expect(hoursForStatus('A')).toBe(0);
		expect(hoursForStatus('PL')).toBe(0);
		expect(hoursForStatus(null)).toBe(0);
	});

	it('honours custom settings', () => {
		expect(
			hoursForStatus('P', { standard_working_hours: 9, half_day_hours: 4.5 })
		).toBe(9);
		expect(
			hoursForStatus('HD', { standard_working_hours: 9, half_day_hours: 4.5 })
		).toBe(4.5);
	});
});

describe('leaveDaysForStatus', () => {
	it('takes an application-authored half or full fraction verbatim', () => {
		expect(leaveDaysForStatus('PL', 0.5)).toBe(0.5);
		expect(leaveDaysForStatus('PL', 1)).toBe(1);
		expect(leaveDaysForStatus('UL', '0.5')).toBe(0.5);
		expect(leaveDaysForStatus('UL', '1.0')).toBe(1);
	});

	it('falls back to the legacy status when leave_days is null', () => {
		expect(leaveDaysForStatus('PL', null)).toBe(1);
		expect(leaveDaysForStatus('UL', null)).toBe(1);
		expect(leaveDaysForStatus('HD', null)).toBe(0.5);
		expect(leaveDaysForStatus('P', null)).toBe(0);
		expect(leaveDaysForStatus(null, null)).toBe(0);
	});

	it('ignores a value the application contract does not allow', () => {
		expect(leaveDaysForStatus('PL', 0.25)).toBe(1);
		expect(leaveDaysForStatus('PL', 0)).toBe(1);
		expect(leaveDaysForStatus('PL', 'garbage')).toBe(1);
	});
});

describe('hasApplicationLeave', () => {
	it('accepts an explicit fraction or a leave status', () => {
		expect(hasApplicationLeave('HD', 0.5)).toBe(true);
		expect(hasApplicationLeave('PL', 1)).toBe(true);
		expect(hasApplicationLeave('UL', null)).toBe(true);
		expect(hasApplicationLeave('PL', null)).toBe(true);
	});

	it('leaves a plain HD row and ordinary statuses to their flags', () => {
		expect(hasApplicationLeave('HD', null)).toBe(false);
		expect(hasApplicationLeave('P', null)).toBe(false);
		expect(hasApplicationLeave('WO', null)).toBe(false);
		expect(hasApplicationLeave(null, null)).toBe(false);
	});
});

describe('monthBounds', () => {
	it('ends on the real last calendar day, never a guessed 31', () => {
		expect(monthBounds('2026-02')).toEqual({
			start: '2026-02-01',
			end: '2026-02-28',
		});
		expect(monthBounds('2028-02')).toEqual({
			start: '2028-02-01',
			end: '2028-02-29',
		});
		expect(monthBounds('2026-04')).toEqual({
			start: '2026-04-01',
			end: '2026-04-30',
		});
		expect(monthBounds('2026-12')).toEqual({
			start: '2026-12-01',
			end: '2026-12-31',
		});
	});

	it('returns null for a month that is not on the calendar', () => {
		expect(monthBounds('2026-13')).toBeNull();
		expect(monthBounds('bogus')).toBeNull();
	});
});

describe('weekdayFor', () => {
	it('resolves weekdays from YYYY-MM-DD', () => {
		expect(weekdayFor('2026-05-01')).toBe('Fri'); // matches the reference timesheet
		expect(weekdayFor('2026-05-03')).toBe('Sun');
		expect(weekdayFor('2026-05-25')).toBe('Mon');
		expect(weekdayFor('2026-03-28')).toBe('Sat');
		expect(weekdayFor('bogus')).toBe('');
	});
});

describe('dayTypeFor', () => {
	it('gives holidays priority over weekly offs', () => {
		expect(dayTypeFor('2026-05-01', new Set(['2026-05-01']), false)).toBe(
			'holiday'
		);
		expect(dayTypeFor('2026-05-02', new Set(['2026-05-01']), true)).toBe(
			'weekly_off'
		);
		expect(dayTypeFor('2026-05-04', new Set(), false)).toBe('working');
	});
});

describe('isScheduledWeeklyOff', () => {
	it('marks every Sunday as a weekly off', () => {
		expect(isScheduledWeeklyOff('2026-05-03')).toBe(true);
		expect(isScheduledWeeklyOff('2026-05-31')).toBe(true);
	});

	it('marks only the 2nd and 4th Saturdays as weekly offs', () => {
		// May 2026: Saturdays 2, 9, 16, 23, 30.
		expect(isScheduledWeeklyOff('2026-05-02')).toBe(false); // 1st
		expect(isScheduledWeeklyOff('2026-05-09')).toBe(true); // 2nd
		expect(isScheduledWeeklyOff('2026-05-16')).toBe(false); // 3rd
		expect(isScheduledWeeklyOff('2026-05-23')).toBe(true); // 4th
		expect(isScheduledWeeklyOff('2026-05-30')).toBe(false); // 5th
		// August 2026 starts on a Saturday.
		expect(isScheduledWeeklyOff('2026-08-01')).toBe(false);
		expect(isScheduledWeeklyOff('2026-08-08')).toBe(true);
		expect(isScheduledWeeklyOff('2026-08-22')).toBe(true);
		expect(isScheduledWeeklyOff('2026-08-29')).toBe(false);
	});

	it('returns false for weekdays and junk', () => {
		expect(isScheduledWeeklyOff('2026-05-04')).toBe(false); // Mon
		expect(isScheduledWeeklyOff('bogus')).toBe(false);
	});
});

describe('buildDays', () => {
	const holidays = [{ name: 'Maharashtra Day', date: '2026-05-01' }];

	it('always emits every day of the month, with null status when absent', () => {
		const days = buildDays('2026-05', [], holidays);
		expect(days).toHaveLength(31);
		expect(days[0]).toMatchObject({
			date: '2026-05-01',
			day: 1,
			weekday: 'Fri',
			status: null,
		});
		expect(days[30]).toMatchObject({
			date: '2026-05-31',
			day: 31,
			weekday: 'Sun',
		});
	});

	it('maps attendance rows onto the grid with hours and day types', () => {
		const rows = [
			{
				date: '2026-05-01',
				status: 'H',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 1,
			},
			{
				date: '2026-05-02',
				status: 'WO',
				overtime_hours: 0,
				is_weekly_off: 1,
				is_holiday: 0,
			},
			{
				date: '2026-05-04',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-05-05',
				status: 'OT',
				overtime_hours: 1.5,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-05-06',
				status: 'HD',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[0]).toMatchObject({
			status: 'H',
			day_type: 'holiday',
			hours: 0,
			holiday_name: 'Maharashtra Day',
		});
		expect(days[1]).toMatchObject({
			status: 'WO',
			day_type: 'weekly_off',
			hours: 0,
		});
		expect(days[3]).toMatchObject({
			status: 'P',
			day_type: 'working',
			hours: 8,
		});
		expect(days[4]).toMatchObject({
			status: 'OT',
			day_type: 'working',
			hours: 8,
			overtime_hours: 1.5,
		});
		expect(days[5]).toMatchObject({
			status: 'HD',
			day_type: 'working',
			hours: 4,
		});
	});

	it('preserves a paid half-day leave fraction without fabricating hours', () => {
		const rows = [
			{
				date: '2026-05-04',
				status: 'PL',
				leave_days: '0.5',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-05-05',
				status: 'UL',
				leave_days: 1,
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[3]).toMatchObject({
			status: 'PL',
			leave_days: 0.5,
			hours: 0,
		});
		expect(days[4]).toMatchObject({
			status: 'UL',
			leave_days: 1,
			hours: 0,
		});
	});

	it('keeps a Sandwich leave day on a scheduled off as an off day', () => {
		const rows = [
			{
				date: '2026-05-10', // Sunday
				status: 'CL',
				leave_days: 1,
				overtime_hours: 0,
				is_weekly_off: 0, // cleared by the leave conversion
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[9]).toMatchObject({
			status: 'CL',
			leave_days: 1,
			is_weekly_off: true,
			day_type: 'weekly_off',
		});
	});

	it('keeps an explicit working override for a plain HD row on a Sunday', () => {
		const rows = [
			{
				date: '2026-05-10', // Sunday
				status: 'HD',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[9]).toMatchObject({
			status: 'HD',
			leave_days: 0.5,
			is_weekly_off: false,
			day_type: 'working',
			hours: 4,
		});
	});

	it('falls back to the status when a legacy row has no leave_days', () => {
		const rows = [
			{
				date: '2026-05-04',
				status: 'PL',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-05-05',
				status: 'HD',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[3]).toMatchObject({ leave_days: 1, hours: 0 });
		expect(days[4]).toMatchObject({ leave_days: 0.5, hours: 4 });
	});

	it('treats unrecorded Sundays and 2nd/4th Saturdays as weekly offs', () => {
		const days = buildDays('2026-05', [], holidays);
		// May 2026: Saturdays are 2, 9, 16, 23, 30.
		expect(days[1]).toMatchObject({ status: null, day_type: 'working' }); // May 2, 1st Sat
		expect(days[8]).toMatchObject({ status: null, day_type: 'weekly_off' }); // May 9, 2nd Sat
		expect(days[15]).toMatchObject({ status: null, day_type: 'working' }); // May 16, 3rd Sat
		expect(days[22]).toMatchObject({ status: null, day_type: 'weekly_off' }); // May 23, 4th Sat
		expect(days[29]).toMatchObject({ status: null, day_type: 'working' }); // May 30, 5th Sat
		expect(days[2]).toMatchObject({ status: null, day_type: 'weekly_off' }); // May 3, Sun
		expect(days[30]).toMatchObject({ status: null, day_type: 'weekly_off' }); // May 31, Sun
		// Unrecorded weekdays stay working.
		expect(days[3]).toMatchObject({ status: null, day_type: 'working' }); // May 4, Mon
	});

	it('applies the 2nd/4th Saturday rule when the month starts on a Saturday', () => {
		// August 2026: Saturdays are 1, 8, 15, 22, 29.
		const days = buildDays('2026-08', [], []);
		expect(days[0]).toMatchObject({ day_type: 'working' }); // Aug 1, 1st Sat
		expect(days[7]).toMatchObject({ day_type: 'weekly_off' }); // Aug 8, 2nd Sat
		expect(days[14]).toMatchObject({ day_type: 'working' }); // Aug 15, 3rd Sat
		expect(days[21]).toMatchObject({ day_type: 'weekly_off' }); // Aug 22, 4th Sat
		expect(days[28]).toMatchObject({ day_type: 'working' }); // Aug 29, 5th Sat
	});

	it('respects recorded attendance over the weekend rule', () => {
		const rows = [
			{
				date: '2026-05-03',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			}, // Sunday, present
			{
				date: '2026-05-02',
				status: 'WO',
				overtime_hours: 0,
				is_weekly_off: 1,
				is_holiday: 0,
			},
			{
				date: '2026-05-08',
				status: 'WO',
				overtime_hours: 0,
				is_weekly_off: 1,
				is_holiday: 0,
			}, // Friday, company off
		];
		const days = buildDays('2026-05', rows, holidays);
		expect(days[2]).toMatchObject({
			status: 'P',
			day_type: 'working',
			hours: 8,
		}); // recorded Sunday P wins
		expect(days[1]).toMatchObject({ status: 'WO', day_type: 'weekly_off' });
		expect(days[7]).toMatchObject({ status: 'WO', day_type: 'weekly_off' }); // flagged Friday
	});

	it('persists the Holiday flag from stored rows', () => {
		const rows = [
			{
				date: '2026-05-10',
				status: 'H',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 1,
			},
		];
		const days = buildDays('2026-05', rows, []);
		expect(days[9]).toMatchObject({ status: 'H', is_holiday: true });
	});

	it('falls back to status-derived Holiday for historical rows without the flag', () => {
		const rows = [
			{
				date: '2026-05-10',
				status: 'H',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, []);
		expect(days[9]).toMatchObject({ status: 'H', is_holiday: true });
	});

	it('leaves non-holiday rows without the flag as non-holidays', () => {
		const rows = [
			{
				date: '2026-05-04',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-05', rows, []);
		expect(days[3]).toMatchObject({ status: 'P', is_holiday: false });
	});

	it('returns [] for a malformed month', () => {
		expect(buildDays('not-a-month', [], [])).toEqual([]);
	});
});

describe('buildSummary', () => {
	it('aggregates counts and hours from the day matrix', () => {
		const rows = [
			{
				date: '2026-03-01',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-02',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-03',
				status: 'HD',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-04',
				status: 'WO',
				overtime_hours: 0,
				is_weekly_off: 1,
				is_holiday: 0,
			},
			{
				date: '2026-03-05',
				status: 'H',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 1,
			},
			{
				date: '2026-03-06',
				status: 'A',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-07',
				status: 'PL',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-08',
				status: 'OT',
				overtime_hours: 2,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const days = buildDays('2026-03', rows, [
			{ name: 'Holi', date: '2026-03-05' },
		]);
		const summary = buildSummary(days);
		expect(summary.present_days).toBe(3); // P + P + OT
		expect(summary.half_days).toBe(1);
		expect(summary.weekly_offs).toBe(1);
		expect(summary.holidays).toBe(1);
		expect(summary.absent_days).toBe(1);
		expect(summary.leave_days).toBe(1);
		expect(summary.standard_hours).toBe(8 + 8 + 4 + 8);
		expect(summary.overtime_hours).toBe(2);
		expect(summary.total_hours).toBe(8 + 8 + 4 + 8 + 2);
	});

	it('sums a paid half-day leave as half a leave day', () => {
		const rows = [
			{
				date: '2026-03-02',
				status: 'PL',
				leave_days: 0.5,
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-03-03',
				status: 'UL',
				leave_days: 1,
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		];
		const summary = buildSummary(buildDays('2026-03', rows, []));
		expect(summary.leave_days).toBe(1.5);
		expect(summary.half_days).toBe(0);
	});

	it('handles an empty month', () => {
		const summary = buildSummary([]);
		expect(summary).toMatchObject({
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 0,
			overtime_hours: 0,
			total_hours: 0,
		});
	});
});

describe('monthLabel', () => {
	it('formats YYYY-MM into "Month Year"', () => {
		expect(monthLabel('2026-05')).toBe('May 2026');
		expect(monthLabel('2026-01')).toBe('January 2026');
		expect(monthLabel('2026-13')).toBe('2026-13');
		expect(monthLabel('bogus')).toBe('bogus');
	});
});

describe('buildProjectRows', () => {
	const raw = [
		{
			project_id: 25,
			project_code: '25',
			project_name: '',
			activity_name: 'PID Markup',
			discipline_name: null,
			status: 'In Progress',
			estimated_hours: 10,
			actual_hours: 25,
			qty_assigned: 0,
			qty_completed: 0,
			start_date: null,
			due_date: '2026-04-30',
			daily_entries: JSON.stringify([
				{ date: '2026-04-13', qty_done: 0, hours: 8 },
				{ date: '2026-04-14', qty_done: 0, hours: 9 },
				{ date: '2026-04-14', qty_done: 0, hours: 1 }, // duplicate date sums
				{ date: '2026-05-02', qty_done: 0, hours: 8 }, // outside month
				{ date: '2026-04-15', qty_done: 0, hours: 0 }, // zero hours ignored
			]),
		},
		{
			project_id: 27,
			project_code: '553_03_2026',
			project_name: '',
			activity_name: 'Tank Data Sheet',
			discipline_name: null,
			status: 'On Hold',
			estimated_hours: 0,
			actual_hours: 0,
			qty_assigned: 0,
			qty_completed: 0,
			start_date: null,
			due_date: null,
			daily_entries: '[]', // no entries → empty row
		},
	];

	it('parses daily_entries into per-day hours, month-filtered', () => {
		const rows = buildProjectRows(raw, '2026-04');
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			project_code: '25',
			activity_name: 'PID Markup',
			days: { '2026-04-13': 8, '2026-04-14': 10 },
			total_hours: 18,
		});
		expect(rows[1]).toMatchObject({
			project_code: '553_03_2026',
			days: {},
			total_hours: 0,
		});
	});

	it('handles malformed JSON and non-array payloads', () => {
		const bad = [{ ...raw[0], daily_entries: 'not json', project_code: 'X' }];
		const rows = buildProjectRows(bad, '2026-04');
		expect(rows[0].days).toEqual({});
		expect(rows[0].total_hours).toBe(0);

		const nullish = [{ ...raw[0], daily_entries: null, project_code: 'Y' }];
		expect(buildProjectRows(nullish, '2026-04')[0].days).toEqual({});
	});

	it('treats a malformed month as matching nothing', () => {
		const rows = buildProjectRows(raw, 'bogus');
		expect(rows[0].days).toEqual({});
	});
});

describe('mixed legacy and Work Period Timesheet', () => {
	const mixedRow = {
		project_id: 25,
		project_code: '25',
		project_name: 'Pressure Vessel',
		activity_name: 'PID Markup',
		discipline_name: 'Piping',
		status: 'In Progress',
		estimated_hours: 40,
		// Before the Work Period was recorded, only the legacy hours were
		// present in this aggregate.
		actual_hours: 6,
		qty_assigned: 100,
		qty_completed: 70,
		start_date: null,
		due_date: null,
		daily_entries: JSON.stringify([
			{ date: '2026-04-30', hours: 6, qty_done: 10 },
			// Work Period 501: 30 April 22:00–1 May 02:00 IST.
			{ date: '2026-04-30', hours: 2, work_period_id: 501 },
			{ date: '2026-05-01', hours: 2, work_period_id: 501 },
			{ date: '2026-05-02', hours: 1, qty_done: 5 },
		]),
	};

	it('preserves a one-minute Work Period in the project and monthly totals', () => {
		const [project] = buildProjectRows(
			[
				{
					...mixedRow,
					daily_entries: [
						{ date: '2026-04-30', hours: 1 / 60, work_period_id: 501 },
					],
				},
			],
			'2026-04'
		);
		const monthly = computeMonthlyHours([project], []);
		expect(project.days['2026-04-30'] * 3600).toBeCloseTo(60);
		expect(project.total_hours * 3600).toBeCloseTo(60);
		expect(monthly.normal * 3600).toBeCloseTo(60);
		expect(monthly.total * 3600).toBeCloseTo(60);
	});

	it('credits a cross-month period by day without trusting the stale aggregate', () => {
		const april = buildProjectRows([mixedRow], '2026-04')[0];
		expect(april).toMatchObject({
			estimated_hours: 40,
			actual_hours: 11,
			qty_completed: 10,
			days: { '2026-04-30': 8 },
			total_hours: 8,
		});
		expect(
			computeMonthlyHours([april], [], {
				standard_working_hours: 8,
				half_day_hours: 4,
			})
		).toMatchObject({
			source: 'project',
			daily: { '2026-04-30': 8 },
			normal: 8,
			overtime: 0,
			total: 8,
		});

		const may = buildProjectRows([mixedRow], '2026-05')[0];
		expect(may).toMatchObject({
			estimated_hours: 40,
			actual_hours: 11,
			qty_completed: 5,
			days: { '2026-05-01': 2, '2026-05-02': 1 },
			total_hours: 3,
		});
		expect(
			computeMonthlyHours([may], [], {
				standard_working_hours: 8,
				half_day_hours: 4,
			})
		).toMatchObject({
			source: 'project',
			daily: { '2026-05-01': 2, '2026-05-02': 1 },
			normal: 3,
			overtime: 0,
			total: 3,
		});
	});
});

describe('computeMonthlyHours', () => {
	const days = buildDays(
		'2026-04',
		[
			{
				date: '2026-04-01',
				status: 'P',
				overtime_hours: 0,
				is_weekly_off: 0,
				is_holiday: 0,
			},
			{
				date: '2026-04-02',
				status: 'P',
				overtime_hours: 2,
				is_weekly_off: 0,
				is_holiday: 0,
			},
		],
		[],
		{ standard_working_hours: 8, half_day_hours: 4 }
	);

	it('prefers logged project hours when present', () => {
		const projects = [
			{
				project_id: 1,
				project_code: 'A',
				project_name: '',
				activity_name: 'X',
				discipline_name: null,
				status: null,
				estimated_hours: 0,
				actual_hours: 0,
				qty_assigned: 0,
				qty_completed: 0,
				start_date: null,
				due_date: null,
				days: { '2026-04-01': 6.5 },
				total_hours: 6.5,
			},
		];
		const hours = computeMonthlyHours(projects, days);
		expect(hours.source).toBe('project');
		expect(hours.daily).toEqual({ '2026-04-01': 6.5 });
		expect(hours.normal).toBe(6.5);
		expect(hours.overtime).toBe(0); // 6.5h ≤ 8h standard day → no overtime
		expect(hours.total).toBe(6.5);
	});

	it('sends logged hours above the standard day to overtime', () => {
		const projects = [
			{
				project_id: 1,
				project_code: 'A',
				project_name: '',
				activity_name: 'X',
				discipline_name: null,
				status: null,
				estimated_hours: 0,
				actual_hours: 0,
				qty_assigned: 0,
				qty_completed: 0,
				start_date: null,
				due_date: null,
				days: { '2026-04-01': 10 },
				total_hours: 10,
			},
		];
		const hours = computeMonthlyHours(projects, days);
		expect(hours.daily).toEqual({ '2026-04-01': 8 }); // capped at 8h
		expect(hours.overtime_daily).toEqual({ '2026-04-01': 2 });
		expect(hours.normal).toBe(8);
		expect(hours.overtime).toBe(2);
		expect(hours.total).toBe(10);
	});

	it('caps overtime at the configured standard working hours', () => {
		const projects = [
			{
				project_id: 1,
				project_code: 'A',
				project_name: '',
				activity_name: 'X',
				discipline_name: null,
				status: null,
				estimated_hours: 0,
				actual_hours: 0,
				qty_assigned: 0,
				qty_completed: 0,
				start_date: null,
				due_date: null,
				days: { '2026-04-01': 10 },
				total_hours: 10,
			},
		];
		const hours = computeMonthlyHours(projects, days, {
			standard_working_hours: 9,
			half_day_hours: 4.5,
		});
		expect(hours.normal).toBe(9);
		expect(hours.overtime).toBe(1);
	});

	it('falls back to attendance-derived hours without project log', () => {
		const hours = computeMonthlyHours([], days);
		expect(hours.source).toBe('attendance');
		expect(hours.daily).toEqual({ '2026-04-01': 8, '2026-04-02': 8 });
		expect(hours.normal).toBe(16);
		expect(hours.overtime_daily).toEqual({ '2026-04-02': 2 });
		expect(hours.overtime).toBe(2);
		expect(hours.total).toBe(18);
	});

	it('sums overlapping project days across rows', () => {
		const projects = [
			{
				project_id: 1,
				project_code: 'A',
				project_name: '',
				activity_name: 'X',
				discipline_name: null,
				status: null,
				estimated_hours: 0,
				actual_hours: 0,
				qty_assigned: 0,
				qty_completed: 0,
				start_date: null,
				due_date: null,
				days: { '2026-04-01': 4 },
				total_hours: 4,
			},
			{
				project_id: 2,
				project_code: 'B',
				project_name: '',
				activity_name: 'Y',
				discipline_name: null,
				status: null,
				estimated_hours: 0,
				actual_hours: 0,
				qty_assigned: 0,
				qty_completed: 0,
				start_date: null,
				due_date: null,
				days: { '2026-04-01': 4.5 },
				total_hours: 4.5,
			},
		];
		const hours = computeMonthlyHours(projects, days);
		expect(hours.daily['2026-04-01']).toBe(8); // 8.5h logged → 8 normal + 0.5 overtime
		expect(hours.normal).toBe(8);
		expect(hours.overtime).toBe(0.5);
	});
});

describe('external timesheet helpers', () => {
	it('computes project hours only, even when no hours are logged', () => {
		const empty = computeProjectMonthlyHours([]);
		expect(empty).toMatchObject({
			daily: {},
			normal: 0,
			overtime_daily: {},
			overtime: 0,
			total: 0,
			source: 'project',
		});

		const project = {
			project_id: 9,
			project_code: 'PRJ-EXT',
			project_name: 'External Project',
			activity_name: 'Audit',
			discipline_name: null,
			status: 'Active',
			estimated_hours: 20,
			actual_hours: 12,
			qty_assigned: 5,
			qty_completed: 3,
			start_date: null,
			due_date: null,
			days: { '2026-09-03': 9.5, '2026-09-10': 2.5 },
			total_hours: 12,
		};
		const hours = computeProjectMonthlyHours([project], {
			standard_working_hours: 8,
			half_day_hours: 4,
		});
		expect(hours).toEqual({
			daily: { '2026-09-03': 8, '2026-09-10': 2.5 },
			normal: 10.5,
			overtime_daily: { '2026-09-03': 1.5, '2026-09-10': 0 },
			overtime: 1.5,
			total: 12,
			source: 'project',
		});
		const summary = buildExternalSummary(hours);
		expect(summary).toMatchObject({
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 10.5,
			overtime_hours: 1.5,
			total_hours: 12,
			worked_days: 2,
		});
	});
});

describe('fetchTimesheetMeta — External Team Member picker', () => {
	it('offers active vendor-linked accounts on a live team or with logged hours only', async () => {
		mocks.query.mockReset();
		let externalUsersSql = '';
		let projectsSql = '';
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql.includes('FROM employees')) {
				return [[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }]];
			}
			if (sql.includes('FROM employee_attendance')) return [[]];
			if (
				sql.includes('SELECT daily_entries FROM logged_activity_assignments')
			) {
				return [[]];
			}
			if (sql.includes('FROM users u') && sql.includes('JOIN vendors v')) {
				externalUsersSql = sql;
				return [
					[
						{
							user_id: 44,
							name: 'Neha Vendor',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
						{
							user_id: 45,
							name: 'Ravi Contractor',
							vendor_id: 8,
							vendor_name: 'Beta Works',
						},
						{
							user_id: 46,
							name: 'Supplier Contact',
							vendor_id: 9,
							vendor_name: 'Gamma Supply',
						},
					],
				];
			}
			if (sql.includes('team_members')) {
				projectsSql = sql;
				return [
					[
						{
							project_id: 10,
							project_team: JSON.stringify([
								{
									member_kind: 'external',
									user_id: 44,
									vendor_id: 7,
									vendor_name: 'Acme Staffing',
									employee_id: null,
									role: 'Team Member',
								},
								{
									member_kind: 'employee',
									user_id: 45,
									employee_id: 99,
									role: 'Team Member',
								},
							]),
							team_members: null,
						},
					],
				];
			}
			if (sql.includes('user_id IN')) {
				return [
					[
						{
							user_id: 45,
							daily_entries: JSON.stringify([
								{ date: '2026-09-02', hours: 2.5 },
							]),
						},
						{
							user_id: 46,
							daily_entries: JSON.stringify([{ date: '2026-09-02', hours: 0 }]),
						},
					],
				];
			}
			return [[]];
		});

		const meta = await fetchTimesheetMeta();

		expect(meta.externals).toEqual([
			{
				user_id: 44,
				name: 'Neha Vendor',
				vendor_id: 7,
				vendor_name: 'Acme Staffing',
			},
			{
				user_id: 45,
				name: 'Ravi Contractor',
				vendor_id: 8,
				vendor_name: 'Beta Works',
			},
		]);
		expect(meta.externals[0]).not.toHaveProperty('employee_id');
		expect(externalUsersSql).toContain('u.vendor_id IS NOT NULL');
		expect(externalUsersSql).toContain('u.employee_id IS NULL');
		expect(externalUsersSql).toContain('u.isDelete = 0');
		expect(externalUsersSql).toContain("u.status = 'active'");
		expect(externalUsersSql).toContain('u.is_active = 1');
		expect(externalUsersSql).toContain('v.isDelete = 0');
		expect(projectsSql).toContain('isDelete = 0');
	});

	it('propagates external user read failures instead of dropping candidates', async () => {
		mocks.query.mockReset();
		mocks.query
			.mockResolvedValueOnce([
				[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]])
			.mockRejectedValueOnce(new Error('users unavailable'));

		await expect(fetchTimesheetMeta()).rejects.toMatchObject({
			cause: expect.objectContaining({ message: 'users unavailable' }),
		});
	});

	it('propagates external project team read failures', async () => {
		mocks.query.mockReset();
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql.includes('FROM employees')) {
				return [[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }]];
			}
			if (
				sql.includes('SELECT daily_entries FROM logged_activity_assignments')
			) {
				return [[]];
			}
			if (sql.includes('FROM users u') && sql.includes('JOIN vendors v')) {
				return [
					[
						{
							user_id: 44,
							name: 'Neha Vendor',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
					],
				];
			}
			if (sql.includes('team_members')) {
				throw new Error('projects unavailable');
			}
			return [[]];
		});

		await expect(fetchTimesheetMeta()).rejects.toMatchObject({
			cause: expect.objectContaining({ message: 'projects unavailable' }),
		});
	});

	it('propagates external logged-hours read failures', async () => {
		mocks.query.mockReset();
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql.includes('FROM employees')) {
				return [[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }]];
			}
			if (
				sql.includes('SELECT daily_entries FROM logged_activity_assignments')
			) {
				return [[]];
			}
			if (sql.includes('FROM users u') && sql.includes('JOIN vendors v')) {
				return [
					[
						{
							user_id: 44,
							name: 'Neha Vendor',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
					],
				];
			}
			if (sql.includes('team_members')) return [[]];
			if (sql.includes('user_id IN')) {
				throw new Error('assignments unavailable');
			}
			return [[]];
		});

		await expect(fetchTimesheetMeta()).rejects.toMatchObject({
			cause: expect.objectContaining({ message: 'assignments unavailable' }),
		});
	});

	it('offers only non-cancelled assignments with positive effective hours', async () => {
		mocks.query.mockReset();
		let assignmentSql = '';
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql.includes('FROM employees')) {
				return [[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }]];
			}
			if (
				sql.includes('SELECT daily_entries FROM logged_activity_assignments')
			) {
				return [[]];
			}
			if (sql.includes('FROM users u') && sql.includes('JOIN vendors v')) {
				return [
					[
						{
							user_id: 44,
							name: 'Zero Hours',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
						{
							user_id: 45,
							name: 'Quantity Only',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
						{
							user_id: 46,
							name: 'Cancelled Work',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
						{
							user_id: 47,
							name: 'Positive Hours',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
					],
				];
			}
			if (sql.includes('team_members')) return [[]];
			if (sql.includes('user_id IN')) {
				assignmentSql = sql;
				const rows = [
					{
						user_id: 44,
						status: 'Active',
						daily_entries: JSON.stringify([{ date: '2026-09-02', hours: 0 }]),
					},
					{
						user_id: 45,
						status: 'Active',
						daily_entries: JSON.stringify([
							{ date: '2026-09-02', qty_done: 3 },
						]),
					},
					{
						user_id: 46,
						status: 'Cancelled',
						daily_entries: JSON.stringify([{ date: '2026-09-02', hours: 2 }]),
					},
					{
						user_id: 47,
						status: 'Active',
						daily_entries: JSON.stringify([{ date: '2026-09-02', hours: 2 }]),
					},
				];
				return [
					rows.filter(
						(row) =>
							!sql.includes("status <> 'Cancelled'") ||
							row.status !== 'Cancelled'
					),
				];
			}
			return [[]];
		});

		const meta = await fetchTimesheetMeta();

		expect(meta.externals.map((external) => external.user_id)).toEqual([47]);
		expect(assignmentSql).toContain("uaa.status <> 'Cancelled'");
		expect(assignmentSql).toContain('uaa.employee_id IS NULL');
		expect(assignmentSql).toContain('u.vendor_id IS NOT NULL');
		expect(assignmentSql).toContain('u.employee_id IS NULL');
	});

	it('skips assignment reads for candidates already on a live team', async () => {
		mocks.query.mockReset();
		const calls: string[] = [];
		mocks.query.mockImplementation(async (sql: string) => {
			calls.push(sql);
			if (sql.includes('FROM employees')) {
				return [[{ id: 7, employee_id: 'EMP-007', name: 'Asha' }]];
			}
			if (
				sql.includes('SELECT daily_entries FROM logged_activity_assignments')
			) {
				return [[]];
			}
			if (sql.includes('FROM users u') && sql.includes('JOIN vendors v')) {
				return [
					[
						{
							user_id: 44,
							name: 'Neha Vendor',
							vendor_id: 7,
							vendor_name: 'Acme Staffing',
						},
					],
				];
			}
			if (sql.includes('team_members')) {
				return [
					[
						{
							project_id: 10,
							project_team: JSON.stringify([
								{ member_kind: 'external', user_id: 44 },
							]),
							team_members: null,
						},
					],
				];
			}
			if (sql.includes('user_id IN')) {
				throw new Error('assignment read was unnecessary');
			}
			return [[]];
		});

		const meta = await fetchTimesheetMeta();

		expect(meta.externals.map((external) => external.user_id)).toEqual([44]);
		expect(calls.some((sql) => sql.includes('user_id IN'))).toBe(false);
	});
});

describe('fetchExternalTimesheetData', () => {
	const externalUser = {
		user_id: 44,
		name: 'Neha Vendor',
		vendor_id: 7,
		vendor_name: 'Acme Staffing',
	};

	const projectRow = {
		project_id: 9,
		project_code: 'PRJ-EXT',
		project_name: 'External Project',
		activity_name: 'Audit',
		discipline_name: null,
		status: 'Active',
		estimated_hours: 20,
		qty_assigned: 5,
		daily_entries: JSON.stringify([
			{ date: '2026-09-03', hours: 6, qty_done: 2 },
			{ date: '2026-09-03', hours: 3.5, work_period_id: 'wp-1' },
			{ date: '2026-09-10', hours: 2.5 },
			{ date: '2026-08-31', hours: 4 },
		]),
		start_date: '2026-09-01',
		due_date: '2026-09-30',
	};

	function mockExternalFetch({
		users = [externalUser],
		projects = [projectRow],
		holidays = [] as { name: string; date: string }[],
		settings = [{ standard_working_hours: 8, half_day_hours: 4 }],
		calls,
	}: {
		users?: unknown[];
		projects?: unknown[];
		holidays?: { name: string; date: string }[];
		settings?: unknown[];
		calls?: string[];
	}) {
		mocks.query.mockReset();
		mocks.query.mockImplementation(async (sql: string) => {
			calls?.push(sql);
			if (sql.includes('FROM users u') && sql.includes('LEFT JOIN vendors v')) {
				return [users];
			}
			if (sql.includes('FROM holiday_master')) return [holidays];
			if (sql.includes('FROM attendance_settings')) return [settings];
			if (sql.includes('FROM logged_activity_assignments uaa')) {
				return [projects];
			}
			return [[]];
		});
	}

	it('reads project Logged Hours with derived worked days, overtime split, and no attendance', async () => {
		const calls: string[] = [];
		mockExternalFetch({
			holidays: [{ name: 'Holiday', date: '2026-09-15' }],
			calls,
		});

		const data = await fetchExternalTimesheetData(44, '2026-09');

		expect(data).not.toBeNull();
		expect(data).toMatchObject({
			subject_kind: 'external',
			external: externalUser,
			employee: null,
			month: '2026-09',
			month_label: 'September 2026',
		});
		expect(data?.days).toHaveLength(30);
		expect(data?.days.every((day) => day.status === null)).toBe(true);
		expect(data?.days.every((day) => day.leave_days === 0)).toBe(true);
		expect(data?.days[2]).toMatchObject({
			date: '2026-09-03',
			status: null,
			hours: 8,
			overtime_hours: 1.5,
		});
		expect(data?.days[9]).toMatchObject({
			date: '2026-09-10',
			status: null,
			hours: 2.5,
			overtime_hours: 0,
		});
		expect(data?.days[14]).toMatchObject({
			date: '2026-09-15',
			day_type: 'holiday',
			status: null,
		});
		expect(data?.days[0]).toMatchObject({
			date: '2026-09-01',
			status: null,
			hours: 0,
		});

		expect(data?.hours).toEqual({
			daily: { '2026-09-03': 8, '2026-09-10': 2.5 },
			normal: 10.5,
			overtime_daily: { '2026-09-03': 1.5, '2026-09-10': 0 },
			overtime: 1.5,
			total: 12,
			source: 'project',
		});
		expect(data?.summary).toEqual({
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 10.5,
			overtime_hours: 1.5,
			total_hours: 12,
			worked_days: 2,
		});
		expect(data?.projects).toHaveLength(1);
		expect(data?.projects[0]).toMatchObject({
			project_code: 'PRJ-EXT',
			days: { '2026-09-03': 9.5, '2026-09-10': 2.5 },
			total_hours: 12,
			actual_hours: 16,
		});

		expect(calls.some((sql) => sql.includes('FROM employee_attendance'))).toBe(
			false
		);
		const projectSql = calls.find((sql) =>
			sql.includes('FROM logged_activity_assignments uaa')
		);
		expect(projectSql).toContain('uaa.user_id = ?');
		expect(projectSql).toContain('uaa.employee_id IS NULL');
		expect(projectSql).toContain('u.vendor_id IS NOT NULL');
		expect(projectSql).toContain('u.employee_id IS NULL');
		expect(projectSql).toContain("uaa.status <> 'Cancelled'");
	});

	it('renders a zero-hour timesheet when the external month has no Logged Hours', async () => {
		mockExternalFetch({ projects: [] });

		const data = await fetchExternalTimesheetData(44, '2026-09');

		expect(data).not.toBeNull();
		expect(data?.days).toHaveLength(30);
		expect(data?.days.every((day) => day.status === null)).toBe(true);
		expect(data?.projects).toEqual([]);
		expect(data?.hours).toEqual({
			daily: {},
			normal: 0,
			overtime_daily: {},
			overtime: 0,
			total: 0,
			source: 'project',
		});
		expect(data?.summary).toMatchObject({
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 0,
			overtime_hours: 0,
			total_hours: 0,
			worked_days: 0,
		});
	});

	it('keeps historical Timesheets readable for a disabled or deleted vendor account', async () => {
		const calls: string[] = [];
		mockExternalFetch({ calls });

		const data = await fetchExternalTimesheetData(44, '2026-09');

		expect(data).not.toBeNull();
		expect(data?.external).toEqual(externalUser);
		expect(data?.hours.total).toBe(12);

		const userSql = calls.find(
			(sql) =>
				sql.includes('FROM users u') && sql.includes('LEFT JOIN vendors v')
		);
		expect(userSql).not.toMatch(/u\.isDelete|u\.status|u\.is_active/i);
		const projectSql = calls.find((sql) =>
			sql.includes('FROM logged_activity_assignments uaa')
		);
		expect(projectSql).not.toMatch(/u\.isDelete|u\.status|u\.is_active/i);
	});

	it('returns null for an account that is not a vendor-linked User Account', async () => {
		mockExternalFetch({ users: [] });

		await expect(fetchExternalTimesheetData(44, '2026-09')).resolves.toBeNull();

		expect(mocks.query).toHaveBeenCalledTimes(1);
		const userSql = String(mocks.query.mock.calls[0][0]);
		expect(userSql).toContain('u.vendor_id IS NOT NULL');
		expect(userSql).toContain('u.employee_id IS NULL');
	});

	it('propagates project Logged Hours read failures instead of inventing a zero report', async () => {
		mocks.query.mockReset();
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql.includes('FROM users u') && sql.includes('LEFT JOIN vendors v')) {
				return [[externalUser]];
			}
			if (sql.includes('FROM holiday_master')) return [[]];
			if (sql.includes('FROM attendance_settings')) return [[]];
			if (sql.includes('FROM logged_activity_assignments uaa')) {
				throw new Error('assignments unavailable');
			}
			return [[]];
		});

		await expect(
			fetchExternalTimesheetData(44, '2026-09')
		).rejects.toMatchObject({
			cause: expect.objectContaining({ message: 'assignments unavailable' }),
		});
	});
});

describe('Employee Timesheet boundary', () => {
	it('stays attendance-backed and never adopts an external User Account id', async () => {
		mocks.query.mockReset();
		const calls: string[] = [];
		let projectParams: unknown[] = [];
		mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
			calls.push(sql);
			if (sql.includes('FROM employees')) {
				return [
					[
						{
							id: 7,
							employee_id: 'EMP-007',
							name: 'Asha Employee',
							department: 'Engineering',
							position: 'Engineer',
							designation: null,
						},
					],
				];
			}
			if (sql.includes('FROM employee_attendance')) {
				return [
					[
						{
							date: '2026-09-04',
							status: 'P',
							leave_days: 0,
							overtime_hours: 1,
							is_weekly_off: 0,
							is_holiday: 0,
						},
					],
				];
			}
			if (sql.includes('FROM holiday_master')) return [[]];
			if (sql.includes('FROM attendance_settings')) {
				return [[{ standard_working_hours: 8, half_day_hours: 4 }]];
			}
			if (sql.includes('FROM logged_activity_assignments uaa')) {
				projectParams = params ?? [];
				return [[]];
			}
			return [[]];
		});

		const data = await fetchTimesheetData(7, '2026-09');

		expect(data).toMatchObject({
			subject_kind: 'employee',
			external: null,
			employee: { id: 7, employee_id: 'EMP-007' },
		});
		expect(data.days[3]).toMatchObject({
			date: '2026-09-04',
			status: 'P',
			hours: 8,
			overtime_hours: 1,
		});
		expect(data.summary).toMatchObject({
			present_days: 1,
			overtime_hours: 1,
			standard_hours: 8,
			total_hours: 9,
		});
		expect(data.hours.source).toBe('attendance');
		expect(calls.some((sql) => sql.includes('FROM employee_attendance'))).toBe(
			true
		);
		const projectSql = calls.find((sql) =>
			sql.includes('FROM logged_activity_assignments uaa')
		);
		expect(projectSql).not.toContain('uaa.user_id = ?');
		expect(projectParams).toEqual([7, 7]);
	});
});
