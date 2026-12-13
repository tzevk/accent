import { describe, expect, it } from 'vitest';
import {
	calculateIndiaAnnualTax,
	calculateIndiaIncomeTax,
	INDIA_INCOME_TAX_UNPORTED_RULES,
	INDIA_NEW_TAX_REGIME_2024_2025,
	INDIA_NEW_TAX_REGIME_2025_2026,
	PINNED_INDIA_TAX_SLABS,
	type ExplicitTaxAmount,
	type IndiaIncomeTaxInput,
	type IndiaTaxSlabDefinition,
} from './india-income-tax';

function explicit(amount: string): ExplicitTaxAmount {
	return { state: 'explicit', amount };
}

/** Inputs that project to a chosen annual taxable amount on the 2025-26 slab. */
function annualTaxInput(
	annualTaxableAmount: string,
	slab: IndiaTaxSlabDefinition = INDIA_NEW_TAX_REGIME_2025_2026
): IndiaIncomeTaxInput {
	// Opening carries the whole projection; current and full-cycle are an
	// explicit zero, and one remaining period adds no future earnings.
	const standard = Number(slab.standardTaxExemptionAmount);
	const opening = String(Number(annualTaxableAmount) + standard);
	return {
		taxSlab: slab,
		payrollPeriodStart: '2026-04-01',
		openingTaxableEarnings: explicit(opening),
		openingTaxDeducted: explicit('0'),
		currentTaxableEarnings: explicit('0'),
		fullCycleTaxableEarnings: explicit('0'),
		remainingSubPeriods: explicit('1'),
		precision: 2,
		rounding: 'commercial',
	};
}

describe('captured midyear reference case', () => {
	it('reproduces projected tax 200720, paid 62000, six periods, TDS 23120', () => {
		// Fixture `midyear-tax-reviewed-opening` in the pinned reference:
		// opening taxable 960000, opening deducted 62000, monthly taxable
		// earnings 180000 from October 2026, New Tax Regime 2025-2026.
		const result = calculateIndiaIncomeTax({
			taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
			payrollPeriodStart: '2026-04-01',
			openingTaxableEarnings: explicit('960000'),
			openingTaxDeducted: explicit('62000'),
			currentTaxableEarnings: explicit('180000'),
			fullCycleTaxableEarnings: explicit('180000'),
			remainingSubPeriods: explicit('6'),
			precision: 2,
			rounding: 'commercial',
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.futureTaxableEarnings.toString()).toBe('900000');
		expect(result.annualTaxableEarningsBeforeExemption.toString()).toBe(
			'2040000'
		);
		expect(result.standardTaxExemptionAmount.toString()).toBe('75000');
		expect(result.annualTaxableAmount.toString()).toBe('1965000');
		expect(result.annualTax.baseTaxBeforeRelief.toString()).toBe('193000');
		expect(result.annualTax.surchargeAmount.toString()).toBe('0');
		expect(result.annualTax.otherChargesAmount.toString()).toBe('7720');
		expect(result.annualTax.totalTaxAmount.toString()).toBe('200720');
		expect(result.previousPaidTaxes.toString()).toBe('62000');
		expect(result.effectiveRemainingSubPeriods.toString()).toBe('6');
		expect(result.payPeriodTds.toString()).toBe('23120');
	});
});

describe('rebate and marginal relief thresholds (New Regime 2025-2026)', () => {
	it('gives zero tax at the 1200000 relief limit with explicit zero openings', () => {
		const result = calculateIndiaIncomeTax({
			...annualTaxInput('1200000'),
			openingTaxableEarnings: explicit('0'),
			currentTaxableEarnings: explicit('1275000'),
			fullCycleTaxableEarnings: explicit('1275000'),
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.annualTaxableAmount.toString()).toBe('1200000');
		// Base tax before relief is 60000; the relief caps it to zero.
		expect(result.annualTax.baseTaxBeforeRelief.toString()).toBe('60000');
		expect(result.annualTax.taxReliefAmount.toString()).toBe('60000');
		expect(result.annualTax.baseTaxAfterRelief.toString()).toBe('0');
		expect(result.annualTax.totalTaxAmount.toString()).toBe('0');
		expect(result.payPeriodTds.toString()).toBe('0');
	});

	it('caps tax at income above the limit under marginal relief', () => {
		const result = calculateIndiaIncomeTax(annualTaxInput('1210000'));

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		// Base 61500 is capped to the 10000 excess over the relief limit,
		// then 4% cess applies to the capped base.
		expect(result.annualTax.baseTaxBeforeRelief.toString()).toBe('61500');
		expect(result.annualTax.baseTaxAfterRelief.toString()).toBe('10000');
		expect(result.annualTax.taxReliefAmount.toString()).toBe('51500');
		expect(result.annualTax.otherChargesAmount.toString()).toBe('400');
		expect(result.annualTax.totalTaxAmount.toString()).toBe('10400');
		expect(result.payPeriodTds.toString()).toBe('10400');
	});

	it('applies no marginal relief at the 1275000 marginal relief limit', () => {
		const result = calculateIndiaIncomeTax(annualTaxInput('1275000'));

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.annualTax.baseTaxBeforeRelief.toString()).toBe('71250');
		expect(result.annualTax.taxReliefAmount.toString()).toBe('0');
		expect(result.annualTax.otherChargesAmount.toString()).toBe('2850');
		expect(result.annualTax.totalTaxAmount.toString()).toBe('74100');
	});
});

describe('surcharge with marginal relief and cess', () => {
	it('charges the full 10% surcharge well inside the 2024-25 band', () => {
		const breakup = calculateIndiaAnnualTax(
			'6000000',
			INDIA_NEW_TAX_REGIME_2024_2025
		);

		expect(breakup.baseTaxBeforeRelief.toString()).toBe('1490000');
		expect(breakup.surchargeTier?.description).toBe('Surcharge 10%');
		expect(breakup.surchargeTier?.percent.toString()).toBe('10');
		expect(breakup.surchargeAmount.toString()).toBe('149000');
		// Cess is 4% of base tax plus surcharge, not of base tax alone.
		expect(breakup.otherChargesAmount.toString()).toBe('65560');
		expect(breakup.totalTaxAmount.toString()).toBe('1704560');
	});

	it('reduces the 25% surcharge so tax plus excess income caps the total', () => {
		const breakup = calculateIndiaAnnualTax(
			'20125000',
			INDIA_NEW_TAX_REGIME_2024_2025
		);

		expect(breakup.baseTaxBeforeRelief.toString()).toBe('5727500');
		expect(breakup.surchargeTier?.description).toBe('Surcharge 25%');
		expect(breakup.surchargeAmount.toString()).toBe('940999.345');
		const taxBeforeCess = breakup.baseTaxAfterRelief.plus(
			breakup.surchargeAmount
		);
		// Tax at the 20000001 threshold (base 5690000.3 plus 15% surcharge
		// 853500.045) plus the 124999 excess income.
		expect(taxBeforeCess.toString()).toBe('6668499.345');
		expect(breakup.otherChargesAmount.toString()).toBe('266739.9738');
		expect(breakup.totalTaxAmount.toString()).toBe('6935239.3188');
	});

	it('applies no surcharge below 5000001', () => {
		const breakup = calculateIndiaAnnualTax(
			'4000000',
			INDIA_NEW_TAX_REGIME_2024_2025
		);

		expect(breakup.surchargeTier).toBeNull();
		expect(breakup.surchargeAmount.toString()).toBe('0');
	});
});

describe('pay-period spreading', () => {
	it('spreads the balance over effective remaining periods with a payment-days share', () => {
		const result = calculateIndiaIncomeTax({
			taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
			payrollPeriodStart: '2026-04-01',
			openingTaxableEarnings: explicit('960000'),
			openingTaxDeducted: explicit('62000'),
			// Half month paid: current earnings are payment-days based,
			// future projection still uses the full-cycle amount.
			currentTaxableEarnings: explicit('90000'),
			fullCycleTaxableEarnings: explicit('180000'),
			remainingSubPeriods: explicit('6'),
			paymentDaysShare: explicit('0.5'),
			precision: 2,
			rounding: 'commercial',
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.annualTaxableAmount.toString()).toBe('1875000');
		expect(result.annualTax.totalTaxAmount.toString()).toBe('182000');
		expect(result.effectiveRemainingSubPeriods.toString()).toBe('5.5');
		// (182000 - 62000) / 5.5 = 21818.1818..., halved for payment days.
		expect(result.payPeriodTdsExact.toString()).toBe('10909.090909090909091');
		// The pipeline reinserts this pre-share amount on the variable tax
		// row and lets payment-days proration apply the share exactly once.
		expect(result.currentPeriodTaxExact.toString()).toBe(
			'21818.181818181818182'
		);
		expect(result.payPeriodTds.toString()).toBe('10909.09');
	});

	it('never deducts a negative amount when tax already paid exceeds annual tax', () => {
		const result = calculateIndiaIncomeTax({
			...annualTaxInput('1965000'),
			openingTaxDeducted: explicit('250000'),
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.annualTax.totalTaxAmount.toString()).toBe('200720');
		expect(result.currentPeriodTaxExact.toString()).toBe('0');
		expect(result.payPeriodTds.toString()).toBe('0');
	});
});

describe('missing evidence blocks instead of defaulting to zero', () => {
	it('blocks on a missing reviewed opening while explicit zero calculates', () => {
		const blocked = calculateIndiaIncomeTax({
			...annualTaxInput('1200000'),
			openingTaxableEarnings: { state: 'missing' },
		});

		expect(blocked.kind).toBe('blocked');
		if (blocked.kind !== 'blocked') return;
		expect(blocked.blockers.map(({ code }) => code)).toEqual([
			'missing-opening-taxable-earnings',
		]);

		const calculated = calculateIndiaIncomeTax({
			...annualTaxInput('1200000'),
			openingTaxableEarnings: explicit('0'),
			currentTaxableEarnings: explicit('1275000'),
			fullCycleTaxableEarnings: explicit('1275000'),
		});
		expect(calculated.kind).toBe('calculated');
	});

	it('collects every missing or unavailable figure as its own blocker', () => {
		const blocked = calculateIndiaIncomeTax({
			taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
			payrollPeriodStart: '2026-04-01',
			openingTaxableEarnings: { state: 'missing' },
			openingTaxDeducted: { state: 'unavailable' },
			currentTaxableEarnings: { state: 'explicit', amount: '180000' },
			fullCycleTaxableEarnings: { state: 'explicit', amount: '180000' },
			remainingSubPeriods: { state: 'missing' },
			precision: 2,
			rounding: 'commercial',
		});

		expect(blocked.kind).toBe('blocked');
		if (blocked.kind !== 'blocked') return;
		expect(blocked.blockers.map(({ code }) => code)).toEqual([
			'missing-opening-taxable-earnings',
			'unavailable-opening-tax-deducted',
			'missing-remaining-sub-periods',
		]);
		expect(blocked.unportedRules).toEqual(INDIA_INCOME_TAX_UNPORTED_RULES);
	});
});

describe('explicit dated slabs and invalid configuration', () => {
	it('throws when the slab effective date is after the payroll period start', () => {
		expect(() =>
			calculateIndiaIncomeTax({
				...annualTaxInput('1000000'),
				payrollPeriodStart: '2025-03-31',
			})
		).toThrow(/effective/i);
	});

	it('throws on slab rows carrying an unported condition', () => {
		const slab: IndiaTaxSlabDefinition = {
			...INDIA_NEW_TAX_REGIME_2025_2026,
			slabs: [
				{
					fromAmount: '0',
					toAmount: '400000',
					percent: '0',
					condition: 'annual_taxable_earning > 0',
				},
				{ fromAmount: '400001', toAmount: '0', percent: '30' },
			],
		};
		expect(() => calculateIndiaAnnualTax('1000000', slab)).toThrow(
			/unported.*condition/i
		);
	});

	it('throws on negative slab percents, malformed amounts and bad precision', () => {
		const negative: IndiaTaxSlabDefinition = {
			...INDIA_NEW_TAX_REGIME_2025_2026,
			slabs: [{ fromAmount: '0', toAmount: '0', percent: '-5' }],
		};
		expect(() => calculateIndiaAnnualTax('1000000', negative)).toThrow(
			/percent/i
		);
		expect(() =>
			calculateIndiaIncomeTax({
				...annualTaxInput('1000000'),
				openingTaxableEarnings: explicit('twelve'),
			})
		).toThrow(/opening taxable earnings/i);
		expect(() =>
			calculateIndiaIncomeTax({ ...annualTaxInput('1000000'), precision: 2.5 })
		).toThrow(/precision/i);
		expect(() =>
			calculateIndiaIncomeTax({
				...annualTaxInput('1000000'),
				remainingSubPeriods: explicit('0'),
			})
		).toThrow(/remainingSubPeriods|remaining.*period/i);
	});

	it('ships the pinned seeded regimes with their effective dates', () => {
		expect(
			PINNED_INDIA_TAX_SLABS['New Tax Regime: 2025-2026']?.effectiveFrom
		).toBe('2025-04-01');
		expect(
			PINNED_INDIA_TAX_SLABS['New Tax Regime: 2024-2025']?.effectiveFrom
		).toBe('2024-04-01');
		expect(PINNED_INDIA_TAX_SLABS['Old Tax Regime: 2019']?.effectiveFrom).toBe(
			'2019-04-01'
		);
		expect(INDIA_INCOME_TAX_UNPORTED_RULES.length).toBeGreaterThan(0);
	});
});
