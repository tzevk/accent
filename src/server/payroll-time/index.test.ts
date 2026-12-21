import { describe, expect, it } from 'vitest';
import type {
	TimesheetData,
	TsDay,
	TsProject,
} from '@/app/reports/timesheet-report/data-source';
import { buildPayrollTimeReview, PayrollTimeError } from './index';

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

function project(code: string, days: Record<string, number>): TsProject {
	const total = Object.values(days).reduce((a, b) => a + b, 0);
	return {
		project_id: 1,
		project_code: code,
		project_name: `${code} project`,
		activity_name: 'Survey',
		discipline_name: null,
		status: 'ONGOING',
		estimated_hours: 0,
		actual_hours: total,
		qty_assigned: 0,
		qty_completed: 0,
		start_date: null,
		due_date: null,
		days,
		total_hours: total,
	};
}

function timesheet(input: {
	days: TsDay[];
	projects: TsProject[];
}): TimesheetData {
	return {
		employee: {
			id: 9,
			employee_id: 'EMP009',
			name: 'Asha Rao',
			department: null,
			position: null,
			designation: null,
		},
		month: '2026-03',
		year: 2026,
		month_label: 'March 2026',
		days: input.days,
		holidays: [],
		projects: input.projects,
		summary: {
			present_days: 0,
			half_days: 0,
			weekly_offs: 0,
			holidays: 0,
			absent_days: 0,
			leave_days: 0,
			standard_hours: 0,
			overtime_hours: 0,
			total_hours: 0,
		},
		hours: {
			daily: {},
			normal: 0,
			overtime_daily: {},
			overtime: 0,
			total: 0,
			source: 'project',
		},
		settings: { standard_working_hours: 8, half_day_hours: 4 },
	};
}

const employed = {
	status: 'active',
	joining_date: '2024-01-01',
	hire_date: null,
	exit_date: null,
};

describe('buildPayrollTimeReview', () => {
	it('refuses an External Team Member timesheet from Employee payroll time', () => {
		const externalTimesheet: TimesheetData = {
			...timesheet({
				days: [day({ date: '2026-03-02', hours: 8 })],
				projects: [project('P-1', { '2026-03-02': 8 })],
			}),
			subject_kind: 'external',
			external: {
				user_id: 51,
				name: 'Vendor Worker',
				vendor_id: 9,
				vendor_name: 'Vendor Co',
			},
			employee: null,
		};

		expect(() =>
			buildPayrollTimeReview({
				timesheet: externalTimesheet,
				employment: employed,
				confirmationsByDate: {},
			})
		).toThrow(PayrollTimeError);
	});

	it('sums project minutes across projects and keeps per-project evidence', () => {
		const review = buildPayrollTimeReview({
			timesheet: timesheet({
				days: [day({ date: '2026-03-02', status: 'P', hours: 8 })],
				projects: [
					project('P-2', { '2026-03-02': 2.5 }),
					project('P-1', { '2026-03-02': 5.25 }),
				],
			}),
			employment: employed,
			confirmationsByDate: {},
		});

		const [classified] = review.days;
		expect(classified.source).toBe('project');
		expect(classified.minutes).toBe(465);
		expect(classified.evidence.projects).toEqual([
			{
				project_code: 'P-1',
				project_name: 'P-1 project',
				activity_name: 'Survey',
				minutes: 315,
			},
			{
				project_code: 'P-2',
				project_name: 'P-2 project',
				activity_name: 'Survey',
				minutes: 150,
			},
		]);
		expect(review.employee).toEqual({
			id: 9,
			employee_id: 'EMP009',
			name: 'Asha Rao',
		});
	});

	it('classifies payroll time at the fixed 480-minute split regardless of the Timesheet setting (#507)', () => {
		const ts = timesheet({
			days: [day({ date: '2026-03-02', status: 'P', hours: 10 })],
			projects: [project('P-1', { '2026-03-02': 10 })],
		});
		ts.settings.standard_working_hours = 10;
		const review = buildPayrollTimeReview({
			timesheet: ts,
			employment: employed,
			confirmationsByDate: {},
		});
		const [classified] = review.days;
		// Pricing splits every day at 480 minutes; the review must agree
		// even when the configurable Timesheet standard day is 10h.
		expect(classified.regular_minutes).toBe(480);
		expect(classified.overtime_minutes).toBe(120);
	});

	it('blocks the month when employment dates are present but invalid', () => {
		const review = buildPayrollTimeReview({
			timesheet: timesheet({
				days: [day({ date: '2026-03-02', status: 'P', hours: 8 })],
				projects: [project('P-1', { '2026-03-02': 8 })],
			}),
			employment: { ...employed, joining_date: 'not-a-date' },
			confirmationsByDate: {},
		});

		expect(review.employment.invalid).toBe(true);
		expect(review.blockers).toContainEqual(
			expect.objectContaining({ code: 'employment_dates_invalid' })
		);
		expect(review.ready).toBe(false);
		expect(review.totals.payable_minutes).toBeNull();
	});

	it('excludes days before joining from the review', () => {
		const review = buildPayrollTimeReview({
			timesheet: timesheet({
				days: [
					day({ date: '2026-03-02' }),
					day({ date: '2026-03-16', status: 'P', hours: 8 }),
				],
				projects: [project('P-1', { '2026-03-16': 8 })],
			}),
			employment: { ...employed, joining_date: '2026-03-16' },
			confirmationsByDate: {},
		});

		expect(review.days[0].source).toBe('outside_employment');
		expect(review.employment.start).toBe('2026-03-16');
		expect(review.ready).toBe(true);
		expect(review.totals.payable_minutes).toBe(480);
	});
});
