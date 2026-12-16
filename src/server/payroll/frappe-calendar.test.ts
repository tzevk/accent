import { describe, expect, it } from 'vitest';
import {
	calculateFrappePaymentCalendar,
	loadFrappePaymentCalendars,
	type FrappePaymentCalendarDb,
	type FrappePaymentCalendarMember,
	type FrappeUnpaidLeaveDay,
} from './frappe-calendar';

// August 2026 working days (Sundays 2/9/16/23/30 and the 2nd/4th Saturdays
// 8/22 are Weekly Offs), computed independently of the module under test.
const AUG_2026_WORKING_DAYS = [
	'2026-08-01',
	'2026-08-03',
	'2026-08-04',
	'2026-08-05',
	'2026-08-06',
	'2026-08-07',
	'2026-08-10',
	'2026-08-11',
	'2026-08-12',
	'2026-08-13',
	'2026-08-14',
	'2026-08-15',
	'2026-08-17',
	'2026-08-18',
	'2026-08-19',
	'2026-08-20',
	'2026-08-21',
	'2026-08-24',
	'2026-08-25',
	'2026-08-26',
	'2026-08-27',
	'2026-08-28',
	'2026-08-29',
	'2026-08-31',
];

describe('calculateFrappePaymentCalendar', () => {
	it('pays the full month working days when there is no leave', () => {
		const expected = {
			totalWorkingDays: 24,
			paymentDays: 24,
			partialEmployment: false,
			unpaidDays: 0,
			endDate: '2026-08-31',
		};
		expect(calculateFrappePaymentCalendar({ month: '2026-08' })).toEqual(
			expected
		);
		expect(calculateFrappePaymentCalendar({ month: '2026-08-01' })).toEqual(
			expected
		);
	});

	it('excludes Sundays and 2nd/4th Saturdays but pays other Saturdays', () => {
		const deducts = (date: string) =>
			calculateFrappePaymentCalendar({
				month: '2026-08',
				unpaidLeaveDays: [{ date, status: 'UL', leave_days: 1 }],
			});
		// 1st Saturday works, so an unpaid day there deducts.
		expect(deducts('2026-08-01').paymentDays).toBe(23);
		// 2nd Saturday, 4th Saturday and Sunday are Weekly Offs: no deduction.
		expect(deducts('2026-08-08').paymentDays).toBe(24);
		expect(deducts('2026-08-22').paymentDays).toBe(24);
		expect(deducts('2026-08-16').paymentDays).toBe(24);
	});

	it('excludes active holidays without double-counting a Sunday holiday', () => {
		const withHoliday = calculateFrappePaymentCalendar({
			month: '2026-08',
			holidays: ['2026-08-26', '2026-08-02'],
			unpaidLeaveDays: [{ date: '2026-08-26', status: 'UL', leave_days: 1 }],
		});
		expect(withHoliday.totalWorkingDays).toBe(23);
		expect(withHoliday.paymentDays).toBe(23);
		expect(withHoliday.unpaidDays).toBe(0);
	});

	it('clips inclusively at joining and relieving dates', () => {
		// Joins on a Sunday: the first paid day is Monday 17th, 12 remain.
		expect(
			calculateFrappePaymentCalendar({
				month: '2026-08',
				employmentStart: '2026-08-16',
			})
		).toMatchObject({
			totalWorkingDays: 24,
			paymentDays: 12,
			partialEmployment: true,
			endDate: '2026-08-31',
		});
		// Relieved on Thursday 20th: 16 working days up to and including it.
		expect(
			calculateFrappePaymentCalendar({
				month: '2026-08',
				employmentEnd: '2026-08-20',
			})
		).toMatchObject({
			paymentDays: 16,
			partialEmployment: true,
			endDate: '2026-08-20',
		});
		// Both bounds inside the month: Mon 10th to Thu 20th is 10 days.
		expect(
			calculateFrappePaymentCalendar({
				month: '2026-08',
				employmentStart: '2026-08-10',
				employmentEnd: '2026-08-20',
			}).paymentDays
		).toBe(10);
	});

	it('ignores unpaid leave outside the employment window', () => {
		const row = (date: string): FrappeUnpaidLeaveDay => ({
			date,
			status: 'UL',
			leave_days: 1,
		});
		// Friday 14th is before the Sunday 16th joining date.
		const beforeJoin = calculateFrappePaymentCalendar({
			month: '2026-08',
			employmentStart: '2026-08-16',
			unpaidLeaveDays: [row('2026-08-14'), row('2026-08-17')],
		});
		expect(beforeJoin.unpaidDays).toBe(1);
		expect(beforeJoin.paymentDays).toBe(11);
	});

	it('applies confirmed unpaid fractions from the attendance schema', () => {
		// Monday 2026-08-03 is a working day in a 24-working-day month.
		const cases: Array<{
			status: string;
			leaveDays: unknown;
			unpaidDays: number;
			paymentDays: number;
		}> = [
			{ status: 'UL', leaveDays: 1, unpaidDays: 1, paymentDays: 23 },
			{ status: 'UL', leaveDays: 0.5, unpaidDays: 0.5, paymentDays: 23.5 },
			{ status: 'UL', leaveDays: '0.5', unpaidDays: 0.5, paymentDays: 23.5 },
			{ status: 'LWP', leaveDays: null, unpaidDays: 1, paymentDays: 23 },
			{ status: 'LWP', leaveDays: undefined, unpaidDays: 1, paymentDays: 23 },
			{ status: 'HD', leaveDays: 0.5, unpaidDays: 0.5, paymentDays: 23.5 },
			// Legacy HD (NULL fraction) keeps the unpaid-half deduction.
			{ status: 'HD', leaveDays: null, unpaidDays: 0.5, paymentDays: 23.5 },
			{ status: 'HD', leaveDays: 0, unpaidDays: 0, paymentDays: 24 },
			{ status: ' ul ', leaveDays: 1, unpaidDays: 1, paymentDays: 23 },
			{ status: 'PL', leaveDays: 1, unpaidDays: 0, paymentDays: 24 },
			{ status: 'P', leaveDays: null, unpaidDays: 0, paymentDays: 24 },
			// A bare Absent flag is not confirmed unpaid leave.
			{ status: 'A', leaveDays: 1, unpaidDays: 0, paymentDays: 24 },
		];
		for (const testCase of cases) {
			const result = calculateFrappePaymentCalendar({
				month: '2026-08',
				unpaidLeaveDays: [
					{
						date: '2026-08-03',
						status: testCase.status,
						leave_days: testCase.leaveDays,
					},
				],
			});
			expect(result.unpaidDays).toBe(testCase.unpaidDays);
			expect(result.paymentDays).toBe(testCase.paymentDays);
		}
	});

	it('never lets payment days go below zero', () => {
		const result = calculateFrappePaymentCalendar({
			month: '2026-08',
			unpaidLeaveDays: AUG_2026_WORKING_DAYS.map((date) => ({
				date,
				status: 'UL',
				leave_days: 1,
			})),
		});
		expect(result.paymentDays).toBe(0);
		expect(result.unpaidDays).toBe(24);
	});

	it('pays nothing when employment ended before the month', () => {
		expect(
			calculateFrappePaymentCalendar({
				month: '2026-08',
				employmentStart: '2026-07-01',
				employmentEnd: '2026-07-31',
				unpaidLeaveDays: [{ date: '2026-08-03', status: 'UL', leave_days: 1 }],
			})
		).toEqual({
			totalWorkingDays: 24,
			paymentDays: 0,
			partialEmployment: true,
			unpaidDays: 0,
			endDate: '2026-07-31',
		});
	});

	it('handles leap and non-leap February month bounds', () => {
		expect(calculateFrappePaymentCalendar({ month: '2024-02' })).toMatchObject({
			totalWorkingDays: 23,
			paymentDays: 23,
			endDate: '2024-02-29',
		});
		expect(calculateFrappePaymentCalendar({ month: '2026-02' })).toMatchObject({
			totalWorkingDays: 22,
			paymentDays: 22,
			endDate: '2026-02-28',
		});
	});

	it('rejects malformed months and employment dates instead of guessing', () => {
		expect(() => calculateFrappePaymentCalendar({ month: '2026-13' })).toThrow(
			/Invalid payroll month/
		);
		expect(() =>
			calculateFrappePaymentCalendar({ month: '2026-08-02' })
		).toThrow(/Invalid payroll month/);
		expect(() =>
			calculateFrappePaymentCalendar({
				month: '2026-08',
				employmentStart: '2026-02-30',
			})
		).toThrow(/employment_start/);
	});
});

interface RecordedCall {
	sql: string;
	params: Array<string | number | boolean | null>;
}

interface FakeDbOptions {
	holidays?: unknown[];
	attendance?: unknown[];
	failHolidays?: boolean;
	failAttendance?: boolean;
	malformed?: 'holidays' | 'attendance';
}

function fakeDb(options: FakeDbOptions = {}) {
	const calls: RecordedCall[] = [];
	const db: FrappePaymentCalendarDb = {
		execute: async (sql, params = []) => {
			calls.push({ sql, params });
			if (sql.includes('FROM holiday_master')) {
				if (options.failHolidays) throw new Error('holiday read failed');
				if (options.malformed === 'holidays') {
					return {} as unknown as [unknown, unknown];
				}
				return [options.holidays ?? [], []];
			}
			if (sql.includes('FROM employee_attendance')) {
				if (options.failAttendance) {
					throw new Error('attendance read failed');
				}
				if (options.malformed === 'attendance') {
					return {} as unknown as [unknown, unknown];
				}
				return [options.attendance ?? [], []];
			}
			throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
		},
	};
	return { db, calls };
}

function member(
	overrides: Partial<FrappePaymentCalendarMember> = {}
): FrappePaymentCalendarMember {
	return {
		employee_id: 1,
		employment_start: null,
		employment_end: null,
		...overrides,
	};
}

describe('loadFrappePaymentCalendars', () => {
	it('batches holiday and attendance reads for every member', async () => {
		const { db, calls } = fakeDb({
			holidays: [{ date: '2026-08-26' }],
			attendance: [
				// DECIMAL fractions arrive as strings from mysql2.
				{
					employee_id: 1,
					attendance_date: '2026-08-03',
					status: 'UL',
					leave_days: '0.5',
				},
				// On the holiday: already non-working, must not deduct again.
				{
					employee_id: 1,
					attendance_date: '2026-08-26',
					status: 'UL',
					leave_days: 1,
				},
				// Before employee 2 joined on 2026-08-16: clipped away.
				{
					employee_id: 2,
					attendance_date: '2026-08-14',
					status: 'UL',
					leave_days: 1,
				},
				{
					employee_id: 2,
					attendance_date: '2026-08-17',
					status: 'HD',
					leave_days: null,
				},
			],
		});

		const calendars = await loadFrappePaymentCalendars(db, '2026-08', [
			member({ employee_id: 1 }),
			member({ employee_id: 2, employment_start: '2026-08-16' }),
			// A duplicate roster row must not widen the batch.
			member({ employee_id: 2, employment_start: '2026-08-16' }),
		]);

		expect(calendars.get(1)).toEqual({
			totalWorkingDays: 23,
			paymentDays: 22.5,
			partialEmployment: false,
			unpaidDays: 0.5,
			endDate: '2026-08-31',
		});
		expect(calendars.get(2)).toEqual({
			totalWorkingDays: 23,
			paymentDays: 10.5,
			partialEmployment: true,
			unpaidDays: 0.5,
			endDate: '2026-08-31',
		});

		expect(calls).toHaveLength(2);
		expect(calls[0].params).toEqual(['2026-08-01', '2026-08-31']);
		expect(calls[0].sql).toContain('is_active = 1');
		expect(calls[0].sql).toContain('COALESCE(is_optional, 0) = 0');
		expect(calls[1].params).toEqual([1, 2, '2026-08-01', '2026-08-31']);
		expect(calls[1].sql).toContain("status IN ('UL', 'LWP', 'HD')");
	});

	it('reads nothing for an empty roster', async () => {
		const { db, calls } = fakeDb({
			failHolidays: true,
			failAttendance: true,
		});
		const calendars = await loadFrappePaymentCalendars(db, '2026-08', []);
		expect(calendars.size).toBe(0);
		expect(calls).toHaveLength(0);
	});

	it('propagates database errors instead of returning empty calendars', async () => {
		await expect(
			loadFrappePaymentCalendars(fakeDb({ failHolidays: true }).db, '2026-08', [
				member(),
			])
		).rejects.toThrow('holiday read failed');
		await expect(
			loadFrappePaymentCalendars(
				fakeDb({ failAttendance: true }).db,
				'2026-08',
				[member()]
			)
		).rejects.toThrow('attendance read failed');
	});

	it('refuses malformed query results instead of treating them as empty', async () => {
		await expect(
			loadFrappePaymentCalendars(
				fakeDb({ malformed: 'holidays' }).db,
				'2026-08',
				[member()]
			)
		).rejects.toThrow(/Unexpected holiday_master query result/);
		await expect(
			loadFrappePaymentCalendars(
				fakeDb({ malformed: 'attendance' }).db,
				'2026-08',
				[member()]
			)
		).rejects.toThrow(/Unexpected employee_attendance query result/);
	});

	it('rejects an invalid member id before reading', async () => {
		const { db, calls } = fakeDb();
		await expect(
			loadFrappePaymentCalendars(db, '2026-08', [member({ employee_id: 0 })])
		).rejects.toThrow(/employee_id/);
		expect(calls).toHaveLength(0);
	});
});
