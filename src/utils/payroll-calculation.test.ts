import { describe, expect, it } from 'vitest';
import {
	calculatePayroll,
	getSalaryProfileOverrides,
	monthlyProration,
	normalizeSalaryProfile,
} from '@/utils/payroll-calculation';

const attendance = {
	standardWorkingDays: 26,
	daysPresent: 25,
	daysAbsent: 1,
	daysLeave: 0,
	weeklyOff: 4,
	holidays: 0,
	halfDays: 0,
	payableDays: 25,
	lopDays: 1,
	totalOvertimeHours: 0,
	hasAttendanceData: true,
};

describe('calculatePayroll', () => {
	it('calculates the complete breakdown from normalized inputs', () => {
		const result = calculatePayroll({
			employeeId: 7,
			month: '2026-06-01',
			salaryProfile: {
				gross_salary: 30_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
				mlwf_applicable: 1,
				mlwf: null,
				retention_applicable: 0,
				bonus_applicable: 0,
				incentive_applicable: 0,
				insurance_applicable: 1,
				insurance: null,
			},
			payrollSchedule: {
				components: {
					da: { value_type: 'fixed', value: 3_000 },
					mlwf_employee: { value_type: 'fixed', value: 25 },
					mlwf_employer: { value_type: 'fixed', value: 75 },
					insurance: { value_type: 'fixed', value: 125 },
					tds: { value_type: 'percentage', value: 10 },
				},
			},
			attendance,
		});

		expect(result).toMatchObject({
			employee_id: 7,
			month: '2026-06-01',
			gross: 30_000,
			basic: 15_000,
			da: 3_000,
			basic_plus_da: 18_000,
			hra: 6_000,
			conveyance: 3_000,
			call_allowance: 3_000,
			total_earnings: 30_000,
			mlwf: 25,
			mlwf_employer: 75,
			tds: 3_000,
			insurance: 125,
			total_deductions: 3_025,
			net_pay: 26_975,
		});
		expect(result.attendance).toMatchObject({
			standard_working_days: 26,
			days_present: 25,
			days_absent: 1,
			payable_days: 25,
		});
		expect(result.total_earnings - result.total_deductions).toBe(
			result.net_pay
		);
	});

	it('prefers the Salary Profile TDS rate over the effective schedule', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 20_000,
				tds_percentage: 5,
			},
			payrollSchedule: { tds: { value_type: 'percentage', value: 10 } },
			attendance,
		});

		expect(result.tds_percentage).toBe(5);
		expect(result.tds).toBe(1_000);
	});

	it('keeps the existing Contract TDS fallback without adding a monthly default', () => {
		const contract = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: { salary_type: 'contract', gross_salary: 10_000 },
			attendance,
		});
		const monthly = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: { salary_type: 'monthly', gross_salary: 10_000 },
			attendance,
		});

		expect(contract.tds_percentage).toBe(10);
		expect(contract.tds).toBe(1_000);
		expect(monthly.tds).toBe(0);
		expect(monthly.tds_percentage).toBeNull();
	});

	it('rounds money consistently and preserves the payroll invariant', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: '33333.33',
				pf_applicable: 0,
				tds_percentage: '2.5',
			},
			attendance,
		});

		expect(result.basic).toBe(20_000);
		expect(result.hra).toBe(6_667);
		expect(result.tds).toBe(833);
		expect(result.total_earnings - result.total_deductions).toBe(
			result.net_pay
		);
	});

	it('uses the effective schedule for derived profiles even when old snapshots exist', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 30_000,
				basic: 1_000,
				da: 2_000,
				hra: 2_000,
				is_manual_override: false,
			},
			payrollSchedule: {
				components: {
					da: { value_type: 'fixed', value: 3_000 },
					hra: { value_type: 'percentage', value: 25 },
				},
			},
			attendance,
		});

		expect(result.da).toBe(3_000);
		expect(result.basic).toBe(15_000);
		expect(result.hra).toBe(7_500);
	});

	it('keeps saved overrides while recalculating the remaining components', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 30_000,
				basic: 14_000,
				da: null,
				is_manual_override: true,
			},
			payrollSchedule: {
				components: { da: { value_type: 'fixed', value: 3_000 } },
			},
			attendance,
		});

		expect(result.basic).toBe(14_000);
		expect(result.da).toBe(3_000);
		expect(result.total_earnings - result.total_deductions).toBe(
			result.net_pay
		);
	});

	it('applies a saved bonus override even when bonus is not scheduled monthly', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 30_000,
				bonus: 500,
				bonus_applicable: 0,
				monthly_bonus: 0,
				is_manual_override: true,
			},
			attendance,
		});

		expect(result.bonus).toBe(500);
		expect(result.total_earnings).toBe(30_500);
	});

	it('restores a reset component from current rules', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 30_000,
				basic: null,
				da: 3_000,
				is_manual_override: true,
			},
			attendance,
		});

		expect(result.basic).toBe(15_000);
		expect(result.da).toBe(3_000);
	});

	it('prices the month from the stored CTC over the month’s hours, paid at the hours logged', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				employer_cost: 26_000,
				gross_salary: 20_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance: { ...attendance, loggedHours: 104 },
		});

		expect(result.ctc_used).toBe(26_000);
		expect(result.basis_hours).toBe(208);
		expect(result.hourly_rate).toBe(125);
		expect(result.logged_hours).toBe(104);
		expect(result.gross).toBe(13_000);
		expect(result.basic).toBe(7_800);
		expect(result.total_earnings).toBe(13_000);
		// A fully logged month pays exactly the CTC.
		expect(result.full_month.gross).toBe(26_000);
	});

	it('pays nothing for a month with no logged hours', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				employer_cost: 26_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance: { ...attendance, loggedHours: 0 },
		});

		expect(result.logged_hours).toBe(0);
		expect(result.gross).toBe(0);
		expect(result.total_earnings).toBe(0);
		expect(result.net_pay).toBe(0);
	});

	it('weights the full month when a preview supplies no logged hours', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				employer_cost: 26_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance,
		});

		expect(result.logged_hours).toBe(208);
		expect(result.gross).toBe(26_000);
	});

	it('reads the CTC base from employer_cost, never from a non-column ctc value', () => {
		const result = calculatePayroll({
			month: '2026-01-01',
			salaryProfile: {
				gross_salary: 30_000,
				ctc: 100_000,
				pf_applicable: 0,
				tds_percentage: 10,
			},
			attendance,
			overrides: { basic: 14_000, tds: 2_000 },
		});

		expect(result.ctc_used).toBe(30_000);
		expect(result.gross).toBe(30_000);
		expect(result.basic).toBe(14_000);
		expect(result.tds).toBe(2_000);
	});
});

describe('calculatePayroll — Agreed Monthly Gross (#490)', () => {
	const monthlyProfile = (overrides = {}) => ({
		pay_basis: 'monthly',
		agreed_monthly_gross: 52_000,
		// CTC is unrelated to a monthly agreement; a missing value must not block it.
		pf_applicable: 0,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		retention_applicable: 0,
		bonus_applicable: 0,
		incentive_applicable: 0,
		insurance_applicable: 0,
		other_allowances: 0,
		...overrides,
	});
	const prorated = (overrides = {}) => {
		const employmentWorkingDays =
			overrides.employment_working_days ??
			overrides.employmentWorkingDays ??
			22;
		const unpaidLeaveDays =
			overrides.unpaid_leave_days ?? overrides.unpaidLeaveDays ?? 0;
		return {
			month_working_days: 22,
			employment_working_days: employmentWorkingDays,
			unpaid_leave_days: unpaidLeaveDays,
			paid_working_days: Math.max(0, employmentWorkingDays - unpaidLeaveDays),
			...overrides,
		};
	};

	it('prices a full eligible month from Agreed Monthly Gross with no Project hours', () => {
		const result = calculatePayroll({
			employeeId: 7,
			month: '2026-06-01',
			salaryProfile: monthlyProfile(),
			attendance: {
				...attendance,
				loggedHours: 0,
				proration: prorated(),
			},
		});

		expect(result.pay_basis).toBe('monthly');
		expect(result.agreed_monthly_gross).toBe(52_000);
		expect(result.gross).toBe(52_000);
		expect(result.total_earnings).toBe(52_000);
		expect(result.net_pay).toBe(52_000);
		expect(result.basic).toBe(31_200);
		expect(result.hra).toBe(10_400);
		expect(result.conveyance).toBe(5_200);
		expect(result.call_allowance).toBe(5_200);
		expect(result.proration).toMatchObject(prorated());
	});

	it('prorates a mid-month joiner by the employment window working days', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile(),
			attendance: {
				...attendance,
				loggedHours: 0,
				proration: prorated({ employment_working_days: 11 }),
			},
		});

		expect(result.gross).toBe(26_000);
		expect(result.total_earnings).toBe(26_000);
		expect(result.basic).toBe(15_600);
	});

	it('prorates a leaver by the inclusive employment window', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile(),
			attendance: {
				...attendance,
				loggedHours: 0,
				proration: prorated({ employment_working_days: 13 }),
			},
		});

		expect(result.gross).toBe(30_727.27);
		expect(result.total_earnings).toBe(30_727.27);
	});

	it('prorates a half-day of confirmed unpaid leave and never an absent punch', () => {
		const halfDay = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile(),
			attendance: {
				...attendance,
				daysAbsent: 5,
				loggedHours: 0,
				proration: prorated({
					unpaid_leave_days: 0.5,
					paid_working_days: 21.5,
				}),
			},
		});
		const missingPunch = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile(),
			attendance: {
				...attendance,
				daysAbsent: 5,
				hasAttendanceData: true,
				loggedHours: 0,
				proration: prorated(),
			},
		});

		expect(halfDay.gross).toBe(50_818.18);
		expect(missingPunch.gross).toBe(52_000);
	});

	it('counts a recurring allowance once inside the agreed total', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile({ other_allowances: 5_000 }),
			attendance: {
				...attendance,
				loggedHours: 0,
				proration: prorated(),
			},
		});

		expect(result.gross).toBe(52_000);
		expect(result.other_allowances).toBe(5_000);
		expect(result.total_earnings).toBe(52_000);
	});

	it('keeps gross, employee deductions, net pay and employer contributions separate', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: monthlyProfile({
				pf_applicable: 1,
				pt_applicable: 1,
			}),
			attendance: {
				...attendance,
				loggedHours: 0,
				proration: prorated(),
			},
		});

		expect(result.total_earnings).toBe(52_000);
		expect(result.total_deductions).toBeGreaterThan(0);
		expect(result.net_pay).toBe(
			result.total_earnings - result.total_deductions
		);
		expect(result.total_employer_contributions).toBeGreaterThan(0);
		expect(result.employer_cost).toBe(
			result.total_earnings + result.total_employer_contributions
		);
	});

	it('keeps the legacy CTC × Logged Hours formula for an agreement without pay terms', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: {
				employer_cost: 26_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance: { ...attendance, loggedHours: 0 },
		});

		expect(result.pay_basis).toBeNull();
		expect(result.agreed_monthly_gross).toBeNull();
		expect(result.gross).toBe(0);
	});

	it('prices an hourly agreement from submitted Payable Hours, never CTC or logged hours', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: {
				pay_basis: 'hourly',
				agreed_hourly_wage: 300,
				// The CTC-derived rate would be 26000 / 208 = 125; neither may price.
				employer_cost: 26_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance: {
				...attendance,
				loggedHours: 104,
				timesheet: {
					id: 51,
					version: 2,
					status: 'submitted',
					payable_hours: '104.3333',
				},
			},
		});

		// 300 × 104.3333 = 31299.99; the 4dp hours are not rounded to 104.33 first.
		expect(result.gross).toBe(31_299.99);
		expect(result.total_earnings).toBe(31_299.99);
		expect(result.net_pay).toBe(31_299.99);
		expect(result.pay_basis).toBe('hourly');
		expect(result.agreed_hourly_wage).toBe(300);
		expect(result.payable_hours).toBe('104.3333');
		expect(result.timesheet_submission_id).toBe(51);
		expect(result.timesheet_submission_version).toBe(2);
		expect(result.ctc_used).toBe(0);
		expect(result.basis_hours).toBe(0);
		expect(result.hourly_rate).toBe(0);
		expect(result.logged_hours).toBe(0);
	});

	it('pays zero for an hourly agreement with no submitted Timesheet', () => {
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: {
				pay_basis: 'hourly',
				agreed_hourly_wage: 300,
				employer_cost: 26_000,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			// Live logged hours and CTC are evidence of the legacy formula only.
			attendance: { ...attendance, loggedHours: 104 },
		});

		expect(result.gross).toBe(0);
		expect(result.total_earnings).toBe(0);
		expect(result.net_pay).toBe(0);
		expect(result.payable_hours).toBe('0.0000');
		expect(result.timesheet_submission_id).toBeNull();
		expect(result.timesheet_submission_version).toBeNull();
		expect(result.ctc_used).toBe(0);
		expect(result.logged_hours).toBe(0);
	});

	it('never prices a superseded or payrolled Timesheet as payable work', () => {
		for (const status of ['superseded', 'payrolled']) {
			const result = calculatePayroll({
				month: '2026-06-01',
				salaryProfile: {
					pay_basis: 'hourly',
					agreed_hourly_wage: 300,
					pf_applicable: 0,
					esic_applicable: 0,
					pt_applicable: 0,
				},
				attendance: {
					...attendance,
					timesheet: {
						id: 52,
						version: 3,
						status,
						payable_hours: '104.3333',
					},
				},
			});

			expect(result.gross).toBe(0);
			expect(result.payable_hours).toBe('0.0000');
			expect(result.timesheet_submission_id).toBeNull();
		}
	});

	it('prices the submitted snapshot total once, never re-summing its entries', () => {
		// The snapshot's entries already contain the overnight Work Period split
		// at IST midnight and historical Daily Activity Entries. Payroll must
		// consume the stored total exactly; summing the entries (or filtering
		// their dates a second time) would price different work.
		const result = calculatePayroll({
			month: '2026-06-01',
			salaryProfile: {
				pay_basis: 'hourly',
				agreed_hourly_wage: 300,
				pf_applicable: 0,
				esic_applicable: 0,
				pt_applicable: 0,
			},
			attendance: {
				...attendance,
				timesheet: {
					id: 54,
					version: 1,
					status: 'submitted',
					payable_hours: '14.7500',
					evidence: {
						entries: [
							// A previous month's historical entry is evidence, not pay.
							{ date: '2026-04-30', hours: 8.5 },
							// The overnight split gives each date its own share.
							{ date: '2026-05-31', hours: 10 },
							{ date: '2026-06-01', hours: 2.75 },
							{ date: '2026-05-04', hours: 2 },
						],
					},
				},
			},
		});

		expect(result.payable_hours).toBe('14.7500');
		expect(result.gross).toBe(4_425);
	});

	it('refuses to invent an hourly wage from CTC when the agreement has none', () => {
		expect(() =>
			calculatePayroll({
				month: '2026-06-01',
				salaryProfile: {
					pay_basis: 'hourly',
					agreed_hourly_wage: null,
					employer_cost: 26_000,
				},
				attendance: {
					...attendance,
					timesheet: {
						id: 53,
						version: 1,
						status: 'submitted',
						payable_hours: '8.0000',
					},
				},
			})
		).toThrow(/agreed hourly wage/i);
	});
});

describe('monthlyProration', () => {
	it('counts HR working days across the employment window and unpaid fractions', () => {
		const result = monthlyProration({
			month: '2026-06-01',
			holidayDates: ['2026-06-16'],
			employmentStart: '2026-06-15',
			employmentEnd: null,
			unpaidLeave: [{ date: '2026-06-22', days: 0.5 }],
		});

		// June 2026: 30 days − 4 Sundays − the 2nd/4th Saturdays (13, 27)
		// − the 16 June holiday = 23 working days. From 15 June, excluding the
		// 16 holiday and 21/28 Sundays and the 27 Saturday = 12. A confirmed
		// half day leaves 11.5.
		expect(result).toEqual({
			month_working_days: 23,
			employment_working_days: 12,
			unpaid_leave_days: 0.5,
			paid_working_days: 11.5,
		});
	});

	it('ignores missing punches and unpaid leave on non-working days', () => {
		const result = monthlyProration({
			month: '2026-06-01',
			holidayDates: [],
			employmentStart: '2026-06-01',
			employmentEnd: '2026-06-30',
			unpaidLeave: [
				{ date: '2026-06-21', days: 1 }, // Sunday
				{ date: '2026-06-19', days: 0 }, // zero is not a deduction
			],
		});

		expect(result?.unpaid_leave_days).toBe(0);
		expect(result?.paid_working_days).toBe(24);
	});

	it('caps confirmed unpaid leave inside the employment window', () => {
		const result = monthlyProration({
			month: '2026-06-01',
			holidayDates: [],
			employmentStart: '2026-06-29',
			employmentEnd: '2026-06-30',
			unpaidLeave: [
				{ date: '2026-06-29', days: 1 },
				{ date: '2026-06-01', days: 5 }, // outside the window
			],
		});

		expect(result?.employment_working_days).toBe(2);
		expect(result?.unpaid_leave_days).toBe(1);
		expect(result?.paid_working_days).toBe(1);
	});
});

describe('salary profile overrides', () => {
	it('round-trips only explicit persisted component values', () => {
		expect(
			getSalaryProfileOverrides({
				is_manual_override: 1,
				basic: '14000.00',
				da: null,
				tds_percentage: '5.00',
				total_earnings: '30000.00',
			})
		).toEqual({ basic: '14000.00', tds_percentage: '5.00' });
		expect(
			getSalaryProfileOverrides({ is_manual_override: 0, basic: 14000 })
		).toEqual({});
	});
});

describe('normalizeSalaryProfile', () => {
	it('keeps canonical values and fills only missing fields from legacy data', () => {
		const result = normalizeSalaryProfile(
			{
				gross_salary: 30_000,
				basic: 15_000,
				hra: 6_000,
				pf_applicable: 0,
			},
			{
				gross_salary: 90_000,
				basic_salary: 54_000,
				basic: 45_000,
				hra: 18_000,
				conveyance: 9_000,
				pay_type: 'monthly',
			}
		);

		expect(result.gross_salary).toBe(30_000);
		expect(result.basic).toBe(15_000);
		expect(result.hra).toBe(6_000);
		expect(result.conveyance).toBe(9_000);
		expect(result.pf_applicable).toBe(0);
		expect(result.gross).not.toBe(90_000);
	});
});
