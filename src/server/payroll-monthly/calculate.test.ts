import { describe, expect, it } from 'vitest';
import { payTermsOf } from '@/lib/salary-pay-terms';
import {
	calculateMonthlyPreview,
	type MonthlyPreviewDay,
} from './calculate';

/**
 * February 2026 work calendar used by the worked examples: Sundays
 * (1, 8, 15, 22) and Tuesday 10 February are non-working, leaving
 * 28 - 4 - 1 = 23 working days in the full month.
 */
function feb2026(
	statusByDate: Record<string, { status: string; leave_days?: number }> = {},
	extraByDate: Record<string, Partial<MonthlyPreviewDay>> = {}
): MonthlyPreviewDay[] {
	const nonWorking: Record<string, true> = {
		'2026-02-01': true,
		'2026-02-08': true,
		'2026-02-10': true,
		'2026-02-15': true,
		'2026-02-22': true,
	};
	const days: MonthlyPreviewDay[] = [];
	for (let dom = 1; dom <= 28; dom += 1) {
		const date = `2026-02-${String(dom).padStart(2, '0')}`;
		const authored = statusByDate[date];
		const working = nonWorking[date] !== true;
		days.push({
			date,
			day_type: working ? 'working' : date === '2026-02-10' ? 'holiday' : 'weekly_off',
			attendance_status: authored ? authored.status : working ? 'P' : null,
			leave_days: authored?.leave_days ?? (working ? 0 : 0),
			project_minutes: 60,
			overtime_minutes: 0,
			...extraByDate[date],
		});
	}
	return days;
}

const monthlyTerms = payTermsOf({
	pay_basis: 'monthly',
	monthly_earnings: 31500,
	overtime_rate: 300,
});

describe('calculateMonthlyPreview', () => {
	it('prorates eligible components for a mid-month joiner, preserving paid leave and counting unpaid absence once', () => {
		// Joined 16 Feb: 12 working days fall inside employment.
		// 8 present + 1 paid leave (17th, preserved) + 0 LWP (18th)
		// + 0.5 half day (19th) + 0 absent (20th) = 9.5 payable days.
		// Basic  20000 x 9.5/23 = 8260.87
		// HRA    10000 x 9.5/23 = 4130.43
		// Fixed  1500 (not payment-days dependent) = 1500.00
		// Total = 13891.30. One low project day (60 minutes) and
		// 120 overtime minutes never change monthly earnings.
		const preview = calculateMonthlyPreview({
			month: '2026-02',
			employmentStart: '2026-02-16',
			employmentEnd: null,
			payTerms: monthlyTerms,
			components: [
				{ code: 'basic', label: 'Basic', amount: 20000, depends_on_payment_days: true },
				{ code: 'hra', label: 'HRA', amount: 10000, depends_on_payment_days: true },
				{ code: 'transport', label: 'Transport', amount: 1500, depends_on_payment_days: false },
			],
			days: feb2026(
				{
					'2026-02-17': { status: 'PL', leave_days: 1 },
					'2026-02-18': { status: 'LWP', leave_days: 1 },
					'2026-02-19': { status: 'HD', leave_days: 0 },
					'2026-02-20': { status: 'A' },
				},
				{ '2026-02-16': { overtime_minutes: 120 } }
			),
		});

		expect(preview.status).toBe('ready');
		expect(preview.blockers).toEqual([]);
		expect(preview.total_working_days).toBe(23);
		expect(preview.employed_working_days).toBe(12);
		expect(preview.payable_days).toBe(9.5);
		expect(preview.paid_leave_days).toBe(1);
		expect(preview.unpaid_leave_days).toBe(1.5);
		expect(preview.absent_days).toBe(1);
		expect(preview.half_days).toBe(1);
		expect(preview.missing_attendance_days).toEqual([]);
		expect(preview.components).toEqual([
			{ code: 'basic', label: 'Basic', full_amount: 20000, depends_on_payment_days: true, prorated_amount: 8260.87 },
			{ code: 'hra', label: 'HRA', full_amount: 10000, depends_on_payment_days: true, prorated_amount: 4130.43 },
			{ code: 'transport', label: 'Transport', full_amount: 1500, depends_on_payment_days: false, prorated_amount: 1500 },
		]);
		expect(preview.monthly_earnings_prorated).toBe(13891.3);
		expect(preview.monthly_earnings_full).toBe(31500);
		expect(preview.overtime).toEqual({
			minutes: 120,
			included_in_monthly_earnings: false,
		});
	});

	it('flags missing attendance instead of guessing present or absent', () => {
		const preview = calculateMonthlyPreview({
			month: '2026-02',
			employmentStart: null,
			employmentEnd: null,
			payTerms: monthlyTerms,
			components: [
				{ code: 'monthly_earnings', label: 'Monthly earnings', amount: 31500, depends_on_payment_days: true },
			],
			days: feb2026({ '2026-02-16': { status: '' } }),
		});

		expect(preview.status).toBe('blocked');
		expect(preview.payable_days).toBeNull();
		expect(preview.missing_attendance_days).toEqual(['2026-02-16']);
		expect(preview.monthly_earnings_prorated).toBeNull();
		expect(preview.components[0].prorated_amount).toBeNull();
		expect(preview.blockers).toEqual([
			expect.objectContaining({ code: 'missing_attendance' }),
		]);
	});

	it('pays the full month when employment covers it and every working day is payable', () => {
		const preview = calculateMonthlyPreview({
			month: '2026-02-01',
			employmentStart: '2026-01-01',
			employmentEnd: null,
			payTerms: monthlyTerms,
			components: [
				{ code: 'monthly_earnings', label: 'Monthly earnings', amount: 31500, depends_on_payment_days: true },
			],
			days: feb2026(),
		});

		expect(preview.status).toBe('ready');
		expect(preview.payable_days).toBe(23);
		expect(preview.employed_working_days).toBe(23);
		expect(preview.monthly_earnings_prorated).toBe(31500);
	});

	it('clips at the leaving date and counts a half unpaid leave day once', () => {
		// Left 20 Feb: 20 days minus Sundays 1/8/15 and holiday 10 = 16.
		// 18th is a half-day LWP (0.5 unpaid), so payable = 15.5.
		// 31500 x 15.5/23 = 21228.2608... -> 21228.26
		const preview = calculateMonthlyPreview({
			month: '2026-02',
			employmentStart: '2026-01-15',
			employmentEnd: '2026-02-20',
			payTerms: monthlyTerms,
			components: [
				{ code: 'monthly_earnings', label: 'Monthly earnings', amount: 31500, depends_on_payment_days: true },
			],
			days: feb2026({ '2026-02-18': { status: 'LWP', leave_days: 0.5 } }),
		});

		expect(preview.status).toBe('ready');
		expect(preview.employed_working_days).toBe(16);
		expect(preview.payable_days).toBe(15.5);
		expect(preview.unpaid_leave_days).toBe(0.5);
		expect(preview.monthly_earnings_prorated).toBe(21228.26);
	});

	it('blocks legacy, hourly and mismatched-component agreements without pricing them', () => {
		const base = {
			month: '2026-02',
			employmentStart: null,
			employmentEnd: null,
			components: [
				{ code: 'monthly_earnings', label: 'Monthly earnings', amount: 31500, depends_on_payment_days: true },
			],
			days: feb2026(),
		};

		const legacy = calculateMonthlyPreview({
			...base,
			payTerms: payTermsOf({}),
		});
		expect(legacy.status).toBe('blocked');
		expect(legacy.monthly_earnings_prorated).toBeNull();
		expect(legacy.blockers.map((b) => b.code)).toContain('missing_pay_basis');

		const hourly = calculateMonthlyPreview({
			...base,
			payTerms: payTermsOf({ pay_basis: 'hourly', hourly_wage: 200, overtime_rate: 300 }),
		});
		expect(hourly.blockers.map((b) => b.code)).toContain('pay_basis_not_monthly');

		const mismatched = calculateMonthlyPreview({
			...base,
			payTerms: monthlyTerms,
			components: [
				{ code: 'basic', label: 'Basic', amount: 10000, depends_on_payment_days: true },
			],
		});
		expect(mismatched.blockers.map((b) => b.code)).toContain('component_total_mismatch');
		expect(mismatched.monthly_earnings_prorated).toBeNull();
	});

	it('does not let a missing overtime rate block monthly earnings', () => {
		const terms = payTermsOf({
			pay_basis: 'monthly',
			monthly_earnings: 31500,
		});
		const preview = calculateMonthlyPreview({
			month: '2026-02',
			employmentStart: null,
			employmentEnd: null,
			payTerms: terms,
			components: [
				{ code: 'monthly_earnings', label: 'Monthly earnings', amount: 31500, depends_on_payment_days: true },
			],
			days: feb2026({}, { '2026-02-16': { overtime_minutes: 480 } }),
		});

		expect(preview.status).toBe('ready');
		expect(preview.monthly_earnings_prorated).toBe(31500);
		expect(preview.overtime).toEqual({ minutes: 480, included_in_monthly_earnings: false });
	});
});
