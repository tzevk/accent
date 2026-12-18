import { describe, expect, it } from 'vitest';
import {
	calculateFrappeComponents,
	type FrappeComponent,
	type FrappeComponentAmount,
	type FrappePayTerms,
} from './payroll-frappe-components';

const row = (rows: FrappeComponentAmount[], abbreviation: string) =>
	rows.find((r) => r.abbreviation === abbreviation);

const monthly = (
	components: FrappeComponent[],
	variables?: FrappePayTerms['variables']
) => ({
	basis: 'monthly' as const,
	components,
	...(variables ? { variables } : {}),
});

// Worked examples below mirror hardcoded fixtures from HRMS 5853ecb
// (make_earning_salary_component / make_salary_structure_for_* /
// test_salary_slip cases), re-derived here with fixed day counts.

describe('monthly components and payment-day proration', () => {
	it('prorates Basic, inherits proration in dependents, keeps full-cycle defaults', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Professional Tax',
						abbreviation: 'PT',
						type: 'deduction',
						amount: 200,
						dependsOnPaymentDays: true,
					},
					{
						name: 'Basic Salary',
						abbreviation: 'BS',
						type: 'earning',
						formula: 'base',
						condition: 'base > 10000',
						dependsOnPaymentDays: true,
					},
					{
						name: 'HRA',
						abbreviation: 'H',
						type: 'earning',
						amount: 3000,
						dependsOnPaymentDays: true,
					},
					{
						name: 'Special Allowance',
						abbreviation: 'SA',
						type: 'earning',
						formula: 'BS\n*.5',
						condition: 'H < 10000',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Statistical Component',
						abbreviation: 'SC',
						type: 'earning',
						amount: 500,
						statistical: true,
						dependsOnPaymentDays: false,
					},
					{
						name: 'Statistical Based',
						abbreviation: 'SCB',
						type: 'earning',
						formula: 'SC * 0.1',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Arrear',
						abbreviation: 'A',
						type: 'earning',
						amount: 0,
						dependsOnPaymentDays: false,
					},
					{
						name: 'Overtime',
						abbreviation: 'OT',
						type: 'earning',
						amount: 0,
						dependsOnPaymentDays: false,
					},
				],
				{ base: 50000, employment_type: 'Salaried' }
			),
			totalWorkingDays: 30,
			paymentDays: 27,
			partialEmployment: true,
		});

		expect(row(result.earnings, 'BS')).toEqual({
			name: 'Basic Salary',
			abbreviation: 'BS',
			amount: 45000,
			defaultAmount: 50000,
			excludeFromTotal: false,
			taxable: true,
		});
		expect(row(result.earnings, 'H')?.amount).toBe(2700);
		expect(row(result.earnings, 'H')?.defaultAmount).toBe(3000);
		// SA does not depend on payment days, but inherits prorated BS.
		expect(row(result.earnings, 'SA')?.amount).toBe(22500);
		expect(row(result.earnings, 'SA')?.defaultAmount).toBe(25000);
		// Statistical components feed formulas but are never output rows.
		expect(row(result.earnings, 'SC')).toBeUndefined();
		expect(row(result.earnings, 'SCB')?.amount).toBe(50);
		// Genuine zero lines are kept (spec has no remove-if-zero flag).
		expect(row(result.earnings, 'A')?.amount).toBe(0);
		expect(row(result.earnings, 'OT')?.amount).toBe(0);
		expect(row(result.deductions, 'PT')?.amount).toBe(180);
		expect(row(result.deductions, 'PT')?.defaultAmount).toBe(200);
		expect(result.grossPay).toBe(70250);
	});

	it('excludes condition-false rows and evaluates string conditions', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Salary',
						abbreviation: 'BS',
						type: 'earning',
						amount: 50000,
						dependsOnPaymentDays: false,
					},
					{
						name: 'TDS',
						abbreviation: 'T',
						type: 'deduction',
						amount: 1000,
						condition: 'employment_type=="Intern"',
						roundToInteger: true,
						dependsOnPaymentDays: false,
					},
				],
				{ employment_type: 'Salaried' }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(result.deductions, 'T')).toBeUndefined();

		const intern = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Salary',
						abbreviation: 'BS',
						type: 'earning',
						amount: 50000,
						dependsOnPaymentDays: false,
					},
					{
						name: 'TDS',
						abbreviation: 'T',
						type: 'deduction',
						amount: 1000,
						condition: 'employment_type=="Intern"',
						roundToInteger: true,
						dependsOnPaymentDays: false,
					},
				],
				{ employment_type: 'Intern' }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(intern.deductions, 'T')?.amount).toBe(1000);
	});

	it('uses prorated gross_pay for dependent deductions (PF example)', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Salary - Payment Days',
						abbreviation: 'P_BS',
						type: 'earning',
						formula: 'base',
					},
					{
						name: 'HRA - Payment Days',
						abbreviation: 'P_HRA',
						type: 'earning',
						formula: 'base * 0.20',
						dependsOnPaymentDays: true,
					},
					{
						name: 'P - Professional Tax',
						abbreviation: 'P_PT',
						type: 'deduction',
						amount: 200,
						dependsOnPaymentDays: true,
					},
					{
						name: 'P - Employee Provident Fund',
						abbreviation: 'P_EPF',
						type: 'deduction',
						formula: '(gross_pay - P_HRA) * 0.12',
						dependsOnPaymentDays: false,
					},
				],
				{ base: 50000 }
			),
			totalWorkingDays: 30,
			paymentDays: 29,
			partialEmployment: false,
		});

		// dependsOnPaymentDays omitted on P_BS: sibling component default is true.
		expect(row(result.earnings, 'P_BS')?.amount).toBe(48333.33);
		expect(row(result.earnings, 'P_HRA')?.amount).toBe(9666.67);
		expect(result.grossPay).toBe(58000);
		expect(row(result.deductions, 'P_EPF')?.amount).toBe(5800);
		expect(row(result.deductions, 'P_EPF')?.defaultAmount).toBe(6000);
		expect(row(result.deductions, 'P_PT')?.amount).toBe(193.33);
	});

	it('resolves statistical components into dependent defaults', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Component',
						abbreviation: 'BSC',
						type: 'earning',
						formula: 'base * 0.4',
					},
					{
						name: 'HRA Component',
						abbreviation: 'HRAC',
						type: 'earning',
						amount: 3000,
					},
					{
						name: 'Statistical Component',
						abbreviation: 'SC',
						type: 'earning',
						formula: 'base - BSC - HRAC',
						statistical: true,
						dependsOnPaymentDays: false,
					},
					{
						name: 'Leave Travel Allowance',
						abbreviation: 'LTA',
						type: 'earning',
						formula: 'base - SC',
						dependsOnPaymentDays: false,
					},
				],
				{ base: 40000 }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		// Upstream: SC = 40000 - 16000 - 3000 = 21000, LTA default = 19000.
		expect(row(result.earnings, 'LTA')?.defaultAmount).toBe(19000);
		expect(row(result.earnings, 'LTA')?.amount).toBe(19000);
		expect(row(result.earnings, 'SC')).toBeUndefined();
		expect(result.grossPay).toBe(38000);
	});

	it('prorates a statistical component before dependents see it', () => {
		const result = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 10000,
					dependsOnPaymentDays: false,
				},
				{
					name: 'Statistical Component',
					abbreviation: 'SC',
					type: 'earning',
					amount: 1000,
					statistical: true,
					dependsOnPaymentDays: true,
				},
				{
					name: 'Dependency Component',
					abbreviation: 'DC',
					type: 'earning',
					formula: 'SC * 0.5',
					dependsOnPaymentDays: false,
				},
			]),
			totalWorkingDays: 30,
			paymentDays: 27,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'DC')?.amount).toBe(450);
		expect(row(result.earnings, 'DC')?.defaultAmount).toBe(500);
		expect(result.grossPay).toBe(10450);
	});

	it('truncates total working days like cint() in proration', () => {
		const result = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 50000,
					dependsOnPaymentDays: true,
				},
			]),
			totalWorkingDays: 30.9,
			paymentDays: 15,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'BS')?.amount).toBe(25000);
	});

	it('returns zero amounts (not dropped rows) when payment days are zero', () => {
		const result = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 65000,
					dependsOnPaymentDays: true,
				},
				{
					name: 'House Rent Allowance',
					abbreviation: 'HRA',
					type: 'earning',
					formula: 'BS * 0.5',
					dependsOnPaymentDays: false,
				},
			]),
			totalWorkingDays: 30,
			paymentDays: 0,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'BS')?.amount).toBe(0);
		expect(row(result.earnings, 'BS')?.defaultAmount).toBe(65000);
		expect(row(result.earnings, 'HRA')?.amount).toBe(0);
		expect(row(result.earnings, 'HRA')?.defaultAmount).toBe(32500);
		expect(result.grossPay).toBe(0);
	});

	it('pays a monthly employee with zero payable hours', () => {
		const result = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 30000,
					dependsOnPaymentDays: true,
				},
			]),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 0,
		});
		expect(result.grossPay).toBe(30000);
	});
});

describe('leave_without_pay conditions', () => {
	const lwpComponents: FrappeComponent[] = [
		{
			name: 'LWP Cond Basic',
			abbreviation: 'LCB',
			type: 'earning',
			formula: 'base',
		},
		{
			name: 'LWP Cond Accrual',
			abbreviation: 'LCA',
			type: 'earning',
			amount: 1000,
			condition: 'leave_without_pay == 0',
		},
		{
			name: 'LWP Cond Bonus',
			abbreviation: 'LCBN',
			type: 'earning',
			formula: 'LCB * 0.1 + 500',
			condition: 'leave_without_pay > 0',
			dependsOnPaymentDays: false,
		},
		{
			name: 'LWP Cond Fixed',
			abbreviation: 'LCF',
			type: 'deduction',
			amount: 500,
			condition: 'leave_without_pay > 0',
			dependsOnPaymentDays: false,
		},
		{
			name: 'LWP Cond Formula',
			abbreviation: 'LCFM',
			type: 'deduction',
			formula: 'leave_without_pay * 100',
			condition: 'leave_without_pay > 0',
			dependsOnPaymentDays: false,
		},
		{
			name: 'LWP Cond Basic Share',
			abbreviation: 'LCBS',
			type: 'deduction',
			formula: 'LCB * 0.1',
			condition: 'leave_without_pay > 0',
			dependsOnPaymentDays: false,
		},
		{
			name: 'LWP Cond Employer',
			abbreviation: 'LCE',
			type: 'employer',
			amount: 300,
			condition: 'leave_without_pay > 0',
			dependsOnPaymentDays: true,
		},
	];

	it('derives leave_without_pay from days when unpaidDays is absent', () => {
		const result = calculateFrappeComponents({
			terms: monthly(lwpComponents, { base: 30000 }),
			totalWorkingDays: 30,
			paymentDays: 26,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'LCB')?.amount).toBe(26000);
		expect(row(result.earnings, 'LCBN')?.amount).toBe(3100);
		expect(row(result.earnings, 'LCBN')?.defaultAmount).toBe(3500);
		expect(row(result.earnings, 'LCA')).toBeUndefined();
		expect(row(result.deductions, 'LCF')?.amount).toBe(500);
		expect(row(result.deductions, 'LCFM')?.amount).toBe(400);
		expect(row(result.deductions, 'LCBS')?.amount).toBe(2600);
		expect(row(result.deductions, 'LCBS')?.defaultAmount).toBe(3000);
		expect(row(result.employerContributions, 'LCE')?.amount).toBe(260);
		expect(result.grossPay).toBe(29100);
	});

	it('uses explicit unpaidDays instead of the day difference', () => {
		const result = calculateFrappeComponents({
			terms: monthly(lwpComponents, { base: 30000 }),
			totalWorkingDays: 30,
			paymentDays: 26,
			partialEmployment: false,
			unpaidDays: 2,
		});
		expect(row(result.deductions, 'LCFM')?.amount).toBe(200);
		expect(row(result.earnings, 'LCBN')?.amount).toBe(3100);
	});

	it('drops LWP-conditioned rows when there is no unpaid leave', () => {
		const result = calculateFrappeComponents({
			terms: monthly(lwpComponents, { base: 30000 }),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'LCBN')).toBeUndefined();
		expect(row(result.deductions, 'LCF')).toBeUndefined();
		expect(row(result.deductions, 'LCFM')).toBeUndefined();
		expect(row(result.employerContributions, 'LCE')).toBeUndefined();
		expect(row(result.earnings, 'LCA')).toBeDefined();
		expect(result.grossPay).toBe(31000);
	});
});

describe('timesheet basis', () => {
	it('pays hour_rate * payable_hours (50 x 2 and 500 x 7.5 upstream cases)', () => {
		const small = calculateFrappeComponents({
			terms: {
				basis: 'timesheet',
				hourlyRate: 50,
				hourlyComponent: 'Timesheet Component',
				components: [
					{
						name: 'Timesheet Component',
						abbreviation: 'TC',
						type: 'earning',
						dependsOnPaymentDays: false,
					},
				],
			},
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 2,
		});
		expect(row(small.earnings, 'TC')?.amount).toBe(100);
		expect(row(small.earnings, 'TC')?.defaultAmount).toBe(100);
		expect(small.grossPay).toBe(100);

		const pilot = calculateFrappeComponents({
			terms: {
				basis: 'timesheet',
				hourlyRate: 500,
				hourlyComponent: 'Wages',
				components: [{ name: 'Wages', abbreviation: 'W', type: 'earning' }],
			},
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 7.5,
		});
		expect(pilot.grossPay).toBe(3750);
	});

	it('synthesizes the hourly earning when it is not in components', () => {
		const result = calculateFrappeComponents({
			terms: {
				basis: 'timesheet',
				hourlyRate: 50,
				hourlyComponent: 'Timesheet Component',
				components: [],
			},
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 2,
		});
		expect(result.earnings).toEqual([
			{
				name: 'Timesheet Component',
				abbreviation: 'Timesheet Component',
				amount: 100,
				defaultAmount: 100,
				excludeFromTotal: false,
				taxable: true,
			},
		]);
		expect(result.grossPay).toBe(100);
	});

	it('prorates hourly wages only when flagged and partially employed', () => {
		const terms: FrappePayTerms = {
			basis: 'timesheet',
			hourlyRate: 100,
			hourlyComponent: 'Wages',
			hourlyDependsOnPaymentDays: true,
			components: [
				{
					name: 'Wages',
					abbreviation: 'W',
					type: 'earning',
					dependsOnPaymentDays: true,
				},
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 30000,
					dependsOnPaymentDays: true,
				},
			],
		};
		const partial = calculateFrappeComponents({
			terms,
			totalWorkingDays: 30,
			paymentDays: 15,
			partialEmployment: true,
			payableHours: 10,
		});
		expect(row(partial.earnings, 'W')?.amount).toBe(500);
		expect(row(partial.earnings, 'W')?.defaultAmount).toBe(1000);
		expect(row(partial.earnings, 'BS')?.amount).toBe(15000);
		expect(partial.grossPay).toBe(15500);

		const full = calculateFrappeComponents({
			terms,
			totalWorkingDays: 30,
			paymentDays: 15,
			partialEmployment: false,
			payableHours: 10,
		});
		expect(row(full.earnings, 'W')?.amount).toBe(1000);
		expect(full.grossPay).toBe(16000);
	});

	it('exposes the hourly wage to dependents listed before it', () => {
		const result = calculateFrappeComponents({
			terms: {
				basis: 'timesheet',
				hourlyRate: 100,
				hourlyComponent: 'Wages',
				components: [
					{
						name: 'Bonus',
						abbreviation: 'BON',
						type: 'earning',
						formula: 'W * 0.1',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Wages',
						abbreviation: 'W',
						type: 'earning',
						dependsOnPaymentDays: false,
					},
				],
			},
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 10,
		});
		expect(row(result.earnings, 'BON')?.amount).toBe(100);
		expect(result.grossPay).toBe(1100);
	});

	it('treats submitted zero hours as a genuine zero wage', () => {
		const result = calculateFrappeComponents({
			terms: {
				basis: 'timesheet',
				hourlyRate: 500,
				hourlyComponent: 'Wages',
				components: [{ name: 'Wages', abbreviation: 'W', type: 'earning' }],
			},
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			payableHours: 0,
		});
		expect(row(result.earnings, 'W')?.amount).toBe(0);
		expect(result.grossPay).toBe(0);
	});
});

describe('employer contributions and totals', () => {
	it('populates employer contributions without touching gross pay', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Salary',
						abbreviation: 'BS',
						type: 'earning',
						formula: 'base',
						dependsOnPaymentDays: true,
					},
					{
						name: 'Test Slip Employer PF',
						abbreviation: 'TSEPF',
						type: 'employer',
						amount: 6000,
						dependsOnPaymentDays: true,
					},
					{
						name: 'Test Slip Employer NPS',
						abbreviation: 'TSENPS',
						type: 'employer',
						formula: 'BS * 0.12',
						dependsOnPaymentDays: false,
					},
				],
				{ base: 50000 }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(result.employerContributions, 'TSEPF')?.amount).toBe(6000);
		expect(row(result.employerContributions, 'TSENPS')?.amount).toBe(6000);
		expect(result.grossPay).toBe(50000);
	});

	it('excludes excludeFromTotal earnings from gross and carries taxable flags', () => {
		const result = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic',
					abbreviation: 'BS',
					type: 'earning',
					amount: 50000,
					dependsOnPaymentDays: false,
				},
				{
					name: 'Bonus',
					abbreviation: 'BON',
					type: 'earning',
					amount: 5000,
					dependsOnPaymentDays: false,
					excludeFromTotal: true,
					taxable: false,
				},
			]),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(result.earnings, 'BON')).toEqual({
			name: 'Bonus',
			abbreviation: 'BON',
			amount: 5000,
			defaultAmount: 5000,
			excludeFromTotal: true,
			taxable: false,
		});
		expect(result.grossPay).toBe(50000);
	});
});

describe('formula help examples and safe evaluation', () => {
	it('evaluates the documented condition/formula examples', () => {
		const first = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic Salary',
						abbreviation: 'BS',
						type: 'earning',
						formula: 'base * .2',
						condition: 'base < 10000',
						dependsOnPaymentDays: false,
					},
					{
						name: 'TDS',
						abbreviation: 'T',
						type: 'deduction',
						amount: 1000,
						condition: 'employment_type=="Intern"',
						dependsOnPaymentDays: false,
					},
				],
				{ base: 8000, employment_type: 'Intern' }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(first.earnings, 'BS')?.amount).toBe(1600);
		expect(row(first.deductions, 'T')?.amount).toBe(1000);
		expect(first.grossPay).toBe(1600);

		const second = calculateFrappeComponents({
			terms: monthly([
				{
					name: 'Basic Salary',
					abbreviation: 'BS',
					type: 'earning',
					amount: 30000,
					dependsOnPaymentDays: false,
				},
				{
					name: 'HRA',
					abbreviation: 'HRA',
					type: 'earning',
					formula: 'BS * .1',
					condition: 'BS > 2000',
					dependsOnPaymentDays: false,
				},
			]),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(second.earnings, 'HRA')?.amount).toBe(3000);
		expect(second.grossPay).toBe(33000);
	});

	it('supports membership, ternary, functions, and string concatenation', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Basic',
						abbreviation: 'BS',
						type: 'earning',
						amount: 30000,
						dependsOnPaymentDays: false,
					},
					{
						name: 'Sum',
						abbreviation: 'SUM',
						type: 'earning',
						formula: '1+1',
						dependsOnPaymentDays: false,
					},
					{
						name: 'InString',
						abbreviation: 'INS',
						type: 'earning',
						amount: 10,
						condition: '"a" in "abl"',
						dependsOnPaymentDays: false,
					},
					{
						name: 'InTuple',
						abbreviation: 'INT_',
						type: 'earning',
						amount: 20,
						condition: '"a" in ("a", "b")',
						dependsOnPaymentDays: false,
					},
					{
						name: 'InDict',
						abbreviation: 'IND',
						type: 'earning',
						amount: 30,
						condition: '"BS" in {"BS": 1}',
						dependsOnPaymentDays: false,
					},
					{
						name: 'NotIn',
						abbreviation: 'NIN',
						type: 'earning',
						amount: 40,
						condition: '"z" not in ["a", "b"]',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Ternary',
						abbreviation: 'TER',
						type: 'earning',
						formula: 'BS * 0.1 if BS > 2000 else 0',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Enabled',
						abbreviation: 'ENB',
						type: 'earning',
						formula: 'int(enabled)',
						condition: "user_type + ' Test' == 'System User Test'",
						dependsOnPaymentDays: false,
					},
					{
						name: 'Min',
						abbreviation: 'MINC',
						type: 'earning',
						formula: 'min(BS, 25000)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Max',
						abbreviation: 'MAXC',
						type: 'earning',
						formula: 'max(BS, 25000)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Ceil',
						abbreviation: 'CEI',
						type: 'earning',
						formula: 'ceil(BS / 7)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Floor',
						abbreviation: 'FLO',
						type: 'earning',
						formula: 'floor(BS / 7)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Int',
						abbreviation: 'INTC',
						type: 'earning',
						formula: 'int(BS / 7)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Round',
						abbreviation: 'RND',
						type: 'earning',
						formula: 'round(BS / 7)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Rounded',
						abbreviation: 'RNDD',
						type: 'earning',
						formula: 'rounded(BS * 0.12)',
						dependsOnPaymentDays: false,
					},
					{
						name: 'Pow',
						abbreviation: 'POW',
						type: 'earning',
						formula: '2 ** 3 + BS % 7',
						dependsOnPaymentDays: false,
					},
				],
				{ enabled: 1, user_type: 'System User' }
			),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		const amount = (abbr: string) => row(result.earnings, abbr)?.amount;
		expect(amount('SUM')).toBe(2);
		expect(amount('INS')).toBe(10);
		expect(amount('INT_')).toBe(20);
		expect(amount('IND')).toBe(30);
		expect(amount('NIN')).toBe(40);
		expect(amount('TER')).toBe(3000);
		expect(amount('ENB')).toBe(1);
		expect(amount('MINC')).toBe(25000);
		expect(amount('MAXC')).toBe(30000);
		expect(amount('CEI')).toBe(4286);
		expect(amount('FLO')).toBe(4285);
		expect(amount('INTC')).toBe(4285);
		expect(amount('RND')).toBe(4286);
		expect(amount('RNDD')).toBe(3600);
		expect(amount('POW')).toBe(13);
	});

	it('reserves slip variables over terms variables and merges input overrides', () => {
		const result = calculateFrappeComponents({
			terms: monthly(
				[
					{
						name: 'Days',
						abbreviation: 'DY',
						type: 'earning',
						formula: 'payment_days + base',
						dependsOnPaymentDays: false,
					},
				],
				{ base: 100, payment_days: 999 }
			),
			totalWorkingDays: 30,
			paymentDays: 26,
			partialEmployment: false,
			variables: { base: 4 },
		});
		expect(row(result.earnings, 'DY')?.amount).toBe(30);
	});

	it('rejects unsafe or unresolvable formulas with the component named', () => {
		const baseInput = {
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		};
		const withFormula = (formula: string) =>
			calculateFrappeComponents({
				terms: monthly([
					{
						name: 'Basic',
						abbreviation: 'BS',
						type: 'earning',
						amount: 30000,
						dependsOnPaymentDays: false,
					},
					{
						name: 'Bad',
						abbreviation: 'BAD',
						type: 'earning',
						formula,
						dependsOnPaymentDays: false,
					},
				]),
				...baseInput,
			});
		expect(() => withFormula('(x := (40+2))')).toThrow(/Bad.*Syntax error/);
		expect(() => withFormula("'blah'.format(1)")).toThrow(/Bad.*not supported/);
		expect(() => withFormula('BS.foo')).toThrow(/Bad.*not supported/);
		expect(() => withFormula('missing_var * 2')).toThrow(
			/Unknown variable "missing_var"/
		);
		expect(() => withFormula('sqrt(BS)')).toThrow(/Unknown function "sqrt"/);
		expect(() => withFormula('BS / 0')).toThrow(/Division by zero/);
	});
});

describe('rounding', () => {
	const tieComponents: FrappeComponent[] = [
		{
			name: 'PosTie',
			abbreviation: 'PT1',
			type: 'earning',
			formula: '2345/1000',
			dependsOnPaymentDays: false,
		},
		{
			name: 'PosTieOdd',
			abbreviation: 'PT2',
			type: 'earning',
			formula: '2335/1000',
			dependsOnPaymentDays: false,
		},
		{
			name: 'NegTie',
			abbreviation: 'NT1',
			type: 'earning',
			formula: '-2345/1000',
			dependsOnPaymentDays: false,
		},
		{
			name: 'NegTieOdd',
			abbreviation: 'NT2',
			type: 'earning',
			formula: '-2335/1000',
			dependsOnPaymentDays: false,
		},
	];
	const run = (rounding?: 'LEGACY_BANKERS' | 'HALF_EVEN' | 'HALF_UP') =>
		calculateFrappeComponents({
			terms: monthly(tieComponents),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			...(rounding ? { options: { rounding } } : {}),
		});

	it('defaults to legacy banker ties at precision > 0 (positive up, negative floor+1)', () => {
		const result = run();
		expect(row(result.earnings, 'PT1')?.amount).toBe(2.35);
		expect(row(result.earnings, 'PT2')?.amount).toBe(2.34);
		expect(row(result.earnings, 'NT1')?.amount).toBe(-2.34);
		expect(row(result.earnings, 'NT2')?.amount).toBe(-2.33);
	});

	it('supports pure bankers and half-up alternatives', () => {
		const bankers = run('HALF_EVEN');
		expect(row(bankers.earnings, 'PT1')?.amount).toBe(2.34);
		expect(row(bankers.earnings, 'PT2')?.amount).toBe(2.34);
		expect(row(bankers.earnings, 'NT1')?.amount).toBe(-2.34);
		expect(row(bankers.earnings, 'NT2')?.amount).toBe(-2.34);

		const halfUp = run('HALF_UP');
		expect(row(halfUp.earnings, 'PT1')?.amount).toBe(2.35);
		expect(row(halfUp.earnings, 'NT1')?.amount).toBe(-2.35);
	});

	it('rounds integers to even at precision 0 by default, half-up on request', () => {
		const components: FrappeComponent[] = [
			{
				name: 'A',
				abbreviation: 'IA',
				type: 'deduction',
				formula: '425/10',
				roundToInteger: true,
				dependsOnPaymentDays: false,
			},
			{
				name: 'B',
				abbreviation: 'IB',
				type: 'deduction',
				formula: '435/10',
				roundToInteger: true,
				dependsOnPaymentDays: false,
			},
			{
				name: 'C',
				abbreviation: 'IC',
				type: 'deduction',
				formula: '-425/10',
				roundToInteger: true,
				dependsOnPaymentDays: false,
			},
			{
				name: 'D',
				abbreviation: 'ID',
				type: 'deduction',
				formula: '-435/10',
				roundToInteger: true,
				dependsOnPaymentDays: false,
			},
		];
		const legacy = calculateFrappeComponents({
			terms: monthly(components),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
		});
		expect(row(legacy.deductions, 'IA')?.amount).toBe(42);
		expect(row(legacy.deductions, 'IB')?.amount).toBe(44);
		expect(row(legacy.deductions, 'IC')?.amount).toBe(-42);
		expect(row(legacy.deductions, 'ID')?.amount).toBe(-44);

		const halfUp = calculateFrappeComponents({
			terms: monthly(components),
			totalWorkingDays: 30,
			paymentDays: 30,
			partialEmployment: false,
			options: { rounding: 'HALF_UP' },
		});
		expect(row(halfUp.deductions, 'IA')?.amount).toBe(43);
		expect(row(halfUp.deductions, 'IC')?.amount).toBe(-43);
	});
});

describe('validation', () => {
	it('rejects invalid days, hours, abbreviations, and variable values', () => {
		const ok = monthly([
			{ name: 'Basic', abbreviation: 'BS', type: 'earning', amount: 1000 },
		]);
		expect(() =>
			calculateFrappeComponents({
				terms: ok,
				totalWorkingDays: 30,
				paymentDays: 31,
				partialEmployment: false,
			})
		).toThrow(/paymentDays cannot exceed/);
		expect(() =>
			calculateFrappeComponents({
				terms: ok,
				totalWorkingDays: 30,
				paymentDays: 30,
				partialEmployment: false,
				payableHours: -1,
			})
		).toThrow(/payableHours/);
		expect(() =>
			calculateFrappeComponents({
				terms: ok,
				totalWorkingDays: 30,
				paymentDays: 30,
				partialEmployment: false,
				unpaidDays: -1,
			})
		).toThrow(/unpaidDays/);
		expect(() =>
			calculateFrappeComponents({
				terms: monthly([
					{ name: 'A', abbreviation: 'BS', type: 'earning', amount: 1 },
					{ name: 'B', abbreviation: 'BS', type: 'earning', amount: 2 },
				]),
				totalWorkingDays: 30,
				paymentDays: 30,
				partialEmployment: false,
			})
		).toThrow(/Duplicate salary component abbreviation/);
		expect(() =>
			calculateFrappeComponents({
				terms: monthly([
					{
						name: 'A',
						abbreviation: 'payment_days',
						type: 'earning',
						amount: 1,
					},
				]),
				totalWorkingDays: 30,
				paymentDays: 30,
				partialEmployment: false,
			})
		).toThrow(/reserved formula variable/);
		expect(() =>
			calculateFrappeComponents({
				terms: monthly(
					[{ name: 'A', abbreviation: 'BS', type: 'earning', amount: 1 }],
					// functions are never valid JSON terms variables
					{ fn: (() => 1) as unknown as number }
				),
				totalWorkingDays: 30,
				paymentDays: 30,
				partialEmployment: false,
			})
		).toThrow(/must be a string, finite number, or boolean/);
	});
});
