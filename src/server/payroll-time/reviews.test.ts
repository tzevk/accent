import { describe, expect, it } from 'vitest';
import type { TsDay } from '@/app/reports/timesheet-report/data-source';
import { classifyPayrollTime, type PayrollTimeDay } from './classify';
import {
	confirmationMinutes,
	PayrollTimeError,
	selectConfirmationTargets,
} from './reviews';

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

function classifiedMonth(): PayrollTimeDay[] {
	return classifyPayrollTime({
		month: '2026-03',
		days: [
			day({ date: '2026-03-02', status: 'P', hours: 8 }),
			day({ date: '2026-03-03' }),
			day({ date: '2026-03-04', status: 'A' }),
		],
		projectMinutesByDate: {},
		projectEvidenceByDate: {},
		employmentStart: null,
		employmentEnd: null,
	}).days;
}

describe('selectConfirmationTargets', () => {
	it('bulk fallback targets every day carrying a candidate', () => {
		const targets = selectConfirmationTargets(
			classifiedMonth(),
			'fallback',
			undefined
		);
		expect(targets.map((d) => d.date)).toEqual(['2026-03-02']);
	});

	it('bulk zero targets only missing days, never fallback days', () => {
		const targets = selectConfirmationTargets(
			classifiedMonth(),
			'zero',
			undefined
		);
		expect(targets.map((d) => d.date)).toEqual(['2026-03-03']);
	});

	it('a dated zero may still zero a fallback day deliberately', () => {
		const targets = selectConfirmationTargets(
			classifiedMonth(),
			'zero',
			'2026-03-02'
		);
		expect(targets.map((d) => d.date)).toEqual(['2026-03-02']);
	});

	it('refuses a day that is not confirmable for the outcome', () => {
		expect(() =>
			selectConfirmationTargets(classifiedMonth(), 'fallback', '2026-03-03')
		).toThrowError(PayrollTimeError);
		try {
			selectConfirmationTargets(classifiedMonth(), 'fallback', '2026-03-03');
		} catch (error) {
			expect(error).toMatchObject({ status: 422, code: 'day_not_confirmable' });
		}
	});

	it('refuses a bulk confirmation with nothing waiting', () => {
		const resolved = classifyPayrollTime({
			month: '2026-03',
			days: [day({ date: '2026-03-02', status: 'A' })],
			projectMinutesByDate: {},
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
		}).days;
		expect(() =>
			selectConfirmationTargets(resolved, 'zero', undefined)
		).toThrowError(PayrollTimeError);
	});
});

describe('confirmationMinutes', () => {
	it('accepts the candidate for fallback and zero for zero', () => {
		expect(confirmationMinutes(480, 'fallback')).toBe(480);
		expect(confirmationMinutes(480, 'zero')).toBe(0);
		expect(confirmationMinutes(null, 'zero')).toBe(0);
	});
});
