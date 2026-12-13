import { describe, expect, it } from 'vitest';
import type { SalaryPayTerms } from '@/lib/salary-pay-terms';
import type {
	TimesheetData,
	TsDay,
} from '@/app/reports/timesheet-report/data-source';
import { classifyPayrollTime } from './classify';
import {
	buildOvertimePreview,
	OVERTIME_SPLIT_MINUTES_PER_DAY,
	type OvertimePreviewDayInput,
} from './overtime';
import { buildPayrollTimeReview } from './index';

function dayInput(
	overrides: Partial<OvertimePreviewDayInput> & { date: string }
): OvertimePreviewDayInput {
	return {
		source: 'project',
		minutes: 480,
		candidate_minutes: null,
		blocker: null,
		confirmation_state: 'none',
		evidence: { projects: [] },
		...overrides,
	};
}

function monthlyTerms(
	overrides: Partial<SalaryPayTerms> = {}
): SalaryPayTerms {
	return {
		pay_basis: 'monthly',
		monthly_earnings: 40000,
		hourly_wage: null,
		overtime_rate: 300,
		legacy: false,
		complete: true,
		missing_fields: [],
		conflicting_fields: [],
		...overrides,
	};
}

function hourlyTerms(overrides: Partial<SalaryPayTerms> = {}): SalaryPayTerms {
	return {
		pay_basis: 'hourly',
		monthly_earnings: null,
		hourly_wage: 200,
		overtime_rate: 300,
		legacy: false,
		complete: true,
		missing_fields: [],
		conflicting_fields: [],
		...overrides,
	};
}

function preview(
	days: OvertimePreviewDayInput[],
	payTerms: SalaryPayTerms = monthlyTerms()
) {
	return buildOvertimePreview({ month: '2026-03', days, payTerms });
}

describe('buildOvertimePreview daily split', () => {
	it('splits at a fixed 480 minutes regardless of the profile standard day', () => {
		expect(OVERTIME_SPLIT_MINUTES_PER_DAY).toBe(480);
		// The classifier used a 9-hour standard day for this review; the
		// overtime preview must still split at eight hours.
		const classified = classifyPayrollTime({
			month: '2026-03',
			days: [
				{
					date: '2026-03-02',
					day: 2,
					weekday: 'Mon',
					status: 'P',
					leave_days: 0,
					overtime_hours: 0,
					is_weekly_off: false,
					is_holiday: false,
					holiday_name: null,
					hours: 9,
					day_type: 'working',
				} satisfies TsDay,
			],
			projectMinutesByDate: { '2026-03-02': 600 },
			projectEvidenceByDate: {},
			employmentStart: null,
			employmentEnd: null,
			standardMinutesPerDay: 540,
		});
		expect(classified.days[0].regular_minutes).toBe(540);

		const result = preview(classified.days, monthlyTerms());
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(120);
		expect(result.totals.overtime_minutes).toBe(120);
	});

	it('prices exactly 8h as regular time with no overtime', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 480 })]);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(0);
		expect(result.days[0].overtime_amount).toBe(0);
		expect(result.totals.overtime_amount).toBe(0);
		expect(result.ready).toBe(true);
	});

	it('prices 8h01 as one overtime minute with no two-hour gate', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 481 })]);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(1);
		// 1 minute at ₹300/hour.
		expect(result.days[0].overtime_amount).toBe(5);
		expect(result.totals.overtime_amount).toBe(5);
	});

	it('adds ₹600 overtime for a 10h day at ₹300 for monthly staff', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			monthlyTerms()
		);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(120);
		expect(result.days[0].overtime_amount).toBe(600);
		expect(result.totals.overtime_amount).toBe(600);
		// Monthly regular pay is day-based earnings (#508), never hourly.
		expect(result.days[0].regular_amount).toBeNull();
		expect(result.totals.regular_amount).toBeNull();
	});

	it('prices 11h for hourly staff as regular plus overtime', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 660 })],
			hourlyTerms()
		);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(180);
		// 8h × ₹200 regular, 3h × ₹300 overtime.
		expect(result.days[0].regular_amount).toBe(1600);
		expect(result.days[0].overtime_amount).toBe(900);
		expect(result.totals.regular_amount).toBe(1600);
		expect(result.totals.overtime_amount).toBe(900);
	});

	it('does not let a shorter next day cancel overtime (no monthly netting)', () => {
		const result = preview([
			dayInput({ date: '2026-03-02', minutes: 600 }),
			dayInput({ date: '2026-03-03', minutes: 240 }),
		]);
		expect(result.totals.regular_minutes).toBe(720);
		expect(result.totals.overtime_minutes).toBe(120);
		expect(result.totals.overtime_amount).toBe(600);
	});

	it('sums split projects on one Timesheet day before splitting', () => {
		const tsDay: TsDay = {
			date: '2026-03-02',
			day: 2,
			weekday: 'Mon',
			status: 'P',
			leave_days: 0,
			overtime_hours: 0,
			is_weekly_off: false,
			is_holiday: false,
			holiday_name: null,
			hours: 8,
			day_type: 'working',
		};
		const tsProject = (
			project_code: string,
			project_name: string,
			activity_name: string
		) => ({
			project_id: 1,
			project_code,
			project_name,
			activity_name,
			discipline_name: null,
			status: 'ONGOING',
			estimated_hours: 0,
			actual_hours: 5,
			qty_assigned: 0,
			qty_completed: 0,
			start_date: null,
			due_date: null,
			days: { '2026-03-02': 5 },
			total_hours: 5,
		});
		const timesheet: TimesheetData = {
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
			days: [tsDay],
			holidays: [],
			projects: [
				tsProject('P-1', 'Bridge', 'Survey'),
				tsProject('P-2', 'Depot', 'Design'),
			],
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
		const review = buildPayrollTimeReview({
			timesheet,
			employment: {
				status: 'active',
				joining_date: '2024-01-01',
				hire_date: null,
				exit_date: null,
			},
			confirmationsByDate: {},
		});

		const result = buildOvertimePreview({
			month: review.month,
			employee: review.employee,
			days: review.days,
			payTerms: monthlyTerms(),
		});
		expect(result.days[0].minutes).toBe(600);
		expect(result.days[0].projects).toHaveLength(2);
		expect(result.days[0].overtime_minutes).toBe(120);
		expect(result.totals.overtime_amount).toBe(600);
	});
});

describe('buildOvertimePreview blockers', () => {
	it('flags unreviewed fallback time and previews its candidate split', () => {
		const result = preview([
			dayInput({
				date: '2026-03-02',
				source: 'attendance_fallback',
				minutes: null,
				candidate_minutes: 570,
				blocker: {
					code: 'fallback_unconfirmed',
					message:
						'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
				},
			}),
		]);
		const [day] = result.days;
		expect(day.needs_review).toBe(true);
		expect(day.regular_minutes).toBeNull();
		expect(day.overtime_minutes).toBeNull();
		expect(day.candidate_regular_minutes).toBe(480);
		expect(day.candidate_overtime_minutes).toBe(90);
		// 90 candidate overtime minutes at ₹300/hour, shown but not priced.
		expect(day.candidate_overtime_amount).toBe(450);
		expect(day.overtime_amount).toBeNull();
		expect(result.totals.payable_minutes).toBeNull();
		expect(result.ready).toBe(false);
		expect(result.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'fallback_unconfirmed',
					date: '2026-03-02',
				}),
			])
		);
	});

	it('blocks overtime pricing when the overtime rate is missing', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			monthlyTerms({ overtime_rate: null, complete: false })
		);
		expect(result.days[0].overtime_amount).toBeNull();
		expect(result.totals.overtime_amount).toBeNull();
		expect(result.ready).toBe(false);
		expect(result.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'overtime_rate_missing' }),
			])
		);
	});

	it('needs no overtime rate when there is no overtime', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 480 })],
			monthlyTerms({ overtime_rate: null, complete: false })
		);
		expect(result.totals.overtime_amount).toBe(0);
		expect(
			result.blockers.some((b) => b.code === 'overtime_rate_missing')
		).toBe(false);
	});

	it('names missing pay-basis terms for each basis', () => {
		const legacy = preview(
			[dayInput({ date: '2026-03-02', minutes: 480 })],
			{
				pay_basis: null,
				monthly_earnings: null,
				hourly_wage: null,
				overtime_rate: 300,
				legacy: true,
				complete: false,
				missing_fields: ['pay_basis'],
				conflicting_fields: [],
			}
		);
		expect(legacy.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pay_basis_missing' }),
			])
		);

		const hourlyNoWage = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			hourlyTerms({ hourly_wage: null, complete: false })
		);
		expect(hourlyNoWage.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'hourly_wage_missing' }),
			])
		);
		// Overtime is still priced from its own rate.
		expect(hourlyNoWage.totals.overtime_amount).toBe(600);
		expect(hourlyNoWage.totals.regular_amount).toBeNull();

		const monthlyNoEarnings = preview(
			[dayInput({ date: '2026-03-02', minutes: 480 })],
			monthlyTerms({ monthly_earnings: null, complete: false })
		);
		expect(monthlyNoEarnings.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'monthly_earnings_missing' }),
			])
		);
	});

	it('names conflicting pay-basis amounts instead of guessing a basis', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 480 })],
			monthlyTerms({ hourly_wage: 200, conflicting_fields: ['hourly_wage'] })
		);
		expect(result.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pay_basis_conflicting' }),
			])
		);
		expect(result.ready).toBe(false);
	});

	it('rounds each day overtime amount half-up to paise', () => {
		// 1 minute at ₹200/hour = ₹3.333… → ₹3.33.
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 481 })],
			monthlyTerms({ overtime_rate: 200 })
		);
		expect(result.days[0].overtime_amount).toBe(3.33);
		expect(result.totals.overtime_amount).toBe(3.33);
	});
});

describe('buildOvertimePreview hourly earnings (#509)', () => {
	it('shows ₹1,600 regular and ₹600 overtime for a 10h day at ₹200/₹300', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			hourlyTerms()
		);
		expect(result.ready).toBe(true);
		expect(result.time_ready).toBe(true);
		expect(result.days[0].regular_hours).toBe(8);
		expect(result.days[0].overtime_hours).toBe(2);
		expect(result.days[0].regular_amount).toBe(1600);
		expect(result.days[0].overtime_amount).toBe(600);
		expect(result.days[0].total_amount).toBe(2200);
		expect(result.totals.payable_hours).toBe(10);
		expect(result.totals.regular_hours).toBe(8);
		expect(result.totals.overtime_hours).toBe(2);
		expect(result.totals.regular_amount).toBe(1600);
		expect(result.totals.overtime_amount).toBe(600);
		// Reusable combined hourly earnings for generation (#510).
		expect(result.totals.total_amount).toBe(2200);
	});

	it('prices fractional hours at each rate exactly once', () => {
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 450 }),
				dayInput({ date: '2026-03-03', minutes: 585 }),
			],
			hourlyTerms()
		);
		// 7.5h regular at ₹200; no overtime.
		expect(result.days[0].regular_hours).toBe(7.5);
		expect(result.days[0].regular_amount).toBe(1500);
		expect(result.days[0].overtime_amount).toBe(0);
		expect(result.days[0].total_amount).toBe(1500);
		// 8h regular (₹1,600) + 1.75h overtime at ₹300 (₹525).
		expect(result.days[1].regular_hours).toBe(8);
		expect(result.days[1].overtime_hours).toBe(1.75);
		expect(result.days[1].regular_amount).toBe(1600);
		expect(result.days[1].overtime_amount).toBe(525);
		expect(result.totals.payable_hours).toBe(17.25);
		expect(result.totals.regular_amount).toBe(3100);
		expect(result.totals.overtime_amount).toBe(525);
		expect(result.totals.total_amount).toBe(3625);
	});

	it('matches the pinned Frappe timesheet example: rate × fractional hours', () => {
		// Frappe HRMS 5853ecbd (v16.60.3): hour_rate 50 × 2 working hours
		// = 100 (`test_salary_slip_from_timesheet`), and its total working
		// hours are a float sum (`add_timesheet_earning_component`).
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 120 }),
				dayInput({ date: '2026-03-03', minutes: 150 }),
			],
			hourlyTerms({ hourly_wage: 50, overtime_rate: 300 })
		);
		expect(result.days[0].regular_amount).toBe(100);
		expect(result.days[0].total_amount).toBe(100);
		// 2.5 fractional hours at ₹50.
		expect(result.days[1].regular_hours).toBe(2.5);
		expect(result.days[1].regular_amount).toBe(125);
		expect(result.totals.total_amount).toBe(225);
	});

	it('rounds half-up per day, so visible day amounts add up to the month', () => {
		// 1 overtime minute at ₹199.50/hour = ₹3.325 → ₹3.33 half-up.
		// Two such days total ₹6.66 (sum of rounded days), never a
		// whole-month rounding of ₹6.65.
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 481 }),
				dayInput({ date: '2026-03-03', minutes: 481 }),
			],
			hourlyTerms({ hourly_wage: 200, overtime_rate: 199.5 })
		);
		expect(result.days[0].overtime_amount).toBe(3.33);
		expect(result.days[1].overtime_amount).toBe(3.33);
		expect(result.totals.overtime_amount).toBe(6.66);
		expect(result.totals.regular_amount).toBe(3200);
		expect(result.totals.total_amount).toBe(3206.66);
	});

	it('treats a confirmed zero as valid priced time', () => {
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 600 }),
				dayInput({
					date: '2026-03-03',
					source: 'confirmed_zero',
					minutes: 0,
				}),
			],
			hourlyTerms()
		);
		expect(result.days[1].regular_hours).toBe(0);
		expect(result.days[1].overtime_hours).toBe(0);
		expect(result.days[1].regular_amount).toBe(0);
		expect(result.days[1].overtime_amount).toBe(0);
		expect(result.days[1].total_amount).toBe(0);
		expect(result.time_ready).toBe(true);
		expect(result.ready).toBe(true);
		expect(result.totals.payable_minutes).toBe(600);
		expect(result.totals.total_amount).toBe(2200);
	});

	it('blocks hourly pricing while time is unresolved, showing candidate regular pay for review', () => {
		const result = preview(
			[
				dayInput({
					date: '2026-03-02',
					source: 'attendance_fallback',
					minutes: null,
					candidate_minutes: 600,
					blocker: {
						code: 'fallback_unconfirmed',
						message:
							'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
					},
				}),
			],
			hourlyTerms()
		);
		const [day] = result.days;
		// Candidate breakdown is for review only, never priced settlements.
		expect(day.candidate_regular_amount).toBe(1600);
		expect(day.candidate_overtime_amount).toBe(600);
		expect(day.regular_amount).toBeNull();
		expect(day.overtime_amount).toBeNull();
		expect(day.total_amount).toBeNull();
		expect(result.totals.payable_hours).toBeNull();
		expect(result.totals.regular_amount).toBeNull();
		expect(result.totals.overtime_amount).toBeNull();
		expect(result.totals.total_amount).toBeNull();
		expect(result.ready).toBe(false);
	});

	it('applies no proration or second absence deduction to hourly earnings', () => {
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 600 }),
				dayInput({
					date: '2026-03-03',
					source: 'attendance_zero',
					minutes: 0,
				}),
			],
			hourlyTerms()
		);
		// The authored zero day contributes nothing and subtracts nothing:
		// the priced day alone determines hourly earnings.
		expect(result.totals.regular_amount).toBe(1600);
		expect(result.totals.overtime_amount).toBe(600);
		expect(result.totals.total_amount).toBe(2200);
	});

	it('leaves the combined total unset for monthly agreements', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			monthlyTerms()
		);
		expect(result.days[0].total_amount).toBeNull();
		expect(result.totals.total_amount).toBeNull();
		// Monthly overtime stays separately priced on top of day earnings.
		expect(result.totals.overtime_amount).toBe(600);
	});
});
