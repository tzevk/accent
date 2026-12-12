import { describe, expect, it } from 'vitest';
import {
	calculateIndiaIncomeTax,
	INDIA_NEW_TAX_REGIME_2025_2026,
} from './india-income-tax';
import {
	derivePayrollPeriodFactor,
	type ExplicitCalendarDateEvidence,
	type PayrollPeriodFactorBlockerCode,
	type PayrollPeriodFactorInput,
} from './payroll-period-factor';

function explicitDate(date: string): ExplicitCalendarDateEvidence {
	return { state: 'explicit', date };
}

const NO_RELIEVING_DATE: ExplicitCalendarDateEvidence = {
	state: 'explicit_none',
};

/**
 * Captured fixture window (scripts/payroll/reference): fiscal year
 * 2026-04-01 to 2027-03-31, Monthly payroll, joining at the fiscal-year
 * start unless a test says otherwise.
 */
function factorInput(
	overrides: Partial<PayrollPeriodFactorInput> = {}
): PayrollPeriodFactorInput {
	return {
		payrollPeriodStartDate: '2026-04-01',
		payrollPeriodEndDate: '2027-03-31',
		slipPeriodStartDate: '2026-10-01',
		slipPeriodEndDate: '2026-10-31',
		payrollFrequency: 'Monthly',
		joiningDate: explicitDate('2026-04-01'),
		relievingDate: NO_RELIEVING_DATE,
		...overrides,
	};
}

function calculated(input: PayrollPeriodFactorInput) {
	const result = derivePayrollPeriodFactor(input);
	expect(result.kind).toBe('calculated');
	if (result.kind !== 'calculated') throw new Error('expected calculated');
	return result;
}

function blockerCodes(
	input: PayrollPeriodFactorInput
): PayrollPeriodFactorBlockerCode[] {
	const result = derivePayrollPeriodFactor(input);
	expect(result.kind).toBe('blocked');
	if (result.kind !== 'blocked') throw new Error('expected blocked');
	return result.blockers.map(({ code }) => code);
}

describe('monthly remaining sub-periods inside the payroll period', () => {
	it('counts 12 remaining sub-periods for a full year starting in April', () => {
		const result = calculated(
			factorInput({
				slipPeriodStartDate: '2026-04-01',
				slipPeriodEndDate: '2026-04-30',
			})
		);

		expect(result.totalSubPeriods.toString()).toBe('12');
		expect(result.remainingSubPeriods.toString()).toBe('12');
		expect(result.remainingSubPeriodsEvidence).toEqual({
			state: 'explicit',
			amount: '12',
		});
	});

	it('counts 6 remaining sub-periods for the captured October midyear case', () => {
		const result = calculated(factorInput());

		expect(result.totalSubPeriods.toString()).toBe('12');
		expect(result.remainingSubPeriods.toString()).toBe('6');
		expect(result.remainingSubPeriodsEvidence).toEqual({
			state: 'explicit',
			amount: '6',
		});
		expect(result.clippedPeriodStartDate).toBe('2026-04-01');
		expect(result.clippedPeriodEndDate).toBe('2027-03-31');
	});

	it('reproduces the captured fixture tax when the derivation feeds income tax', () => {
		const derivation = calculated(factorInput());

		const result = calculateIndiaIncomeTax({
			taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
			payrollPeriodStart: '2026-04-01',
			openingTaxableEarnings: { state: 'explicit', amount: '960000' },
			openingTaxDeducted: { state: 'explicit', amount: '62000' },
			currentTaxableEarnings: { state: 'explicit', amount: '180000' },
			fullCycleTaxableEarnings: { state: 'explicit', amount: '180000' },
			remainingSubPeriods: derivation.remainingSubPeriodsEvidence,
			precision: 2,
			rounding: 'commercial',
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.annualTax.totalTaxAmount.toString()).toBe('200720');
		expect(result.previousPaidTaxes.toString()).toBe('62000');
		expect(result.payPeriodTds.toString()).toBe('23120');
	});

	it('counts 1 remaining sub-period in the final March month', () => {
		const result = calculated(
			factorInput({
				slipPeriodStartDate: '2027-03-01',
				slipPeriodEndDate: '2027-03-31',
			})
		);

		expect(result.remainingSubPeriods.toString()).toBe('1');
	});

	it('keeps 6 when the employee joins mid-October (upstream joining clip)', () => {
		// Upstream Monthly remaining is counted from the slip start to the
		// clipped period end; the joining-clipped period start does not
		// change it. The partial first month is spread by the income-tax
		// payment-days share, not by this count.
		const result = calculated(
			factorInput({ joiningDate: explicitDate('2026-10-16') })
		);

		expect(result.clippedPeriodStartDate).toBe('2026-10-16');
		expect(result.remainingSubPeriods.toString()).toBe('6');
	});

	it('counts only months through a mid-December relieving date', () => {
		const result = calculated(
			factorInput({ relievingDate: explicitDate('2026-12-15') })
		);

		expect(result.clippedPeriodEndDate).toBe('2026-12-15');
		expect(result.totalSubPeriods.toString()).toBe('12');
		expect(result.remainingSubPeriods.toString()).toBe('3');
	});

	it('counts a mid-month payroll period like the upstream test (12, then 1)', () => {
		const period = {
			payrollPeriodStartDate: '2024-07-16',
			payrollPeriodEndDate: '2025-07-15',
			joiningDate: explicitDate('2024-07-16'),
		};

		const first = calculated(
			factorInput({
				...period,
				slipPeriodStartDate: '2024-07-16',
				slipPeriodEndDate: '2024-08-15',
			})
		);
		expect(first.totalSubPeriods.toString()).toBe('12');
		expect(first.remainingSubPeriods.toString()).toBe('12');

		// The period end day (15th) is before the slip start day (16th), so
		// the last month adds no extra count upstream.
		const last = calculated(
			factorInput({
				...period,
				slipPeriodStartDate: '2025-06-16',
				slipPeriodEndDate: '2025-07-15',
			})
		);
		expect(last.remainingSubPeriods.toString()).toBe('1');
	});
});

describe('payroll frequency: Accent monthly only', () => {
	it('refuses a known upstream non-monthly frequency by name', () => {
		expect(blockerCodes(factorInput({ payrollFrequency: 'Weekly' }))).toEqual([
			'unsupported-payroll-frequency',
		]);
	});

	it('blocks an unknown frequency string as invalid, never as Monthly', () => {
		expect(
			blockerCodes(factorInput({ payrollFrequency: 'Quarterly' }))
		).toEqual(['invalid-payroll-frequency']);
	});

	it('blocks a missing frequency instead of defaulting to Monthly', () => {
		expect(
			blockerCodes(
				factorInput({
					payrollFrequency: undefined as unknown as string,
				})
			)
		).toEqual(['missing-payroll-frequency']);
	});
});

describe('missing or invalid evidence blocks instead of defaulting', () => {
	it('blocks when joining evidence was not read or is unavailable', () => {
		expect(
			blockerCodes(factorInput({ joiningDate: { state: 'missing' } }))
		).toEqual(['missing-joining-date']);
		expect(
			blockerCodes(factorInput({ joiningDate: { state: 'unavailable' } }))
		).toEqual(['unavailable-joining-date']);
	});

	it('blocks an explicit none joining date (upstream requires a joining date)', () => {
		expect(
			blockerCodes(factorInput({ joiningDate: { state: 'explicit_none' } }))
		).toEqual(['missing-joining-date']);
	});

	it('blocks when relieving evidence was not read or is unavailable', () => {
		expect(
			blockerCodes(factorInput({ relievingDate: { state: 'missing' } }))
		).toEqual(['missing-relieving-date']);
		expect(
			blockerCodes(factorInput({ relievingDate: { state: 'unavailable' } }))
		).toEqual(['unavailable-relieving-date']);
	});

	it('blocks impossible calendar dates without Date rollover', () => {
		expect(
			blockerCodes(factorInput({ slipPeriodStartDate: '2026-02-30' }))
		).toEqual(['invalid-slip-period-start-date']);
		expect(
			blockerCodes(factorInput({ payrollPeriodEndDate: '31-03-2027' }))
		).toEqual(['invalid-payroll-period-end-date']);
	});

	it('collects every missing plain date as its own blocker', () => {
		expect(
			blockerCodes(
				factorInput({
					payrollPeriodStartDate: '',
					slipPeriodEndDate: undefined as unknown as string,
				})
			)
		).toEqual([
			'missing-payroll-period-start-date',
			'missing-slip-period-end-date',
		]);
	});
});

describe('period windows outside or reversed against the payroll period', () => {
	it('blocks a slip wholly before the payroll period', () => {
		expect(
			blockerCodes(
				factorInput({
					slipPeriodStartDate: '2026-03-01',
					slipPeriodEndDate: '2026-03-31',
					joiningDate: explicitDate('2026-03-01'),
				})
			)
		).toEqual(['slip-period-outside-payroll-period']);
	});

	it('blocks a slip overlapping the payroll period end instead of clipping it', () => {
		expect(
			blockerCodes(
				factorInput({
					slipPeriodStartDate: '2027-03-15',
					slipPeriodEndDate: '2027-04-15',
				})
			)
		).toEqual(['slip-period-outside-payroll-period']);
	});

	it('blocks a slip overlapping the payroll period start', () => {
		expect(
			blockerCodes(
				factorInput({
					slipPeriodStartDate: '2026-03-16',
					slipPeriodEndDate: '2026-04-15',
				})
			)
		).toEqual(['slip-period-outside-payroll-period']);
	});

	it('blocks reversed payroll and slip periods', () => {
		expect(
			blockerCodes(
				factorInput({
					payrollPeriodStartDate: '2027-03-31',
					payrollPeriodEndDate: '2026-04-01',
				})
			)
		).toEqual(['payroll-period-end-before-start']);
		expect(
			blockerCodes(
				factorInput({
					slipPeriodStartDate: '2026-10-31',
					slipPeriodEndDate: '2026-10-01',
				})
			)
		).toEqual(['slip-period-end-before-start']);
	});
});

describe('employment dates against the slip period', () => {
	it('blocks joining after the slip period end', () => {
		expect(
			blockerCodes(factorInput({ joiningDate: explicitDate('2026-11-05') }))
		).toEqual(['joining-date-after-slip-period-end']);
	});

	it('blocks relieving before the slip period start', () => {
		expect(
			blockerCodes(factorInput({ relievingDate: explicitDate('2026-09-15') }))
		).toEqual(['relieving-date-before-slip-period-start']);
	});

	it('blocks joining after relieving inside the slip period', () => {
		expect(
			blockerCodes(
				factorInput({
					joiningDate: explicitDate('2026-10-20'),
					relievingDate: explicitDate('2026-10-10'),
				})
			)
		).toEqual(['joining-date-after-relieving-date']);
	});
});
