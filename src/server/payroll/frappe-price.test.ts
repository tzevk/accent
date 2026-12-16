import { describe, expect, it } from 'vitest';
import { usesFrappePayroll } from '@/lib/payroll-frappe-period';
import type { FrappeCorrectionAdapterLine } from './frappe-corrections';
import { prepareFrappeIncomeTax } from './frappe-history';
import {
	FrappePriceOverrideError,
	FrappeSnapshotPricingInputError,
	priceFrappePayroll,
	priceFrappePayrollFromSnapshot,
	type FrappePricingInput,
} from './frappe-price';

const monthly: FrappePricingInput = {
	employeeId: 7,
	month: '2026-02-01',
	periodEnd: '2026-02-28',
	employmentStart: '2026-01-01',
	employmentEnd: null,
	profileId: 27,
	terms: {
		basis: 'monthly',
		components: [
			{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 30_000 },
		],
	},
	timesheet: null,
	calendar: {
		totalWorkingDays: 26,
		paymentDays: 26,
		partialEmployment: false,
		unpaidDays: 0,
		endDate: '2026-02-28',
	},
	india: null,
	incomeTax: null,
};

describe('Accent data priced under Frappe rules', () => {
	it('pays monthly Basic without any project time and prorates one unpaid day', () => {
		expect(priceFrappePayroll(monthly)).toMatchObject({
			basic: 30_000,
			total_earnings: 30_000,
			net_pay: 30_000,
		});
		const slip = priceFrappePayroll({
			...monthly,
			calendar: { ...monthly.calendar, paymentDays: 25, unpaidDays: 1 },
		});
		expect(slip).toMatchObject({
			basic: 28846.15,
			total_earnings: 28846.15,
			net_pay: 28846.15,
		});
	});

	it('prices the agreed hourly wage independently of the month denominator', () => {
		const terms = {
			basis: 'timesheet',
			hourlyRate: 500,
			hourlyComponent: 'Hourly Wages',
			components: [],
		} as const;
		for (const days of [25, 26]) {
			const slip = priceFrappePayroll({
				...monthly,
				terms: { ...terms, components: [] },
				timesheet: { id: 123, hours: 7.5 },
				calendar: {
					...monthly.calendar,
					totalWorkingDays: days,
					paymentDays: days,
				},
			});
			expect(slip.total_earnings).toBe(3750);
			expect(slip.frappe_snapshot).toMatchObject({
				basis: 'timesheet',
				profileId: 27,
				timesheetId: 123,
				payableHours: 7.5,
			});
		}
	});

	it('distinguishes an approved zero from an unavailable submission', () => {
		const hourly: FrappePricingInput = {
			...monthly,
			terms: {
				basis: 'timesheet',
				hourlyRate: 500,
				hourlyComponent: 'Hourly Wages',
				components: [],
			},
		};
		expect(() => priceFrappePayroll(hourly)).toThrow('submitted Timesheet');
		const zero = priceFrappePayroll({
			...hourly,
			timesheet: { id: 41, hours: 0 },
		});
		expect(zero).toMatchObject({
			total_earnings: 0,
			net_pay: 0,
			frappe_snapshot: { timesheetId: 41, payableHours: 0 },
		});
	});

	it('freezes statutory paise and does not confuse the employer share with an employee deduction', () => {
		const slip = priceFrappePayroll({
			...monthly,
			terms: {
				...monthly.terms,
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 15_000 },
					{ name: 'HRA', abbreviation: 'H', type: 'earning', amount: 10_000 },
				],
			},
			india: {
				enableEsic: true,
				enableProfessionalTax: true,
				employmentState: 'Maharashtra',
				gender: 'Female',
			},
		});
		expect(slip).toMatchObject({
			total_earnings: 25_000,
			esic_employee: 112.5,
			esic_employer: 487.5,
			pt: 0,
			net_pay: 24887.5,
			employer_cost: 25487.5,
			frappe_snapshot: { roundedTotal: 24888 },
		});
	});
});

it('uses Frappe pricing for every payroll month by default', () => {
	expect(usesFrappePayroll('2026-09-01')).toBe(true);
	expect(usesFrappePayroll('2026-10-01')).toBe(true);
});

it('requires reviewed openings for incomplete tax history and combines only subsequent snapshots', () => {
	const slab = { slabs: [{ fromAmount: 0, percent: 10 }] };
	const october = {
		employee_id: 7,
		month: '2026-10-01',
		gross_pay: '30000',
		professional_tax: '200',
		taxable_earnings: '25000',
		tax_deducted: '2000',
	};
	expect(() =>
		prepareFrappeIncomeTax(
			{ slab },
			[october],
			'2026-11-01',
			'2025-11-01',
			null
		)
	).toThrow('2026-04');
	expect(
		prepareFrappeIncomeTax(
			{
				slab,
				opening: {
					throughMonth: '2026-09',
					taxableEarnings: 80_000,
					taxDeducted: 7000,
				},
			},
			[october],
			'2026-11-01',
			'2025-11-01',
			null
		)
	).toMatchObject({
		openingTaxableEarnings: 80_000,
		openingTaxDeducted: 7000,
		previousTaxableEarnings: 25000,
		previousTaxPaid: 2000,
		remainingSubPeriods: 5,
	});
});

describe('draft override repricing from frozen inputs', () => {
	const indiaInput: FrappePricingInput = {
		...monthly,
		terms: {
			basis: 'monthly',
			components: [
				{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 15_000 },
				{ name: 'HRA', abbreviation: 'H', type: 'earning', amount: 10_000 },
			],
		},
		india: {
			enableEsic: true,
			enableProfessionalTax: true,
			employmentState: 'Maharashtra',
			gender: 'Female',
		},
	};
	const basicOverride = [
		{
			componentType: 'earning' as const,
			name: 'Basic',
			abbreviation: 'B',
			amount: 16_000,
		},
	];

	it('freezes the original pricing inputs without the overrides', () => {
		const slip = priceFrappePayroll(indiaInput, { overrides: basicOverride });
		expect(slip.frappe_snapshot.pricingInput).toMatchObject({
			employeeId: 7,
			month: '2026-02-01',
			profileId: 27,
			india: { enableEsic: true, employmentState: 'Maharashtra' },
			terms: { basis: 'monthly' },
		});
		expect(slip.frappe_snapshot.pricingInput.corrections).toEqual([]);
		expect('overrides' in slip.frappe_snapshot.pricingInput).toBe(false);
		expect('adjustments' in slip.frappe_snapshot.pricingInput).toBe(false);
	});

	it('recomputes statutory rows from an overridden earning', () => {
		const slip = priceFrappePayroll(indiaInput, { overrides: basicOverride });
		expect(slip).toMatchObject({
			gross: 26_000,
			basic: 16_000,
			esic_employee: 120,
			esic_employer: 520,
		});
	});

	it('reprices a stored snapshot identically to pricing the frozen inputs directly', () => {
		const original = priceFrappePayroll(indiaInput);
		const repriced = priceFrappePayrollFromSnapshot(
			original.frappe_snapshot,
			basicOverride
		);
		const direct = priceFrappePayroll(indiaInput, { overrides: basicOverride });
		expect(repriced.gross).toBe(direct.gross);
		expect(repriced.net_pay).toBe(direct.net_pay);
		expect(repriced.esic_employee).toBe(direct.esic_employee);
		expect(repriced.frappe_snapshot.earnings).toEqual(
			direct.frappe_snapshot.earnings
		);
		expect(repriced.frappe_snapshot.pricingInput).toEqual(
			original.frappe_snapshot.pricingInput
		);
	});

	it('refuses to reprice a snapshot without frozen inputs', () => {
		const original = priceFrappePayroll(indiaInput);
		const { pricingInput: _dropped, ...legacy } = original.frappe_snapshot;
		expect(() => priceFrappePayrollFromSnapshot(legacy, basicOverride)).toThrow(
			FrappeSnapshotPricingInputError
		);
		expect(() => priceFrappePayrollFromSnapshot(legacy, basicOverride)).toThrow(
			expect.objectContaining({ code: 'pricing_input_unavailable' })
		);
	});

	it('names override refusals for statutory, correction and missing lines', () => {
		const correction: FrappeCorrectionAdapterLine = {
			correction_id: 9,
			employee_id: 7,
			source_slip_id: 55,
			source_month: '2026-01',
			target_month: '2026-02',
			component_name: 'Arrears',
			component_abbreviation: 'ARR',
			component_type: 'earning',
			amount: 5_000,
			taxable: true,
			is_additional_salary: true,
		};
		const withCorrection = priceFrappePayroll({
			...indiaInput,
			corrections: [correction],
		});
		expect(() =>
			priceFrappePayroll(indiaInput, {
				overrides: [
					{
						componentType: 'deduction',
						name: 'Employee State Insurance',
						abbreviation: '',
						amount: 1,
					},
				],
			})
		).toThrow(expect.objectContaining({ code: 'component_not_found' }));
		expect(() =>
			priceFrappePayrollFromSnapshot(withCorrection.frappe_snapshot, [
				{
					componentType: 'earning',
					name: 'Arrears',
					abbreviation: 'ARR',
					amount: 6_000,
				},
			])
		).toThrow(FrappePriceOverrideError);
		expect(() =>
			priceFrappePayrollFromSnapshot(withCorrection.frappe_snapshot, [
				{
					componentType: 'earning',
					name: 'Arrears',
					abbreviation: 'ARR',
					amount: 6_000,
				},
			])
		).toThrow(
			expect.objectContaining({ code: 'correction_component_not_editable' })
		);
		const statutoryStructure = priceFrappePayroll({
			...monthly,
			terms: {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 30_000 },
					{
						name: 'Provident Fund',
						abbreviation: 'PF',
						type: 'deduction',
						amount: 3_600,
					},
				],
			},
		});
		expect(() =>
			priceFrappePayrollFromSnapshot(statutoryStructure.frappe_snapshot, [
				{
					componentType: 'deduction',
					name: 'Provident Fund',
					abbreviation: 'PF',
					amount: 1,
				},
			])
		).toThrow(
			expect.objectContaining({ code: 'statutory_component_not_editable' })
		);
	});

	it('preserves a correction line named like a statutory row through regional replacement', () => {
		const correction: FrappeCorrectionAdapterLine = {
			correction_id: 11,
			employee_id: 7,
			source_slip_id: 55,
			source_month: '2026-01',
			target_month: '2026-02',
			component_name: 'Provident Fund',
			component_abbreviation: 'PF',
			component_type: 'deduction',
			amount: 500,
			taxable: false,
			is_additional_salary: true,
		};
		const slip = priceFrappePayroll({
			...monthly,
			terms: {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 30_000 },
				],
			},
			india: { enableEpf: true, epfApplicable: true },
			corrections: [correction],
		});
		const pfRows = slip.frappe_snapshot.deductions.filter(
			(row) => row.name === 'Provident Fund'
		);
		expect(pfRows).toHaveLength(2);
		expect(pfRows.some((row) => 'additionalSalary' in row)).toBe(true);
		expect(slip.frappe_snapshot.pricingInput.corrections).toMatchObject([
			{ correction_id: 11, component_name: 'Provident Fund' },
		]);
	});
});
