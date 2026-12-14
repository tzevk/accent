import { describe, expect, it } from 'vitest';
import type { TsDay } from '@/app/reports/timesheet-report/data-source';
import {
	classifyPayrollTime,
	payrollDaysConfirmable,
	payrollDayFingerprint,
	type PayrollTimeConfirmation,
} from './classify';

function day(overrides: Partial<TsDay> & { date: string }): TsDay {
	return {
		day: Number(overrides.date.slice(8, 10)),
		weekday: 'Mon',
		status: null,
		leave_days: 0,
		overtime_hours: 0,
		is_weekly_off: false,
		is_holiday: false,
		holiday_name: null,
		hours: 0,
		day_type: 'working',
		...overrides,
	};
}

function present(date: string, overtime = 0): TsDay {
	return day({ date, status: 'P', hours: 8, overtime_hours: overtime });
}

function confirmationFor(
	target: TsDay,
	overrides: Partial<PayrollTimeConfirmation> = {}
): PayrollTimeConfirmation {
	return {
		outcome: 'fallback',
		minutes: 480,
		input_fingerprint: payrollDayFingerprint({
			day: target,
			projectMinutes: 0,
			projectEvidence: [],
			inEmployment: true,
			standardMinutesPerDay: 480,
		}),
		confirmed_by: 42,
		confirmed_by_name: 'hr.admin',
		confirmed_at: '2026-03-01T10:00:00.000Z',
		note: null,
		...overrides,
	};
}

describe('classifyPayrollTime project days', () => {
	it('accepts Logged Hours minutes and splits overtime past eight hours', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [day({ date: '2026-03-02', status: 'P', hours: 8 })],
			projectMinutesByDate: { '2026-03-02': 601 },
			projectEvidenceByDate: {
				'2026-03-02': [
					{
						project_code: 'P-1',
						project_name: 'Bridge',
						activity_name: 'Survey',
						minutes: 601,
					},
				],
			},
			employmentStart: null,
			employmentEnd: null,
		});

		const [classified] = result.days;
		expect(classified.source).toBe('project');
		expect(classified.minutes).toBe(601);
		expect(classified.regular_minutes).toBe(480);
		expect(classified.overtime_minutes).toBe(121);
		expect(classified.blocker).toBeNull();
		expect(result.ready).toBe(true);
		expect(result.totals.payable_minutes).toBe(601);
		expect(result.totals.overtime_minutes).toBe(121);
	});

	it('keeps actual minutes but pays only qualifying daily excess', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [
				day({ date: '2026-03-02', status: 'P', hours: 8 }),
				day({ date: '2026-03-03', status: 'P', hours: 8 }),
			],
			projectMinutesByDate: { '2026-03-02': 600, '2026-03-03': 481 },
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.totals.regular_minutes).toBe(960);
		expect(result.totals.overtime_minutes).toBe(120);
		expect(result.totals.known_minutes).toBe(1081);
		expect(result.totals.payable_minutes).toBe(1080);
	});
});

describe('classifyPayrollTime attendance fallback', () => {
	it('withholds fallback minutes until HR confirms them', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [
				present('2026-03-02'),
				day({ date: '2026-03-03', status: 'HD', hours: 4 }),
			],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});

		expect(result.mode).toBe('attendance');
		expect(result.days[0].source).toBe('attendance_fallback');
		expect(result.days[0].candidate_minutes).toBe(480);
		expect(result.days[0].minutes).toBeNull();
		expect(result.days[0].blocker?.code).toBe('fallback_unconfirmed');
		expect(result.days[1].candidate_minutes).toBe(240);
		expect(result.ready).toBe(false);
		expect(result.totals.payable_minutes).toBeNull();
		expect(result.totals.known_minutes).toBe(0);
	});

	it('prices confirmed fallback minutes and keeps the confirmer as evidence', () => {
		const monday = present('2026-03-02');
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [monday],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
			confirmationsByDate: {
				'2026-03-02': confirmationFor(monday),
			},
		});

		expect(result.days[0].minutes).toBe(480);
		expect(result.days[0].confirmation_state).toBe('valid');
		expect(result.days[0].confirmation?.confirmed_by).toBe(42);
		expect(result.days[0].confirmation?.confirmed_by_name).toBe('hr.admin');
		expect(result.ready).toBe(true);
		expect(result.totals.payable_minutes).toBe(480);
	});

	it('includes the attendance overtime column in fallback candidates', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [present('2026-03-02', 1.5)],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.days[0].candidate_minutes).toBe(570);
	});

	it('invalidates a confirmation when an underlying input changes', () => {
		const monday = present('2026-03-02');
		const changed = present('2026-03-02', 1);
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [changed],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
			confirmationsByDate: { '2026-03-02': confirmationFor(monday) },
		});

		expect(result.days[0].confirmation_state).toBe('stale');
		expect(result.days[0].minutes).toBeNull();
		expect(result.days[0].candidate_minutes).toBe(540);
		expect(result.days[0].blocker?.message).toContain('stale');
		expect(result.ready).toBe(false);
	});

	it('lets HR confirm a genuine zero instead of fallback minutes', () => {
		const monday = present('2026-03-02');
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [monday],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
			confirmationsByDate: {
				'2026-03-02': confirmationFor(monday, { outcome: 'zero', minutes: 0 }),
			},
		});
		expect(result.days[0].source).toBe('confirmed_zero');
		expect(result.days[0].minutes).toBe(0);
		expect(result.ready).toBe(true);
	});
});

describe('classifyPayrollTime missing time', () => {
	it('never treats a day with no record as zero', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [day({ date: '2026-03-02' })],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.days[0].source).toBe('missing');
		expect(result.days[0].minutes).toBeNull();
		expect(result.days[0].blocker?.code).toBe('missing_time');
		expect(result.totals.payable_minutes).toBeNull();
	});

	it('flags presence without project time in a project month', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [
				present('2026-03-02'),
				day({ date: '2026-03-03', status: 'P', hours: 8 }),
			],
			projectMinutesByDate: { '2026-03-02': 480 },
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.mode).toBe('project');
		expect(result.days[1].source).toBe('missing');
		expect(result.days[1].blocker?.code).toBe('missing_project_time');
		expect(result.days[1].candidate_minutes).toBe(480);
		expect(payrollDaysConfirmable(result.days[1], 'fallback')).toBe(true);
		expect(payrollDaysConfirmable(result.days[1], 'zero')).toBe(true);
	});

	it('resolves a missing day only through a confirmed zero', () => {
		const missing = day({ date: '2026-03-02' });
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [missing],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
			confirmationsByDate: {
				'2026-03-02': confirmationFor(missing, {
					outcome: 'zero',
					minutes: 0,
				}),
			},
		});
		expect(result.days[0].source).toBe('confirmed_zero');
		expect(result.days[0].minutes).toBe(0);
		expect(result.ready).toBe(true);
	});
});

describe('classifyPayrollTime calendar and authored zero days', () => {
	it('treats weekly offs and holidays without a present mark as non-working', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [
				day({
					date: '2026-03-01',
					weekday: 'Sun',
					is_weekly_off: true,
					day_type: 'weekly_off',
				}),
				day({
					date: '2026-03-26',
					status: 'H',
					is_holiday: true,
					holiday_name: 'Festival',
					day_type: 'holiday',
				}),
			],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.days.map((d) => d.source)).toEqual([
			'non_working',
			'non_working',
		]);
		expect(result.ready).toBe(true);
		expect(result.totals.payable_minutes).toBe(0);
	});

	it('keeps authored absence and leave as evidence-backed zero worked minutes', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [
				day({ date: '2026-03-02', status: 'A' }),
				day({ date: '2026-03-03', status: 'PL', leave_days: 1 }),
			],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(result.days.map((d) => d.source)).toEqual([
			'attendance_zero',
			'attendance_zero',
		]);
		expect(result.days.map((d) => d.minutes)).toEqual([0, 0]);
		expect(result.ready).toBe(true);
	});

	it('excludes days outside employment without blocking the month', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [day({ date: '2026-03-02' }), present('2026-03-16')],
			projectMinutesByDate: { '2026-03-16': 480 },
			projectEvidenceByDate: {},
			employmentStart: '2026-03-16',
			employmentEnd: null,
		});
		expect(result.days[0].source).toBe('outside_employment');
		expect(result.days[0].minutes).toBe(0);
		expect(result.ready).toBe(true);
	});
});

describe('payrollDaysConfirmable', () => {
	it('only offers confirmation for unresolved fallback or missing days', () => {
		const result = classifyPayrollTime({
			month: '2026-03',
			days: [present('2026-03-02'), day({ date: '2026-03-03', status: 'A' })],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		});
		expect(payrollDaysConfirmable(result.days[0], 'fallback')).toBe(true);
		expect(payrollDaysConfirmable(result.days[0], 'zero')).toBe(true);
		expect(payrollDaysConfirmable(result.days[1], 'fallback')).toBe(false);
		expect(payrollDaysConfirmable(result.days[1], 'zero')).toBe(false);
	});
});
