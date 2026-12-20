import { describe, expect, it } from 'vitest';

import { priceFrappePayroll } from './frappe-price';
import { deriveFrappeProfilePayroll } from './frappe-profile-terms';

const calendar = {
	totalWorkingDays: 26,
	paymentDays: 26,
	partialEmployment: false,
	unpaidDays: 0,
	endDate: '2026-12-31',
};

function profile(overrides: Record<string, unknown> = {}) {
	return {
		salary_type: 'monthly',
		employer_cost: 26_000,
		std_hours_per_day: 8,
		std_working_days: 26,
		other_allowances: 0,
		is_manual_override: 0,
		pf_applicable: 0,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		...overrides,
	};
}

describe('deriveFrappeProfilePayroll', () => {
	it('splits a monthly Salary Profile CTC into standard earning components', () => {
		const derived = deriveFrappeProfilePayroll(profile({ pf_applicable: 1 }), {
			state: 'Maharashtra',
		});
		expect(derived.terms).toMatchObject({
			basis: 'monthly',
			components: [
				{
					name: 'Basic',
					abbreviation: 'BASIC',
					type: 'earning',
					amount: 15_600,
				},
				{ name: 'HRA', abbreviation: 'HRA', type: 'earning', amount: 5_200 },
				{
					name: 'Conveyance',
					abbreviation: 'CONVEYANCE',
					type: 'earning',
					amount: 2_600,
				},
				{
					name: 'Call Allowance',
					abbreviation: 'CALL_ALLOWANCE',
					type: 'earning',
					amount: 2_600,
				},
			],
		});
		expect(derived.india).toEqual({
			enableEpf: true,
			epfApplicable: true,
			employmentState: 'Maharashtra',
		});

		const slip = priceFrappePayroll({
			employeeId: 7,
			month: '2026-12-01',
			periodEnd: '2026-12-31',
			employmentStart: '2026-12-01',
			employmentEnd: null,
			profileId: 42,
			terms: derived.terms,
			timesheet: null,
			calendar,
			india: derived.india,
			incomeTax: null,
		});
		expect(slip).toMatchObject({
			gross: 26_000,
			total_earnings: 26_000,
			basic: 15_600,
			hra: 5_200,
			conveyance: 2_600,
			call_allowance: 2_600,
			pf_employee: 1_872,
			net_pay: 24_128,
			frappe_snapshot: { basis: 'monthly' },
		});
	});

	it('prices an hourly Salary Type from live Timesheet hours using month calendar days, ignoring profile standard working days', () => {
		const derived = deriveFrappeProfilePayroll(
			profile({ salary_type: 'hourly', std_working_days: 21 }),
			{},
			{ workingDays: 25 }
		);
		expect(derived.terms).toMatchObject({
			basis: 'timesheet',
			hourlyRate: 130,
			hourlyComponent: 'Timesheet Wages',
		});
		const slip = priceFrappePayroll({
			employeeId: 7,
			month: '2026-12-01',
			periodEnd: '2026-12-31',
			employmentStart: '2026-12-01',
			employmentEnd: null,
			profileId: 42,
			terms: derived.terms,
			timesheet: { id: null, hours: 200 },
			calendar,
			india: null,
			incomeTax: null,
		});
		expect(slip).toMatchObject({
			hourly_rate: 130,
			logged_hours: 200,
			gross: 26_000,
			total_earnings: 26_000,
			basic: 15_600,
			hra: 5_200,
			conveyance: 2_600,
			call_allowance: 2_600,
			net_pay: 26_000,
			frappe_snapshot: {
				basis: 'timesheet',
				payableHours: 200,
				timesheetId: null,
			},
		});
	});

	it('requires the monthly working-day calendar for hourly Salary Types', () => {
		expect(() =>
			deriveFrappeProfilePayroll(profile({ salary_type: 'hourly' }))
		).toThrow(/working-day calendar/);
	});

	it('uses profile overrides, other allowances, bonus and deductions', () => {
		const derived = deriveFrappeProfilePayroll(
			profile({
				employer_cost: 30_000,
				is_manual_override: 1,
				basic: 10_000,
				da: 2_000,
				hra: 3_000,
				conveyance: 1_000,
				call_allowance: 1_000,
				other_allowances: 500,
				monthly_bonus: 1,
				bonus: 500,
				incentive_applicable: 1,
				incentive: 200,
				retention_applicable: 1,
				retention: 100,
				insurance_applicable: 1,
				insurance: 300,
				loan_active: 1,
				loan_amount_per_month: 200,
				advance_active: 1,
				advance_amount: 100,
				tds_percentage: 10,
			})
		);
		const slip = priceFrappePayroll({
			employeeId: 7,
			month: '2026-12-01',
			periodEnd: '2026-12-31',
			employmentStart: '2026-12-01',
			employmentEnd: null,
			profileId: 42,
			terms: derived.terms,
			timesheet: null,
			calendar,
			india: derived.india,
			incomeTax: null,
		});
		expect(slip).toMatchObject({
			total_earnings: 18_200,
			basic: 10_000,
			da: 2_000,
			hra: 3_000,
			conveyance: 1_000,
			call_allowance: 1_000,
			other_allowances: 500,
			retention: 100,
			loan: 200,
			advance: 100,
			tds: 1_820,
			total_deductions: 2_220,
			net_pay: 15_980,
			insurance: 300,
			employer_cost: 18_500,
		});
	});

	it('maps statutory flags and employee details onto India config', () => {
		const derived = deriveFrappeProfilePayroll(
			profile({
				pf_applicable: 1,
				esic_applicable: 1,
				pt_applicable: 1,
				mlwf_applicable: 1,
			}),
			{ state: 'Karnataka', gender: 'Female', dob: '1990-05-04' }
		);
		expect(derived.india).toEqual({
			enableEpf: true,
			epfApplicable: true,
			enableEsic: true,
			enableProfessionalTax: true,
			enableLwf: true,
			employmentState: 'Karnataka',
			gender: 'Female',
			dateOfBirth: '1990-05-04',
		});
	});

	it('adds and prices the contract default 10 percent TDS when no rate is recorded', () => {
		const derived = deriveFrappeProfilePayroll(
			profile({ salary_type: 'contract' })
		);
		expect(derived.terms.components).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'Income Tax',
					abbreviation: 'TDS',
					type: 'deduction',
					formula: 'gross_pay * 10 / 100',
				}),
			])
		);
		const slip = priceFrappePayroll({
			employeeId: 7,
			month: '2026-12-01',
			periodEnd: '2026-12-31',
			employmentStart: '2026-12-01',
			employmentEnd: null,
			profileId: 42,
			terms: derived.terms,
			timesheet: null,
			calendar,
			india: null,
			incomeTax: null,
		});
		expect(slip).toMatchObject({
			total_earnings: 26_000,
			tds: 2_600,
			net_pay: 23_400,
		});
	});

	it('refuses Professional Tax or MLWF when the employee state is blank', () => {
		expect(() =>
			deriveFrappeProfilePayroll(profile({ pt_applicable: 1 }))
		).toThrow(/Employee state is missing.*Professional Tax and MLWF/);
		expect(() =>
			deriveFrappeProfilePayroll(profile({ mlwf_applicable: 1 }))
		).toThrow(/Employee state is missing.*Professional Tax and MLWF/);
		expect(
			deriveFrappeProfilePayroll(profile({ pt_applicable: 1 }), {
				state: 'Maharashtra',
			}).india
		).toEqual({
			enableEpf: false,
			epfApplicable: false,
			enableProfessionalTax: true,
			employmentState: 'Maharashtra',
		});
	});

	it('refuses a profile without a usable monthly CTC', () => {
		expect(() =>
			deriveFrappeProfilePayroll(profile({ employer_cost: null }))
		).toThrow(/no monthly CTC/);
	});
});
