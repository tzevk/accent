import Decimal, { type Decimal as DecimalInstance } from 'decimal.js';
import { add, div, mul, R, sub } from '@/lib/money';

/**
 * Frappe rounding modes for the pay-period deduction, ported with the
 * engine from the #501 component calculator so this module stays the
 * single income-tax seam (#512): `commercial` is half-up, `bankers` is
 * half-even, and `bankers-legacy` reproduces Frappe's
 * `_bankers_rounding_legacy` (precision-0 ties to the even neighbour; at
 * higher precision a scaled tie goes to floor + 1).
 */
export type PayrollRoundingMode = 'commercial' | 'bankers' | 'bankers-legacy';

function roundPayrollAmount(
	amount: DecimalInstance,
	places: number,
	mode: PayrollRoundingMode
): DecimalInstance {
	if (mode === 'commercial') {
		return amount.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
	}
	if (mode === 'bankers') {
		return amount.toDecimalPlaces(places, Decimal.ROUND_HALF_EVEN);
	}
	if (places === 0) {
		return amount.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN);
	}
	const multiplier = R(10).pow(places);
	const scaled = mul(amount, multiplier);
	const floor = scaled.floor();
	const result = scaled.minus(floor).eq(R('0.5')) ? add(floor, R(1)) : scaled;
	return div(result, multiplier).toDecimalPlaces(
		places,
		Decimal.ROUND_HALF_EVEN
	);
}

/**
 * Pure India Payroll income-tax / TDS calculation for Accent data (#501).
 *
 * Mirrors the pinned upstream semantics (India Payroll
 * a9918501260e01e35138ae2d9af873b136ddc62e, HRMS
 * 1b2d7e034e0de8e30a9e513541d7741710587ad5), verified against the actual
 * sibling source checkouts beside this repo (`../frappe-review/`):
 * `india-payroll/india_payroll/install.py` (seeded slab bands, relief and
 * marginal-relief limits, standard exemption, surcharge/cess tables) and
 * `india-payroll/india_payroll/india_payroll/income_tax_utils.py`
 * (surcharge with marginal relief) at india-payroll `6af2054e`, plus the
 * HRMS income-tax-slab doctype at hrms `5853ecbd`. The sibling clones do
 * not contain the pinned commit objects above; the seeded slab numbers
 * and surcharge rules in those files match this port exactly, and the
 * worked examples in `./india-income-tax.test.ts` are the pinned
 * literals (midyear projection, relief thresholds, surcharge tiers):
 *
 * - Annual tax: full relief up to the slab `taxReliefLimit`, marginal relief
 *   against that limit below `marginalReliefLimit`, one surcharge tier with
 *   marginal relief at the tier threshold, then every other charge (cess)
 *   compounded in slab order on tax plus surcharge.
 * - Projection: opening taxable earnings till date plus current-period
 *   taxable earnings (payment-days basis) plus the full-cycle amount for
 *   each future period (`round(remainingSubPeriods) - 1`, Python rounding)
 *   plus other-source income, less the slab standard exemption. The
 *   standard exemption is credited once even when the regime does not
 *   allow tax-exemption declarations, as in the captured reference case.
 * - Pay period: `(annualTax - taxDeductedTillDate) / (remaining - 1 +
 *   paymentDaysShare)`, floored at zero, then multiplied by the share.
 *
 * The caller supplies the dated slab, the payroll period start, both
 * opening figures, both current-earnings bases, and the remaining periods.
 * Nothing is derived from dates or read from a database here. Rules listed
 * in `INDIA_INCOME_TAX_UNPORTED_RULES` are not modelled; malformed slabs
 * and slab-row conditions throw instead of being silently ignored.
 */

export type IndiaTaxAmountInput = string | number;
type Amount = ReturnType<typeof R>;

/**
 * An explicit figure, or the reason it cannot be used. An explicit amount
 * may be zero: missing evidence never defaults to zero.
 */
export type ExplicitTaxAmount =
	| Readonly<{ state: 'explicit'; amount: IndiaTaxAmountInput }>
	| Readonly<{ state: 'missing' }>
	| Readonly<{ state: 'unavailable' }>;

export type IndiaTaxSlabBand = Readonly<{
	fromAmount: IndiaTaxAmountInput;
	/** Zero means the top open band, as in the upstream seeded slabs. */
	toAmount: IndiaTaxAmountInput;
	percent: IndiaTaxAmountInput;
	/** Upstream evaluates row conditions; this slice rejects them. */
	condition?: string;
}>;

export type IndiaTaxChargeBand = Readonly<{
	description: string;
	percent: IndiaTaxAmountInput;
	/** Zero means unbounded below (or above for the maximum). */
	minTaxableIncome: IndiaTaxAmountInput;
	maxTaxableIncome: IndiaTaxAmountInput;
}>;

/** A dated income tax slab definition, supplied explicitly by the caller. */
export type IndiaTaxSlabDefinition = Readonly<{
	name: string;
	/** Inclusive effective-from date, `YYYY-MM-DD`. */
	effectiveFrom: string;
	disabled?: boolean;
	allowTaxExemption: boolean;
	standardTaxExemptionAmount: IndiaTaxAmountInput;
	taxReliefLimit: IndiaTaxAmountInput;
	marginalReliefLimit: IndiaTaxAmountInput;
	slabs: readonly IndiaTaxSlabBand[];
	surchargeSlabs: readonly IndiaTaxChargeBand[];
	otherTaxesAndCharges: readonly IndiaTaxChargeBand[];
}>;

const SURCHARGE_NEW_REGIME: readonly IndiaTaxChargeBand[] = [
	{
		description: 'Surcharge 10%',
		percent: '10',
		minTaxableIncome: '5000001',
		maxTaxableIncome: '10000000',
	},
	{
		description: 'Surcharge 15%',
		percent: '15',
		minTaxableIncome: '10000001',
		maxTaxableIncome: '20000000',
	},
	{
		description: 'Surcharge 25%',
		percent: '25',
		minTaxableIncome: '20000001',
		maxTaxableIncome: '0',
	},
];

const SURCHARGE_OLD_REGIME: readonly IndiaTaxChargeBand[] = [
	...SURCHARGE_NEW_REGIME.slice(0, 2),
	{
		description: 'Surcharge 25%',
		percent: '25',
		minTaxableIncome: '20000001',
		maxTaxableIncome: '50000000',
	},
	{
		description: 'Surcharge 37%',
		percent: '37',
		minTaxableIncome: '50000001',
		maxTaxableIncome: '0',
	},
];

const HEALTH_AND_EDUCATION_CESS: readonly IndiaTaxChargeBand[] = [
	{
		description: 'Health & Education Cess',
		percent: '4',
		minTaxableIncome: '0',
		maxTaxableIncome: '0',
	},
];

/** Seeded by India Payroll `install.py` at a9918501; the regime used by the captured midyear case. */
export const INDIA_NEW_TAX_REGIME_2025_2026: IndiaTaxSlabDefinition = {
	name: 'New Tax Regime: 2025-2026',
	effectiveFrom: '2025-04-01',
	allowTaxExemption: false,
	standardTaxExemptionAmount: '75000',
	taxReliefLimit: '1200000',
	marginalReliefLimit: '1275000',
	slabs: [
		{ fromAmount: '0', toAmount: '400000', percent: '0' },
		{ fromAmount: '400001', toAmount: '800000', percent: '5' },
		{ fromAmount: '800001', toAmount: '1200000', percent: '10' },
		{ fromAmount: '1200001', toAmount: '1600000', percent: '15' },
		{ fromAmount: '1600001', toAmount: '2000000', percent: '20' },
		{ fromAmount: '2000001', toAmount: '2400000', percent: '25' },
		{ fromAmount: '2400001', toAmount: '0', percent: '30' },
	],
	surchargeSlabs: SURCHARGE_NEW_REGIME,
	otherTaxesAndCharges: HEALTH_AND_EDUCATION_CESS,
};

export const INDIA_NEW_TAX_REGIME_2024_2025: IndiaTaxSlabDefinition = {
	name: 'New Tax Regime: 2024-2025',
	effectiveFrom: '2024-04-01',
	allowTaxExemption: false,
	standardTaxExemptionAmount: '75000',
	taxReliefLimit: '700000',
	marginalReliefLimit: '727777',
	slabs: [
		{ fromAmount: '0', toAmount: '300000', percent: '0' },
		{ fromAmount: '300001', toAmount: '700000', percent: '5' },
		{ fromAmount: '700001', toAmount: '1000000', percent: '10' },
		{ fromAmount: '1000001', toAmount: '1200000', percent: '15' },
		{ fromAmount: '1200001', toAmount: '1500000', percent: '20' },
		{ fromAmount: '1500001', toAmount: '0', percent: '30' },
	],
	surchargeSlabs: SURCHARGE_NEW_REGIME,
	otherTaxesAndCharges: HEALTH_AND_EDUCATION_CESS,
};

export const INDIA_OLD_TAX_REGIME_2019: IndiaTaxSlabDefinition = {
	name: 'Old Tax Regime: 2019',
	effectiveFrom: '2019-04-01',
	allowTaxExemption: true,
	standardTaxExemptionAmount: '50000',
	taxReliefLimit: '500000',
	marginalReliefLimit: '512500',
	slabs: [
		{ fromAmount: '0', toAmount: '250000', percent: '0' },
		{ fromAmount: '250001', toAmount: '500000', percent: '5' },
		{ fromAmount: '500001', toAmount: '1000000', percent: '20' },
		{ fromAmount: '1000001', toAmount: '0', percent: '30' },
	],
	surchargeSlabs: SURCHARGE_OLD_REGIME,
	otherTaxesAndCharges: HEALTH_AND_EDUCATION_CESS,
};

/** The three regimes seeded by the pinned India Payroll install, keyed by slab name. */
export const PINNED_INDIA_TAX_SLABS: Readonly<
	Record<string, IndiaTaxSlabDefinition>
> = {
	'Old Tax Regime: 2019': INDIA_OLD_TAX_REGIME_2019,
	'New Tax Regime: 2024-2025': INDIA_NEW_TAX_REGIME_2024_2025,
	'New Tax Regime: 2025-2026': INDIA_NEW_TAX_REGIME_2025_2026,
};

/**
 * Upstream rules this slice does not model. Callers must confirm none of
 * them applies, or fold its effect into the explicit inputs, before
 * treating a result as filing-ready.
 */
export const INDIA_INCOME_TAX_UNPORTED_RULES = [
	'tax-exemption-declarations-and-proofs',
	'exempted-deductions-before-tax',
	'additional-earnings-with-full-tax',
	'recurring-additional-salary',
	'unclaimed-taxable-benefits',
	'additional-salary-tax-components',
	'multiple-variable-tax-components',
	'slab-row-conditions',
	'payroll-period-factor-derivation',
	'opening-amount-aggregation-and-assignment-date-guard',
	'income-tax-breakup-and-filing-reports',
] as const;

export type IndiaIncomeTaxUnportedRule =
	(typeof INDIA_INCOME_TAX_UNPORTED_RULES)[number];

export type IndiaIncomeTaxBlockerCode =
	| 'missing-tax-slab'
	| 'missing-payroll-period-start'
	| 'missing-opening-taxable-earnings'
	| 'unavailable-opening-taxable-earnings'
	| 'missing-opening-tax-deducted'
	| 'unavailable-opening-tax-deducted'
	| 'missing-current-taxable-earnings'
	| 'unavailable-current-taxable-earnings'
	| 'missing-full-cycle-taxable-earnings'
	| 'unavailable-full-cycle-taxable-earnings'
	| 'missing-remaining-sub-periods'
	| 'unavailable-remaining-sub-periods'
	| 'missing-other-incomes'
	| 'unavailable-other-incomes'
	| 'missing-payment-days-share'
	| 'unavailable-payment-days-share';

export type IndiaIncomeTaxBlocker = Readonly<{
	code: IndiaIncomeTaxBlockerCode;
	field: string;
	message: string;
}>;

export type IndiaIncomeTaxInput = Readonly<{
	/** Dated slab definition; `effectiveFrom` must be on or before the payroll period start. */
	taxSlab: IndiaTaxSlabDefinition;
	/** Payroll period start date, `YYYY-MM-DD`. */
	payrollPeriodStart: string;
	/**
	 * Taxable earnings till date before the current period: submitted
	 * Payroll Slips in the payroll period plus any reviewed opening figure
	 * where that history is incomplete, already de-duplicated by the caller.
	 */
	openingTaxableEarnings: ExplicitTaxAmount;
	/** Tax deducted till date on the same basis: submitted tax rows plus reviewed opening tax. */
	openingTaxDeducted: ExplicitTaxAmount;
	/** Current-period taxable earnings on the payment-days basis. */
	currentTaxableEarnings: ExplicitTaxAmount;
	/** Current-period taxable earnings at full payment days; future periods project from this. */
	fullCycleTaxableEarnings: ExplicitTaxAmount;
	/** Remaining sub-periods including the current one, from the payroll period factor. */
	remainingSubPeriods: ExplicitTaxAmount;
	/** Other-source income for the year. Omitting it means none, as upstream defaults to zero. */
	otherIncomes?: ExplicitTaxAmount;
	/**
	 * Current-period share when the tax row depends on payment days
	 * (`paymentDays / trunc(totalWorkingDays)`). Omitting it means a share
	 * of one, matching a tax row that does not depend on payment days.
	 */
	paymentDaysShare?: ExplicitTaxAmount;
	/** Currency precision for the pay-period deduction; pass the site setting explicitly. */
	precision: number;
	/** Frappe rounding method for the pay-period deduction. */
	rounding: PayrollRoundingMode;
}>;

export type IndiaAnnualTaxBreakup = Readonly<{
	annualTaxableAmount: Amount;
	baseTaxBeforeRelief: Amount;
	/** Base tax removed by the relief limit and marginal relief. */
	taxReliefAmount: Amount;
	baseTaxAfterRelief: Amount;
	surchargeTier: Readonly<{
		description: string;
		percent: Amount;
		minTaxableIncome: Amount;
		maxTaxableIncome: Amount;
	}> | null;
	surchargeAmount: Amount;
	/** Other charges that applied (cess), in slab order, each on the running total. */
	otherCharges: ReadonlyArray<
		Readonly<{ description: string; percent: Amount; amount: Amount }>
	>;
	otherChargesAmount: Amount;
	totalTaxAmount: Amount;
}>;

export type IndiaIncomeTaxResult =
	| Readonly<{
			kind: 'calculated';
			taxSlabName: string;
			taxSlabEffectiveFrom: string;
			payrollPeriodStart: string;
			openingTaxableEarnings: Amount;
			openingTaxDeducted: Amount;
			currentTaxableEarnings: Amount;
			fullCycleTaxableEarnings: Amount;
			otherIncomes: Amount;
			futurePeriods: Amount;
			futureTaxableEarnings: Amount;
			standardTaxExemptionAmount: Amount;
			annualTaxableEarningsBeforeExemption: Amount;
			annualTaxableAmount: Amount;
			annualTax: IndiaAnnualTaxBreakup;
			previousPaidTaxes: Amount;
			remainingSubPeriods: Amount;
			paymentDaysShare: Amount;
			effectiveRemainingSubPeriods: Amount;
			/** Structured tax for this period before the payment-days share, exact. */
			currentPeriodTaxExact: Amount;
			/** Amount to deduct this period after the share, before rounding. */
			payPeriodTdsExact: Amount;
			/** Amount to deduct this period, rounded to the caller precision. */
			payPeriodTds: Amount;
			precision: number;
			rounding: PayrollRoundingMode;
			unportedRules: readonly IndiaIncomeTaxUnportedRule[];
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly IndiaIncomeTaxBlocker[];
			unportedRules: readonly IndiaIncomeTaxUnportedRule[];
	  }>;

// ── Parsing and slab validation ───────────────────────────────────────

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

type ParsedCharge = Readonly<{
	description: string;
	percent: Amount;
	minTaxableIncome: Amount;
	maxTaxableIncome: Amount;
}>;

type ParsedSlab = Readonly<{
	name: string;
	effectiveFrom: string;
	standardTaxExemptionAmount: Amount;
	taxReliefLimit: Amount;
	marginalReliefLimit: Amount;
	bands: ReadonlyArray<
		Readonly<{ fromAmount: Amount; toAmount: Amount; percent: Amount }>
	>;
	surchargeSlabs: readonly ParsedCharge[];
	otherTaxesAndCharges: readonly ParsedCharge[];
}>;

function parseAmount(value: IndiaTaxAmountInput, label: string): Amount {
	if (typeof value === 'number') {
		if (!Number.isFinite(value))
			throw new Error(`Invalid ${label}: ${String(value)}`);
		return R(value);
	}
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
		throw new Error(`Missing or invalid ${label}: ${String(value)}`);
	}
	return R(value);
}

function parsePercent(value: IndiaTaxAmountInput, label: string): Amount {
	const percent = parseAmount(value, label);
	if (percent.lt(0) || percent.gt(100)) {
		throw new Error(`Invalid percent in ${label}: ${String(value)}`);
	}
	return percent;
}

function parseNonNegative(value: IndiaTaxAmountInput, label: string): Amount {
	const amount = parseAmount(value, label);
	if (amount.lt(0)) {
		throw new Error(`Invalid ${label}: must not be negative: ${String(value)}`);
	}
	return amount;
}

function validateDate(value: unknown, label: string): string {
	const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
	if (!match) {
		throw new Error(`Invalid ${label}: expected a YYYY-MM-DD date`);
	}
	const [, yearText, monthText, dayText] = match;
	const year = Number(yearText);
	const month = Number(monthText);
	const day = Number(dayText);
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		throw new Error(`Invalid ${label}: expected a YYYY-MM-DD date`);
	}
	return value as string;
}

function parseCharge(row: IndiaTaxChargeBand, label: string): ParsedCharge {
	if (!row || typeof row !== 'object') {
		throw new Error(`Invalid ${label} in income tax slab`);
	}
	if (typeof row.description !== 'string' || !row.description.trim()) {
		throw new Error(`Missing description in ${label} of income tax slab`);
	}
	return {
		description: row.description,
		percent: parsePercent(row.percent, `${label} percent`),
		minTaxableIncome: parseNonNegative(
			row.minTaxableIncome,
			`${label} minimum taxable income`
		),
		maxTaxableIncome: parseNonNegative(
			row.maxTaxableIncome,
			`${label} maximum taxable income`
		),
	};
}

function parseSlab(slab: IndiaTaxSlabDefinition): ParsedSlab {
	if (!slab || typeof slab !== 'object') {
		throw new Error('Missing or invalid income tax slab');
	}
	if (typeof slab.name !== 'string' || !slab.name.trim()) {
		throw new Error('Missing income tax slab name');
	}
	if (slab.disabled === true) {
		throw new Error(`Income tax slab ${slab.name} is disabled`);
	}
	if (typeof slab.allowTaxExemption !== 'boolean') {
		throw new Error(
			`Invalid allowTaxExemption in income tax slab ${slab.name}`
		);
	}
	const bands = slab.slabs ?? [];
	if (!Array.isArray(bands) || bands.length === 0) {
		throw new Error(`Income tax slab ${slab.name} has no taxable salary slabs`);
	}
	return {
		name: slab.name,
		effectiveFrom: validateDate(
			slab.effectiveFrom,
			`effectiveFrom of income tax slab ${slab.name}`
		),
		standardTaxExemptionAmount: parseNonNegative(
			slab.standardTaxExemptionAmount,
			`standard tax exemption of ${slab.name}`
		),
		taxReliefLimit: parseNonNegative(
			slab.taxReliefLimit,
			`tax relief limit of ${slab.name}`
		),
		marginalReliefLimit: parseNonNegative(
			slab.marginalReliefLimit,
			`marginal relief limit of ${slab.name}`
		),
		bands: bands.map((band, index) => {
			const label = `slab ${index + 1} of ${slab.name}`;
			if (!band || typeof band !== 'object') {
				throw new Error(`Invalid ${label} in income tax slab`);
			}
			if (band.condition !== undefined && typeof band.condition !== 'string') {
				throw new Error(`Invalid condition in ${label}`);
			}
			if (typeof band.condition === 'string' && band.condition.trim()) {
				throw new Error(
					`Unported income tax slab condition in ${label}: slab-row conditions are not evaluated by this slice`
				);
			}
			const fromAmount = parseNonNegative(
				band.fromAmount,
				`${label} from amount`
			);
			const toAmount = parseNonNegative(band.toAmount, `${label} to amount`);
			if (!toAmount.isZero() && toAmount.lt(fromAmount)) {
				throw new Error(`Invalid ${label}: to amount is before from amount`);
			}
			return {
				fromAmount,
				toAmount,
				percent: parsePercent(band.percent, `${label} percent`),
			};
		}),
		surchargeSlabs: (slab.surchargeSlabs ?? []).map((row, index) =>
			parseCharge(row, `surcharge slab ${index + 1}`)
		),
		otherTaxesAndCharges: (slab.otherTaxesAndCharges ?? []).map((row, index) =>
			parseCharge(row, `other charge ${index + 1}`)
		),
	};
}

// ── Annual tax ─────────────────────────────────────────────────────────

/** Inclusive band widths, matching the upstream slab loop exactly. */
function baseTaxFromSlabs(
	annualTaxableAmount: Amount,
	slab: ParsedSlab
): Amount {
	let taxAmount = R(0);
	for (const band of slab.bands) {
		if (band.toAmount.isZero()) {
			if (annualTaxableAmount.gte(band.fromAmount)) {
				taxAmount = add(
					taxAmount,
					div(
						mul(
							sub(add(annualTaxableAmount, R(1)), band.fromAmount),
							band.percent
						),
						R(100)
					)
				);
			}
			continue;
		}
		if (
			annualTaxableAmount.gte(band.fromAmount) &&
			annualTaxableAmount.lt(band.toAmount)
		) {
			taxAmount = add(
				taxAmount,
				div(
					mul(
						sub(add(annualTaxableAmount, R(1)), band.fromAmount),
						band.percent
					),
					R(100)
				)
			);
		} else if (
			annualTaxableAmount.gte(band.fromAmount) &&
			annualTaxableAmount.gte(band.toAmount)
		) {
			taxAmount = add(
				taxAmount,
				div(
					mul(sub(add(band.toAmount, R(1)), band.fromAmount), band.percent),
					R(100)
				)
			);
		}
	}
	return taxAmount;
}

function chargeApplies(
	row: ParsedCharge,
	annualTaxableAmount: Amount
): boolean {
	if (
		!row.minTaxableIncome.isZero() &&
		row.minTaxableIncome.gt(annualTaxableAmount)
	) {
		return false;
	}
	if (
		!row.maxTaxableIncome.isZero() &&
		row.maxTaxableIncome.lt(annualTaxableAmount)
	) {
		return false;
	}
	return true;
}

function surchargeWithMarginalRelief(
	row: ParsedCharge,
	taxAmount: Amount,
	annualTaxableAmount: Amount,
	slab: ParsedSlab
): Amount {
	const rawSurcharge = div(mul(taxAmount, row.percent), R(100));
	const threshold = row.minTaxableIncome;
	const tiers = [...slab.surchargeSlabs].sort((a, b) =>
		a.minTaxableIncome.comparedTo(b.minTaxableIncome)
	);
	let previousRate = R(0);
	for (let index = 0; index < tiers.length; index += 1) {
		const tier = tiers[index];
		if (tier && tier.minTaxableIncome.eq(threshold)) {
			previousRate = index > 0 ? (tiers[index - 1]?.percent ?? R(0)) : R(0);
			break;
		}
	}
	const baseTaxAtThreshold = baseTaxFromSlabs(threshold, slab);
	const surchargeAtThreshold = div(
		mul(baseTaxAtThreshold, previousRate),
		R(100)
	);
	const totalTaxAtThreshold = add(baseTaxAtThreshold, surchargeAtThreshold);
	const excessIncome = sub(annualTaxableAmount, threshold);
	const excessTax = sub(add(taxAmount, rawSurcharge), totalTaxAtThreshold);
	if (excessTax.lte(excessIncome)) return rawSurcharge;
	const reduced = sub(rawSurcharge, sub(excessTax, excessIncome));
	return reduced.lt(0) ? R(0) : reduced;
}

function computeAnnualTax(
	annualTaxableAmount: Amount,
	slab: ParsedSlab
): IndiaAnnualTaxBreakup {
	const baseTaxBeforeRelief = baseTaxFromSlabs(annualTaxableAmount, slab);

	// At or below the relief limit the upstream calculation returns zero
	// before any surcharge or other charge.
	if (annualTaxableAmount.lte(slab.taxReliefLimit)) {
		return {
			annualTaxableAmount,
			baseTaxBeforeRelief,
			taxReliefAmount: baseTaxBeforeRelief,
			baseTaxAfterRelief: R(0),
			surchargeTier: null,
			surchargeAmount: R(0),
			otherCharges: [],
			otherChargesAmount: R(0),
			totalTaxAmount: R(0),
		};
	}

	let baseTaxAfterRelief = baseTaxBeforeRelief;
	if (
		!slab.marginalReliefLimit.isZero() &&
		annualTaxableAmount.gt(slab.taxReliefLimit) &&
		annualTaxableAmount.lt(slab.marginalReliefLimit)
	) {
		const excessOverReliefLimit = sub(annualTaxableAmount, slab.taxReliefLimit);
		if (excessOverReliefLimit.lt(baseTaxBeforeRelief)) {
			baseTaxAfterRelief = excessOverReliefLimit;
		}
	}

	// Only one tier fires for the seeded slabs; iterating in slab order and
	// keeping the last match mirrors the upstream override.
	let surchargeTier: ParsedCharge | null = null;
	let surchargeAmount = R(0);
	for (const row of slab.surchargeSlabs) {
		if (!chargeApplies(row, annualTaxableAmount)) continue;
		surchargeTier = row;
		surchargeAmount = surchargeWithMarginalRelief(
			row,
			baseTaxAfterRelief,
			annualTaxableAmount,
			slab
		);
	}

	let runningTotal = add(baseTaxAfterRelief, surchargeAmount);
	const otherCharges: Array<
		Readonly<{ description: string; percent: Amount; amount: Amount }>
	> = [];
	let otherChargesAmount = R(0);
	for (const row of slab.otherTaxesAndCharges) {
		if (!chargeApplies(row, annualTaxableAmount)) continue;
		const amount = div(mul(runningTotal, row.percent), R(100));
		runningTotal = add(runningTotal, amount);
		otherChargesAmount = add(otherChargesAmount, amount);
		otherCharges.push({
			description: row.description,
			percent: row.percent,
			amount,
		});
	}

	return {
		annualTaxableAmount,
		baseTaxBeforeRelief,
		taxReliefAmount: sub(baseTaxBeforeRelief, baseTaxAfterRelief),
		baseTaxAfterRelief,
		surchargeTier: surchargeTier
			? {
					description: surchargeTier.description,
					percent: surchargeTier.percent,
					minTaxableIncome: surchargeTier.minTaxableIncome,
					maxTaxableIncome: surchargeTier.maxTaxableIncome,
				}
			: null,
		surchargeAmount,
		otherCharges,
		otherChargesAmount,
		totalTaxAmount: runningTotal,
	};
}

/**
 * Annual tax for one projected taxable amount under an explicit slab:
 * relief, then surcharge with marginal relief, then other charges (cess).
 */
export function calculateIndiaAnnualTax(
	annualTaxableAmount: IndiaTaxAmountInput,
	taxSlab: IndiaTaxSlabDefinition
): IndiaAnnualTaxBreakup {
	return computeAnnualTax(
		parseAmount(annualTaxableAmount, 'annual taxable amount'),
		parseSlab(taxSlab)
	);
}

// ── Pay-period projection and spreading ────────────────────────────────

export function calculateIndiaIncomeTax(
	input: IndiaIncomeTaxInput
): IndiaIncomeTaxResult {
	if (!input || typeof input !== 'object') {
		throw new Error('Missing or invalid income tax input');
	}
	if (
		!Number.isInteger(input.precision) ||
		input.precision < 0 ||
		input.precision > 6
	) {
		throw new Error(
			`Invalid precision for pay-period TDS: ${String(input.precision)}`
		);
	}
	if (
		input.rounding !== 'bankers-legacy' &&
		input.rounding !== 'bankers' &&
		input.rounding !== 'commercial'
	) {
		throw new Error(`Unsupported rounding mode: ${String(input.rounding)}`);
	}

	const blockers: IndiaIncomeTaxBlocker[] = [];

	let slab: ParsedSlab | null = null;
	if (!input.taxSlab) {
		blockers.push({
			code: 'missing-tax-slab',
			field: 'taxSlab',
			message:
				'An explicit dated income tax slab is required before calculating TDS.',
		});
	} else {
		slab = parseSlab(input.taxSlab);
	}

	let payrollPeriodStart: string | null = null;
	if (
		input.payrollPeriodStart === undefined ||
		input.payrollPeriodStart === null ||
		input.payrollPeriodStart === ''
	) {
		blockers.push({
			code: 'missing-payroll-period-start',
			field: 'payrollPeriodStart',
			message:
				'The payroll period start date is required before calculating TDS.',
		});
	} else {
		payrollPeriodStart = validateDate(
			input.payrollPeriodStart,
			'payroll period start'
		);
	}
	if (slab && payrollPeriodStart && slab.effectiveFrom > payrollPeriodStart) {
		throw new Error(
			`Income tax slab ${slab.name} is effective from ${slab.effectiveFrom}, after payroll period start ${payrollPeriodStart}`
		);
	}

	function resolveEvidence(
		field: string,
		evidence: ExplicitTaxAmount | undefined,
		label: string,
		missingCode: IndiaIncomeTaxBlockerCode,
		unavailableCode: IndiaIncomeTaxBlockerCode,
		requiredMessage: string
	): Amount | null {
		if (!evidence || typeof evidence !== 'object') {
			blockers.push({ code: missingCode, field, message: requiredMessage });
			return null;
		}
		if (evidence.state === 'missing') {
			blockers.push({ code: missingCode, field, message: requiredMessage });
			return null;
		}
		if (evidence.state === 'unavailable') {
			blockers.push({
				code: unavailableCode,
				field,
				message: `${label} is unavailable: resolve the failed read before calculating TDS.`,
			});
			return null;
		}
		if (evidence.state !== 'explicit') {
			throw new Error(`Unsupported ${label} state`);
		}
		return parseAmount(evidence.amount, label);
	}

	const openingTaxableEarnings = resolveEvidence(
		'openingTaxableEarnings',
		input.openingTaxableEarnings,
		'opening taxable earnings',
		'missing-opening-taxable-earnings',
		'unavailable-opening-taxable-earnings',
		'Reviewed opening taxable earnings are missing: supply an explicit amount, including an explicit zero, before calculating TDS.'
	);
	const openingTaxDeducted = resolveEvidence(
		'openingTaxDeducted',
		input.openingTaxDeducted,
		'opening tax deducted',
		'missing-opening-tax-deducted',
		'unavailable-opening-tax-deducted',
		'Reviewed opening tax deducted is missing: supply an explicit amount, including an explicit zero, before calculating TDS.'
	);
	const currentTaxableEarnings = resolveEvidence(
		'currentTaxableEarnings',
		input.currentTaxableEarnings,
		'current taxable earnings',
		'missing-current-taxable-earnings',
		'unavailable-current-taxable-earnings',
		'Current-period taxable earnings are missing: supply an explicit amount, including an explicit zero, before calculating TDS.'
	);
	const fullCycleTaxableEarnings = resolveEvidence(
		'fullCycleTaxableEarnings',
		input.fullCycleTaxableEarnings,
		'full-cycle taxable earnings',
		'missing-full-cycle-taxable-earnings',
		'unavailable-full-cycle-taxable-earnings',
		'Full-cycle taxable earnings are missing: supply an explicit amount, including an explicit zero, before calculating TDS.'
	);
	const remainingSubPeriods = resolveEvidence(
		'remainingSubPeriods',
		input.remainingSubPeriods,
		'remaining sub-periods',
		'missing-remaining-sub-periods',
		'unavailable-remaining-sub-periods',
		'Remaining sub-periods are missing: supply the payroll period factor explicitly, never a default.'
	);
	const otherIncomes =
		input.otherIncomes === undefined
			? R(0)
			: resolveEvidence(
					'otherIncomes',
					input.otherIncomes,
					'other-source incomes',
					'missing-other-incomes',
					'unavailable-other-incomes',
					'Other-source incomes are missing: supply an explicit amount, including an explicit zero, before calculating TDS.'
				);
	const paymentDaysShare =
		input.paymentDaysShare === undefined
			? R(1)
			: resolveEvidence(
					'paymentDaysShare',
					input.paymentDaysShare,
					'payment-days share',
					'missing-payment-days-share',
					'unavailable-payment-days-share',
					'The payment-days share is missing: supply it explicitly or omit it for a share of one.'
				);

	if (remainingSubPeriods && remainingSubPeriods.lt(1)) {
		throw new Error(
			`Invalid remainingSubPeriods: remaining periods must be at least 1, got ${remainingSubPeriods.toString()}`
		);
	}
	if (paymentDaysShare && (paymentDaysShare.lt(0) || paymentDaysShare.gt(1))) {
		throw new Error(
			`Invalid paymentDaysShare: must be between 0 and 1, got ${paymentDaysShare.toString()}`
		);
	}

	if (
		blockers.length > 0 ||
		!slab ||
		!payrollPeriodStart ||
		!openingTaxableEarnings ||
		!openingTaxDeducted ||
		!currentTaxableEarnings ||
		!fullCycleTaxableEarnings ||
		!remainingSubPeriods ||
		otherIncomes === null ||
		paymentDaysShare === null
	) {
		return {
			kind: 'blocked',
			blockers,
			unportedRules: INDIA_INCOME_TAX_UNPORTED_RULES,
		};
	}

	// Python `round` ties to even; the future projection uses that count.
	const futurePeriods = sub(
		remainingSubPeriods.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN),
		R(1)
	);
	const futureTaxableEarnings = mul(fullCycleTaxableEarnings, futurePeriods);
	const annualTaxableEarningsBeforeExemption = add(
		openingTaxableEarnings,
		currentTaxableEarnings,
		futureTaxableEarnings,
		otherIncomes
	);
	const annualTaxableAmount = sub(
		annualTaxableEarningsBeforeExemption,
		slab.standardTaxExemptionAmount
	);
	const annualTax = computeAnnualTax(annualTaxableAmount, slab);

	const effectiveRemainingSubPeriods = add(
		sub(remainingSubPeriods, R(1)),
		paymentDaysShare
	);
	const structuredTax = effectiveRemainingSubPeriods.gt(0)
		? div(
				sub(annualTax.totalTaxAmount, openingTaxDeducted),
				effectiveRemainingSubPeriods
			)
		: R(0);
	const currentPeriodTaxExact = structuredTax.lt(0) ? R(0) : structuredTax;
	const payPeriodTdsExact = mul(currentPeriodTaxExact, paymentDaysShare);

	return {
		kind: 'calculated',
		taxSlabName: slab.name,
		taxSlabEffectiveFrom: slab.effectiveFrom,
		payrollPeriodStart,
		openingTaxableEarnings,
		openingTaxDeducted,
		currentTaxableEarnings,
		fullCycleTaxableEarnings,
		otherIncomes,
		futurePeriods,
		futureTaxableEarnings,
		standardTaxExemptionAmount: slab.standardTaxExemptionAmount,
		annualTaxableEarningsBeforeExemption,
		annualTaxableAmount,
		annualTax,
		previousPaidTaxes: openingTaxDeducted,
		remainingSubPeriods,
		paymentDaysShare,
		effectiveRemainingSubPeriods,
		currentPeriodTaxExact,
		payPeriodTdsExact,
		payPeriodTds: roundPayrollAmount(
			payPeriodTdsExact,
			input.precision,
			input.rounding
		),
		precision: input.precision,
		rounding: input.rounding,
		unportedRules: INDIA_INCOME_TAX_UNPORTED_RULES,
	};
}
