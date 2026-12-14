import { describe, expect, it } from 'vitest';
import type { SalaryPayTerms } from '@/lib/salary-pay-terms';
import type {
	TimesheetData,
	TsDay,
} from '@/app/reports/timesheet-report/data-source';
import { classifyPayrollTime } from './classify';
import {
	buildOvertimePreview,
	eligibleOvertimeMinutes,
	normalHourlyRate,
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

function monthlyTerms(overrides: Partial<SalaryPayTerms> = {}): SalaryPayTerms {
	return {
		pay_basis: 'monthly',
		// ₹17,600 over 22 days × 8 hours = ₹100/hour.
		monthly_earnings: 17600,
		hourly_wage: null,
		overtime_rate: null,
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
		overtime_rate: null,
		legacy: false,
		complete: true,
		missing_fields: [],
		conflicting_fields: [],
		...overrides,
	};
}

function preview(
	days: OvertimePreviewDayInput[],
	payTerms: SalaryPayTerms = monthlyTerms(),
	scheduledDays = 22
) {
	return buildOvertimePreview({
		month: '2026-03',
		days,
		payTerms,
		scheduledDays,
	});
}

function fallbackDay(candidateMinutes: number): OvertimePreviewDayInput {
	return dayInput({
		date: '2026-03-02',
		source: 'attendance_fallback',
		minutes: null,
		candidate_minutes: candidateMinutes,
		blocker: {
			code: 'fallback_unconfirmed',
			message:
				'2026-03-02: attendance fallback time needs HR confirmation before it can be priced',
		},
	});
}

describe('eligibleOvertimeMinutes', () => {
	it('records but does not pay a daily excess below two hours', () => {
		expect(eligibleOvertimeMinutes(0)).toBe(0);
		expect(eligibleOvertimeMinutes(480)).toBe(0);
		expect(eligibleOvertimeMinutes(481)).toBe(0);
		expect(eligibleOvertimeMinutes(599)).toBe(0);
	});

	it('pays the entire excess from two hours', () => {
		expect(eligibleOvertimeMinutes(600)).toBe(120);
		expect(eligibleOvertimeMinutes(601)).toBe(121);
		expect(eligibleOvertimeMinutes(720)).toBe(240);
	});
});

describe('normalHourlyRate', () => {
	it('uses the Hourly wage for hourly agreements', () => {
		expect(normalHourlyRate(hourlyTerms(), 22)).toBe(200);
		expect(normalHourlyRate(hourlyTerms(), undefined)).toBe(200);
		expect(normalHourlyRate(hourlyTerms({ hourly_wage: 0 }))).toBe(0);
		expect(normalHourlyRate(hourlyTerms({ hourly_wage: null }))).toBeNull();
	});

	it('spreads Monthly earnings over scheduled days at eight hours each', () => {
		const rate = normalHourlyRate(
			monthlyTerms({ monthly_earnings: 40000 }),
			22
		);
		expect(rate).not.toBeNull();
		expect(rate).toBeCloseTo(40000 / (22 * 8), 10);
		// The rate is not prematurely rounded to paise.
		expect(rate).not.toBe(227.27);
	});

	it('needs scheduled working days to derive a monthly rate', () => {
		expect(normalHourlyRate(monthlyTerms())).toBeNull();
		expect(normalHourlyRate(monthlyTerms(), 0)).toBeNull();
		expect(normalHourlyRate(monthlyTerms(), -1)).toBeNull();
		expect(normalHourlyRate(monthlyTerms(), 22)).toBe(100);
	});

	it('has no rate without a Pay Basis or Monthly earnings', () => {
		expect(normalHourlyRate(monthlyTerms({ pay_basis: null }), 22)).toBeNull();
		expect(
			normalHourlyRate(monthlyTerms({ monthly_earnings: null }), 22)
		).toBeNull();
	});
});

describe('buildOvertimePreview daily eligibility', () => {
	it.each([
		[480, 0, 1600],
		[540, 0, 1600],
		[599, 0, 1600],
		[600, 120, 2000],
		[630, 150, 2100],
		[720, 240, 2400],
	])(
		'prices %i recorded minutes at the normal wage',
		(minutes, eligible, total) => {
			const result = preview(
				[dayInput({ date: '2026-03-02', minutes })],
				hourlyTerms()
			);
			expect(result.totals.known_minutes).toBe(minutes);
			expect(result.totals.overtime_minutes).toBe(eligible);
			expect(result.totals.total_amount).toBe(total);
		}
	);

	it('does not pool two one-hour excesses on separate days', () => {
		const result = preview(
			['2026-03-02', '2026-03-03'].map((date) =>
				dayInput({ date, minutes: 540 })
			),
			hourlyTerms()
		);
		expect(result.totals.overtime_minutes).toBe(0);
		expect(result.totals.total_amount).toBe(3200);
	});
	it('splits at a fixed 480 minutes regardless of the profile standard day', () => {
		expect(OVERTIME_SPLIT_MINUTES_PER_DAY).toBe(480);
		// A nine-hour profile must not move the payroll split in review or preview.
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
		expect(classified.days[0].regular_minutes).toBe(480);
		expect(classified.days[0].overtime_minutes).toBe(120);

		const result = preview(classified.days);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(120);
		expect(result.totals.overtime_minutes).toBe(120);
		expect(result.totals.payable_minutes).toBe(600);
	});

	it('prices exactly 8h as regular time with no overtime', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 480 })]);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(0);
		expect(result.days[0].overtime_amount).toBe(0);
		expect(result.totals.overtime_amount).toBe(0);
		expect(result.ready).toBe(true);
	});

	it('leaves 8h01 recorded but unpaid', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 481 })]);
		expect(result.days[0].minutes).toBe(481);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(0);
		expect(result.days[0].overtime_amount).toBe(0);
		expect(result.totals.overtime_minutes).toBe(0);
		expect(result.totals.known_minutes).toBe(481);
		expect(result.totals.payable_minutes).toBe(480);
	});

	it('pays from exactly two hours of excess', () => {
		const below = preview([dayInput({ date: '2026-03-02', minutes: 599 })]);
		expect(below.days[0].overtime_minutes).toBe(0);

		const at = preview([dayInput({ date: '2026-03-02', minutes: 600 })]);
		expect(at.days[0].overtime_minutes).toBe(120);
		// 2h at ₹100/hour normal rate.
		expect(at.days[0].overtime_amount).toBe(200);
	});

	it('prices every minute of excess past the threshold', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 601 })]);
		expect(result.days[0].overtime_minutes).toBe(121);
		// 121 minutes at ₹100/hour = ₹201.666… → ₹201.67.
		expect(result.days[0].overtime_amount).toBe(201.67);
	});

	it('does not let a shorter next day cancel overtime (no monthly netting)', () => {
		const result = preview([
			dayInput({ date: '2026-03-02', minutes: 600 }),
			dayInput({ date: '2026-03-03', minutes: 240 }),
		]);
		expect(result.totals.regular_minutes).toBe(720);
		expect(result.totals.overtime_minutes).toBe(120);
		expect(result.totals.overtime_amount).toBe(200);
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
			scheduledDays: 22,
		});
		expect(result.days[0].minutes).toBe(600);
		expect(result.days[0].projects).toHaveLength(2);
		expect(result.days[0].overtime_minutes).toBe(120);
		expect(result.totals.overtime_amount).toBe(200);
	});
});

describe('buildOvertimePreview candidates', () => {
	it('previews a candidate split but never prices an unreviewed day', () => {
		const result = preview([fallbackDay(600)], hourlyTerms());
		const [day] = result.days;
		expect(day.needs_review).toBe(true);
		expect(day.regular_minutes).toBeNull();
		expect(day.overtime_minutes).toBeNull();
		expect(day.candidate_regular_minutes).toBe(480);
		expect(day.candidate_overtime_minutes).toBe(120);
		expect(day.candidate_regular_amount).toBe(1600);
		// 120 candidate overtime minutes at ₹200/hour, shown but not priced.
		expect(day.candidate_overtime_amount).toBe(400);
		expect(day.overtime_amount).toBeNull();
		expect(result.totals.payable_minutes).toBeNull();
		expect(result.totals.payable_hours).toBeNull();
		expect(result.totals.candidate_overtime_minutes).toBe(120);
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

	it('applies the same two-hour threshold to candidate overtime', () => {
		const below = preview([fallbackDay(599)], hourlyTerms());
		expect(below.days[0].candidate_overtime_minutes).toBe(0);
		expect(below.days[0].candidate_overtime_amount).toBeNull();
		expect(below.totals.candidate_overtime_minutes).toBe(0);

		const at = preview([fallbackDay(600)], hourlyTerms());
		expect(at.days[0].candidate_overtime_minutes).toBe(120);
		expect(at.totals.candidate_overtime_minutes).toBe(120);
	});
});

describe('buildOvertimePreview blockers', () => {
	it('blocks monthly overtime when scheduled working days are missing', () => {
		const result = buildOvertimePreview({
			month: '2026-03',
			days: [dayInput({ date: '2026-03-02', minutes: 600 })],
			payTerms: monthlyTerms(),
		});
		expect(result.normal_hourly_rate).toBeNull();
		expect(result.days[0].overtime_amount).toBeNull();
		expect(result.totals.overtime_amount).toBeNull();
		expect(result.ready).toBe(false);
		expect(result.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'scheduled_days_missing' }),
			])
		);
	});

	it('needs no scheduled days when there is no overtime', () => {
		const result = buildOvertimePreview({
			month: '2026-03',
			days: [dayInput({ date: '2026-03-02', minutes: 480 })],
			payTerms: monthlyTerms(),
		});
		expect(result.totals.overtime_amount).toBe(0);
		expect(
			result.blockers.some(
				(blocker) => blocker.code === 'scheduled_days_missing'
			)
		).toBe(false);
		expect(result.ready).toBe(true);
	});

	it('prices hourly overtime without scheduled days', () => {
		const result = buildOvertimePreview({
			month: '2026-03',
			days: [dayInput({ date: '2026-03-02', minutes: 600 })],
			payTerms: hourlyTerms(),
		});
		expect(result.normal_hourly_rate).toBe(200);
		expect(result.totals.overtime_amount).toBe(400);
		expect(
			result.blockers.some(
				(blocker) => blocker.code === 'scheduled_days_missing'
			)
		).toBe(false);
	});

	it('never asks for an Overtime rate', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 600 })],
			monthlyTerms({ overtime_rate: null, complete: false })
		);
		expect(
			result.blockers.some(
				(blocker) => blocker.code === 'overtime_rate_missing'
			)
		).toBe(false);
		expect(result.totals.overtime_amount).toBe(200);
	});

	it('names missing pay-basis terms for each basis', () => {
		const legacy = preview([dayInput({ date: '2026-03-02', minutes: 480 })], {
			pay_basis: null,
			monthly_earnings: null,
			hourly_wage: null,
			overtime_rate: null,
			legacy: true,
			complete: false,
			missing_fields: ['pay_basis'],
			conflicting_fields: [],
		});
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
		// No normal rate means no overtime pricing either.
		expect(hourlyNoWage.totals.overtime_amount).toBeNull();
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
});

describe('buildOvertimePreview payable totals', () => {
	it('counts only paid time in payable hours', () => {
		const result = preview([
			dayInput({ date: '2026-03-02', minutes: 600 }),
			dayInput({ date: '2026-03-03', minutes: 481 }),
		]);
		expect(result.totals.regular_minutes).toBe(960);
		expect(result.totals.overtime_minutes).toBe(120);
		expect(result.totals.known_minutes).toBe(1081);
		expect(result.totals.payable_minutes).toBe(1080);
		expect(result.totals.payable_hours).toBe(18);
	});

	it('rounds each day half-up to paise and sums the rounded days', () => {
		// 121 overtime minutes at ₹199.50/hour = ₹402.325 → ₹402.33.
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 601 }),
				dayInput({ date: '2026-03-03', minutes: 601 }),
			],
			hourlyTerms({ hourly_wage: 199.5 })
		);
		expect(result.days[0].overtime_amount).toBe(402.33);
		expect(result.days[1].overtime_amount).toBe(402.33);
		expect(result.totals.overtime_amount).toBe(804.66);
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
		expect(result.totals.total_amount).toBe(2000);
	});

	it('exposes the unrounded normal hourly rate on the preview', () => {
		expect(preview([dayInput({ date: '2026-03-02' })]).normal_hourly_rate).toBe(
			100
		);
		expect(
			preview([dayInput({ date: '2026-03-02' })], hourlyTerms())
				.normal_hourly_rate
		).toBe(200);
		expect(
			preview(
				[dayInput({ date: '2026-03-02' })],
				monthlyTerms({ monthly_earnings: 40000 })
			).normal_hourly_rate
		).toBeCloseTo(40000 / (22 * 8), 10);
	});
});

describe('buildOvertimePreview hourly earnings', () => {
	it('prices 11h for hourly staff as regular plus overtime', () => {
		const result = preview(
			[dayInput({ date: '2026-03-02', minutes: 660 })],
			hourlyTerms()
		);
		expect(result.days[0].regular_minutes).toBe(480);
		expect(result.days[0].overtime_minutes).toBe(180);
		// 8h × ₹200 regular, 3h × ₹200 overtime (normal rate).
		expect(result.days[0].regular_amount).toBe(1600);
		expect(result.days[0].overtime_amount).toBe(600);
		expect(result.days[0].total_amount).toBe(2200);
		expect(result.totals.regular_amount).toBe(1600);
		expect(result.totals.overtime_amount).toBe(600);
		expect(result.totals.total_amount).toBe(2200);
	});

	it('prices fractional hours at the normal rate exactly once', () => {
		const result = preview(
			[
				dayInput({ date: '2026-03-02', minutes: 450 }),
				dayInput({ date: '2026-03-03', minutes: 600 }),
			],
			hourlyTerms()
		);
		// 7.5h regular at ₹200; no overtime.
		expect(result.days[0].regular_hours).toBe(7.5);
		expect(result.days[0].regular_amount).toBe(1500);
		expect(result.days[0].overtime_amount).toBe(0);
		expect(result.days[0].total_amount).toBe(1500);
		// 8h regular (₹1,600) + 2h overtime at ₹200 (₹400).
		expect(result.days[1].regular_hours).toBe(8);
		expect(result.days[1].overtime_hours).toBe(2);
		expect(result.days[1].regular_amount).toBe(1600);
		expect(result.days[1].overtime_amount).toBe(400);
		expect(result.totals.payable_hours).toBe(17.5);
		expect(result.totals.regular_amount).toBe(3100);
		expect(result.totals.overtime_amount).toBe(400);
		expect(result.totals.total_amount).toBe(3500);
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
			hourlyTerms({ hourly_wage: 50 })
		);
		expect(result.days[0].regular_amount).toBe(100);
		expect(result.days[0].total_amount).toBe(100);
		// 2.5 fractional hours at ₹50.
		expect(result.days[1].regular_hours).toBe(2.5);
		expect(result.days[1].regular_amount).toBe(125);
		expect(result.totals.total_amount).toBe(225);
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
		expect(result.totals.overtime_amount).toBe(400);
		expect(result.totals.total_amount).toBe(2000);
	});

	it('leaves the combined total unset for monthly agreements', () => {
		const result = preview([dayInput({ date: '2026-03-02', minutes: 600 })]);
		expect(result.days[0].total_amount).toBeNull();
		expect(result.totals.total_amount).toBeNull();
		// Monthly overtime stays separately priced on top of day earnings.
		expect(result.totals.overtime_amount).toBe(200);
	});
});
