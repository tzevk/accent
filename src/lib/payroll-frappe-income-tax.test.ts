import { describe, expect, it } from 'vitest';

import {
	calculateFrappeIncomeTax,
	type FrappeIncomeTaxInput,
	type FrappeIncomeTaxSlabConfig,
} from '@/lib/payroll-frappe-income-tax';

/**
 * Worked examples are the upstream reference figures, hardcoded:
 * slab-band taxes and cess behaviour from the HRMS income-tax-slab tests,
 * the relief-band cap from the salary-slip tax-relief test, surcharge
 * marginal relief at the ₹2 Cr / ₹5 Cr thresholds from the India Payroll
 * tests, and the opening-balance slip whose October TDS is 7691.
 */

const SIMPLE_SLABS: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{ fromAmount: 0, toAmount: 300000, percent: 0 },
		{ fromAmount: 300000, toAmount: 700000, percent: 5 },
		{ fromAmount: 700000, toAmount: 1000000, percent: 10 },
		{ fromAmount: 1000000, toAmount: 0, percent: 30 },
	],
};

const PLUS_ONE_SLABS: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{ fromAmount: 0, toAmount: 300000, percent: 0 },
		{ fromAmount: 300001, toAmount: 700000, percent: 5 },
		{ fromAmount: 700001, toAmount: 1000000, percent: 10 },
		{ fromAmount: 1000001, toAmount: 0, percent: 30 },
	],
};

const CESS_4 = [
	{
		description: 'Health & Education Cess',
		percent: 4,
		minTaxableIncome: 0,
		maxTaxableIncome: 0,
	},
];

const NEW_REGIME_SURCHARGE = [
	{
		description: 'Surcharge 10%',
		percent: 10,
		minTaxableIncome: 5000001,
		maxTaxableIncome: 10000000,
	},
	{
		description: 'Surcharge 15%',
		percent: 15,
		minTaxableIncome: 10000001,
		maxTaxableIncome: 20000000,
	},
	{
		description: 'Surcharge 25%',
		percent: 25,
		minTaxableIncome: 20000001,
		maxTaxableIncome: 0,
	},
];

const NEW_2024: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{ fromAmount: 0, toAmount: 300000, percent: 0 },
		{ fromAmount: 300001, toAmount: 700000, percent: 5 },
		{ fromAmount: 700001, toAmount: 1000000, percent: 10 },
		{ fromAmount: 1000001, toAmount: 1200000, percent: 15 },
		{ fromAmount: 1200001, toAmount: 1500000, percent: 20 },
		{ fromAmount: 1500001, toAmount: 0, percent: 30 },
	],
	surchargeSlabs: NEW_REGIME_SURCHARGE,
	otherTaxesAndCharges: CESS_4,
	taxReliefLimit: 700000,
	marginalReliefLimit: 727777,
};

const NEW_2025: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{ fromAmount: 0, toAmount: 400000, percent: 0 },
		{ fromAmount: 400001, toAmount: 800000, percent: 5 },
		{ fromAmount: 800001, toAmount: 1200000, percent: 10 },
		{ fromAmount: 1200001, toAmount: 1600000, percent: 15 },
		{ fromAmount: 1600001, toAmount: 2000000, percent: 20 },
		{ fromAmount: 2000001, toAmount: 2400000, percent: 25 },
		{ fromAmount: 2400001, toAmount: 0, percent: 30 },
	],
	surchargeSlabs: NEW_REGIME_SURCHARGE,
	otherTaxesAndCharges: CESS_4,
	taxReliefLimit: 1200000,
	marginalReliefLimit: 1275000,
};

const OLD_2019: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{ fromAmount: 0, toAmount: 250000, percent: 0 },
		{ fromAmount: 250001, toAmount: 500000, percent: 5 },
		{ fromAmount: 500001, toAmount: 1000000, percent: 20 },
		{ fromAmount: 1000001, toAmount: 0, percent: 30 },
	],
	surchargeSlabs: [
		{
			description: 'Surcharge 10%',
			percent: 10,
			minTaxableIncome: 5000001,
			maxTaxableIncome: 10000000,
		},
		{
			description: 'Surcharge 15%',
			percent: 15,
			minTaxableIncome: 10000001,
			maxTaxableIncome: 20000000,
		},
		{
			description: 'Surcharge 25%',
			percent: 25,
			minTaxableIncome: 20000001,
			maxTaxableIncome: 50000000,
		},
		{
			description: 'Surcharge 37%',
			percent: 37,
			minTaxableIncome: 50000001,
			maxTaxableIncome: 0,
		},
	],
	otherTaxesAndCharges: CESS_4,
	taxReliefLimit: 500000,
	marginalReliefLimit: 512500,
};

/** Reference test slab with a gated first band and 4% cess. */
const GATED_SLAB: FrappeIncomeTaxSlabConfig = {
	slabs: [
		{
			fromAmount: 250000,
			toAmount: 500000,
			percent: 5,
			condition: (e) => e > 500000,
		},
		{ fromAmount: 500001, toAmount: 1000000, percent: 20 },
		{ fromAmount: 1000001, toAmount: 0, percent: 30 },
	],
	otherTaxesAndCharges: [{ description: 'cess', percent: 4 }],
};

/** Annual tax when the whole structured earning is this period's figure. */
const annualOn = (earning: number, slab: FrappeIncomeTaxSlabConfig) =>
	calculateFrappeIncomeTax({
		slab,
		currentTaxableEarnings: earning,
		futureTaxableEarnings: 0,
		remainingSubPeriods: 12,
	});

describe('slab band tax', () => {
	it('taxes shared-boundary slabs without taxing a boundary twice', () => {
		expect(annualOn(300000, SIMPLE_SLABS).annualTax).toBe(0);
		expect(annualOn(500000, SIMPLE_SLABS).annualTax).toBe(10000);
		expect(annualOn(1200000, SIMPLE_SLABS).annualTax).toBe(110000);
	});

	it('treats plus-one band notation as the same boundaries', () => {
		expect(annualOn(300000, PLUS_ONE_SLABS).annualTax).toBe(0);
		expect(annualOn(500000, PLUS_ONE_SLABS).annualTax).toBe(10000);
		expect(annualOn(700000, PLUS_ONE_SLABS).annualTax).toBe(20000);
		expect(annualOn(1200000, PLUS_ONE_SLABS).annualTax).toBe(110000);
	});

	it('rounds a fractional earning inside the notation gap to paise', () => {
		// 0.5 above 300000 at 5% is 0.025 of tax; the 2dp money boundary rounds half-up.
		expect(annualOn(300000.5, PLUS_ONE_SLABS).annualTax).toBe(0.03);
	});

	it('applies bands in amount order whatever the stored order', () => {
		const shuffled: FrappeIncomeTaxSlabConfig = {
			slabs: [
				{ fromAmount: 700001, toAmount: 0, percent: 10 },
				{ fromAmount: 300001, toAmount: 700000, percent: 5 },
				{ fromAmount: 0, toAmount: 300000, percent: 0 },
			],
		};
		expect(annualOn(800000, shuffled).annualTax).toBe(30000);
	});

	it('skips a gated band until its condition holds', () => {
		expect(annualOn(400000, GATED_SLAB).annualTax).toBe(0);
		expect(annualOn(600000, GATED_SLAB).baseTax).toBe(32500);
	});
});

describe('other charges (cess)', () => {
	it('charges cess on the base tax', () => {
		const result = annualOn(1500000, {
			...SIMPLE_SLABS,
			otherTaxesAndCharges: CESS_4,
		});
		expect(result.baseTax).toBe(200000);
		expect(result.otherCharges).toBe(8000);
		expect(result.annualTax).toBe(208000);
	});

	it('skips a charge outside its income range', () => {
		const result = annualOn(1500000, {
			...SIMPLE_SLABS,
			otherTaxesAndCharges: [
				{ percent: 4, minTaxableIncome: 10000000, maxTaxableIncome: 0 },
			],
		});
		expect(result.otherCharges).toBe(0);
		expect(result.annualTax).toBe(200000);
	});

	it('never applies surcharge marginal relief inside other charges', () => {
		const result = annualOn(5100000, {
			...SIMPLE_SLABS,
			otherTaxesAndCharges: [
				{
					description: 'Surcharge 10%',
					percent: 25,
					minTaxableIncome: 0,
					maxTaxableIncome: 0,
				},
			],
		});
		expect(result.baseTax).toBe(1280000);
		expect(result.otherCharges).toBe(320000);
		expect(result.annualTax).toBe(1600000);
	});
});

describe('relief limit and relief band', () => {
	it('returns zero tax at the relief limit', () => {
		const slab: FrappeIncomeTaxSlabConfig = {
			...SIMPLE_SLABS,
			taxReliefLimit: 700000,
		};
		expect(annualOn(700000, slab).annualTax).toBe(0);
		expect(annualOn(800000, slab).annualTax).toBe(30000);
	});

	it('caps base tax at the excess over the relief limit inside the relief band', () => {
		const slab: FrappeIncomeTaxSlabConfig = {
			...GATED_SLAB,
			taxReliefLimit: 1200000,
			marginalReliefLimit: 1275000,
		};
		const result = annualOn(1250000, slab);
		// Uncapped band tax is 187500; the cap leaves 1250000 - 1200000, plus 4% cess.
		expect(result.baseTax).toBe(50000);
		expect(result.otherCharges).toBe(2000);
		expect(result.annualTax).toBe(52000);
	});

	it('honours the higher 2025-26 relief limit over 2024-25', () => {
		expect(annualOn(900000, NEW_2025).annualTax).toBe(0);
		const result = annualOn(900000, NEW_2024);
		expect(result.baseTax).toBe(40000);
		expect(result.annualTax).toBe(41600);
	});

	it('subtracts the standard exemption before the relief limit (new regime)', () => {
		const slab: FrappeIncomeTaxSlabConfig = {
			...NEW_2024,
			standardTaxExemptionAmount: 75000,
		};
		expect(annualOn(775000, slab).annualTax).toBe(0);
		const justOver = annualOn(775001, slab);
		expect(justOver.taxableEarnings).toBe(700001);
		expect(justOver.baseTax).toBe(1);
		expect(justOver.annualTax).toBe(1.04);
	});
});

describe('surcharge with marginal relief', () => {
	it('applies the 10% tier and charges cess on base tax plus surcharge', () => {
		const result = annualOn(6000000, NEW_2024);
		expect(result.baseTax).toBe(1490000);
		expect(result.surcharge).toBe(149000);
		expect(result.otherCharges).toBe(65560);
		expect(result.annualTax).toBe(1704560);
	});

	it('leaves the 15% tier untouched where excess income covers excess tax', () => {
		const result = annualOn(15000000, NEW_2024);
		expect(result.baseTax).toBe(4190000);
		expect(result.surcharge).toBe(628500);
		expect(result.annualTax).toBe(5011240);
	});

	it('relieves the 25% tier just above ₹2 Cr to tax at threshold plus excess income', () => {
		const result = annualOn(20125000, NEW_2024);
		expect(result.baseTax).toBe(5727500);
		expect(result.surcharge).toBe(940999.35);
		expect(result.surcharge).toBeLessThan(1431875);
		expect(result.baseTax + result.surcharge).toBeCloseTo(6668499.35, 2);
		expect(result.annualTax).toBe(6935239.32);
	});

	it('relieves the old-regime 37% tier just above ₹5 Cr', () => {
		const result = annualOn(50125000, OLD_2019);
		expect(result.baseTax).toBe(14850000);
		expect(result.surcharge).toBe(3790624.38);
		expect(result.surcharge).toBeLessThan(5494500);
		expect(result.annualTax).toBe(19386249.35);
	});

	it('applies the full 37% tier well above ₹5 Cr', () => {
		const result = annualOn(60000000, OLD_2019);
		expect(result.baseTax).toBe(17812500);
		expect(result.surcharge).toBe(6590625);
		expect(result.annualTax).toBe(25379250);
	});

	it('charges no surcharge below ₹50 L', () => {
		const result = annualOn(4000000, NEW_2024);
		expect(result.surcharge).toBe(0);
		expect(result.annualTax).toBe(925600);
	});

	it('relieves the surcharge to zero exactly at the ₹50 L tier threshold', () => {
		const result = annualOn(5000001, NEW_2024);
		expect(result.baseTax).toBe(1190000.3);
		expect(result.surcharge).toBe(0);
		expect(result.annualTax).toBe(1237600.31);
	});
});

describe('annualized spread over remaining periods', () => {
	it('reproduces the opening-balance slip: October TDS of 7691', () => {
		const result = calculateFrappeIncomeTax({
			slab: {
				...GATED_SLAB,
				allowTaxExemption: true,
				standardTaxExemptionAmount: 50000,
			},
			openingTaxableEarnings: 466800,
			openingTaxDeducted: 46644,
			currentTaxableEarnings: 77800,
			remainingSubPeriods: 6,
		});
		expect(result.futureTaxableEarnings).toBe(389000);
		expect(result.structuredTaxableEarnings).toBe(883600);
		expect(result.baseTax).toBe(89220);
		expect(result.otherCharges).toBe(3568.8);
		expect(result.structuredAnnualTax).toBe(92788.8);
		expect(result.previousTotalPaidTaxes).toBe(46644);
		expect(result.remainingPeriodsForDeduction).toBe(6);
		expect(result.currentStructuredTax).toBe(7690.8);
		expect(result.deduction).toBe(7691);
	});

	it('gives the same deduction when the same history sits on prior slips', () => {
		const result = calculateFrappeIncomeTax({
			slab: {
				...GATED_SLAB,
				allowTaxExemption: true,
				standardTaxExemptionAmount: 50000,
			},
			previousTaxableEarnings: 466800,
			previousTaxPaid: 46644,
			currentTaxableEarnings: 77800,
			remainingSubPeriods: 6,
		});
		expect(result.previousTaxableEarnings).toBe(466800);
		expect(result.openingTaxableEarnings).toBe(0);
		expect(result.deduction).toBe(7691);
	});

	it('extrapolates future periods from the full-month current figure', () => {
		const derived = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 100000,
			remainingSubPeriods: 12,
		});
		expect(derived.futureTaxableEarnings).toBe(1100000);
		expect(derived.structuredTaxableEarnings).toBe(1200000);
		expect(derived.annualTax).toBe(110000);

		const explicit = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 100000,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 12,
		});
		expect(explicit.futureTaxableEarnings).toBe(0);
		expect(explicit.annualTax).toBe(0);
	});

	it('spreads by the payment-days share in a joining month', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 50000,
			currentFullMonthTaxableEarnings: 100000,
			remainingSubPeriods: 12,
			paymentDaysShare: 0.5,
		});
		expect(result.futureTaxableEarnings).toBe(1100000);
		expect(result.structuredTaxableEarnings).toBe(1150000);
		expect(result.annualTax).toBe(95000);
		expect(result.remainingPeriodsForDeduction).toBe(11.5);
		expect(result.currentStructuredTax).toBe(8260.87);
		expect(result.deduction).toBe(4130);
	});

	it('deducts nothing when no sub-periods remain', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 500000,
			remainingSubPeriods: 0,
		});
		expect(result.annualTax).toBe(10000);
		expect(result.currentStructuredTax).toBe(0);
		expect(result.deduction).toBe(0);
	});

	it('never deducts a negative amount when prior tax was overpaid', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 500000,
			futureTaxableEarnings: 0,
			previousTaxPaid: 20000,
			remainingSubPeriods: 12,
		});
		expect(result.annualTax).toBe(10000);
		expect(result.currentStructuredTax).toBe(-833.33);
		expect(result.currentTax).toBe(0);
		expect(result.deduction).toBe(0);
	});

	it('rounds the deduction half-up to whole rupees', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 500110,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 1,
		});
		expect(result.annualTax).toBe(10005.5);
		expect(result.deduction).toBe(10006);
	});

	it('accepts stored DECIMAL text for money figures', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: '500000',
			futureTaxableEarnings: '0',
			remainingSubPeriods: 12,
		});
		expect(result.annualTax).toBe(10000);
		expect(result.deduction).toBe(833);
	});
});

describe('exemptions and supplemental figures', () => {
	it('selects declaration, then proof when proof deduction is forced', () => {
		const slab: FrappeIncomeTaxSlabConfig = {
			...SIMPLE_SLABS,
			allowTaxExemption: true,
			standardTaxExemptionAmount: 50000,
		};
		const declared = calculateFrappeIncomeTax({
			slab,
			currentTaxableEarnings: 1000000,
			futureTaxableEarnings: 0,
			declarationExemptionAmount: 120000,
			remainingSubPeriods: 12,
		});
		expect(declared.taxableEarnings).toBe(830000);
		expect(declared.annualTax).toBe(33000);

		const proved = calculateFrappeIncomeTax({
			slab,
			currentTaxableEarnings: 1000000,
			futureTaxableEarnings: 0,
			declarationExemptionAmount: 120000,
			proofExemptionAmount: 200000,
			deductTaxForUnsubmittedProof: true,
			remainingSubPeriods: 12,
		});
		expect(proved.exemptionDeclarationAmount).toBe(200000);
		expect(proved.taxableEarnings).toBe(750000);
		expect(proved.annualTax).toBe(25000);
	});

	it('keeps the standard exemption and ignores declarations when exemption is not allowed', () => {
		const result = calculateFrappeIncomeTax({
			slab: {
				...SIMPLE_SLABS,
				allowTaxExemption: false,
				standardTaxExemptionAmount: 50000,
			},
			currentTaxableEarnings: 1000000,
			futureTaxableEarnings: 0,
			declarationExemptionAmount: 120000,
			remainingSubPeriods: 12,
		});
		expect(result.exemptionDeclarationAmount).toBe(0);
		expect(result.totalExemptionAmount).toBe(50000);
		expect(result.taxableEarnings).toBe(950000);
		expect(result.annualTax).toBe(45000);
	});

	it('nets exempted deductions per period only when the slab allows exemption', () => {
		const base: FrappeIncomeTaxInput = {
			slab: { ...SIMPLE_SLABS, allowTaxExemption: true },
			previousTaxableEarnings: 500000,
			previousExemptedEarnings: 100000,
			currentTaxableEarnings: 100000,
			currentExemptedEarnings: 20000,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 12,
		};
		const allowed = calculateFrappeIncomeTax(base);
		expect(allowed.previousTaxableEarnings).toBe(400000);
		expect(allowed.currentTaxableEarnings).toBe(80000);
		expect(allowed.structuredTaxableEarnings).toBe(480000);
		expect(allowed.annualTax).toBe(9000);

		const denied = calculateFrappeIncomeTax({
			...base,
			slab: { ...SIMPLE_SLABS, allowTaxExemption: false },
		});
		expect(denied.structuredTaxableEarnings).toBe(600000);
		expect(denied.annualTax).toBe(15000);
	});

	it('includes ordinary additional earnings in the structured base', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 400000,
			additionalTaxableEarnings: 100000,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 12,
		});
		expect(result.structuredTaxableEarnings).toBe(500000);
		expect(result.annualTax).toBe(10000);
	});

	it('taxes full-tax additional earnings on the difference, in full this month', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 500000,
			additionalEarningsWithFullTax: 100000,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 12,
		});
		expect(result.structuredTaxableEarnings).toBe(500000);
		expect(result.taxableEarnings).toBe(600000);
		expect(result.structuredAnnualTax).toBe(10000);
		expect(result.fullTaxOnAdditionalEarnings).toBe(5000);
		expect(result.annualTax).toBe(15000);
		expect(result.currentTax).toBe(5833.33);
		expect(result.deduction).toBe(5833);
	});

	it('includes other incomes and unclaimed benefits in the structured base', () => {
		const result = calculateFrappeIncomeTax({
			slab: SIMPLE_SLABS,
			currentTaxableEarnings: 450000,
			otherIncomes: 30000,
			unclaimedTaxableBenefits: 20000,
			futureTaxableEarnings: 0,
			remainingSubPeriods: 12,
		});
		expect(result.structuredTaxableEarnings).toBe(500000);
		expect(result.annualTax).toBe(10000);
	});
});

describe('slab requirement', () => {
	it('throws rather than falling back to a percentage of pay', () => {
		expect(() => calculateFrappeIncomeTax({ slab: { slabs: [] } })).toThrow(
			/income tax slab/i
		);
		expect(() =>
			calculateFrappeIncomeTax({} as unknown as FrappeIncomeTaxInput)
		).toThrow(/income tax slab/i);
	});
});
