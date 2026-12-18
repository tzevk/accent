import Decimal from 'decimal.js';

import { R, add, div, mul, roundR, sub } from '@/lib/money';

/**
 * Pure annualized income-tax calculation following the Frappe HR Salary Slip
 * variable-tax rules and the India Payroll surcharge/cess rules, applied to
 * figures the caller supplies. No database, clock, or framework reads.
 *
 * The caller owns prior evidence: taxable earnings and tax already deducted
 * in earlier slips of the period, plus reviewed opening figures where slip
 * history is incomplete. Opening fields here are taken as the reviewed
 * figures the caller resolved; this module never invents them.
 *
 * A configured slab is required. There is deliberately no percentage-of-pay
 * fallback: a missing or empty slab is an error, never a silent zero tax.
 *
 * Calculation order (matching the reference behaviour):
 * 1. Annual structured taxable earnings from previous (slips + opening),
 *    current, future, additional, other-source and unclaimed-benefit
 *    figures, less the total exemption (declaration/proof plus the standard
 *    exemption amount).
 * 2. Annual tax on that figure: nothing at or below the relief limit;
 *    otherwise slab bands, the relief-limit marginal cap, surcharge with
 *    its own marginal relief, then other charges (cess) applied in order
 *    on the running total.
 * 3. Additional earnings flagged for full tax are taxed on the difference
 *    between tax on the grand total and the structured tax.
 * 4. The month's deduction spreads the still-unpaid structured tax over
 *    the periods remaining in the year (current period counted by its
 *    payment-days share), adds the full tax on additional earnings,
 *    floors at zero, applies the payment-days share and rounds.
 *
 * Money arithmetic uses the shared Decimal money helpers. Intermediate
 * values stay unrounded; only the returned figures are rounded (2dp,
 * deduction to whole rupees), converted at this boundary.
 */

/** A money figure as stored/queried code carries it: number or DECIMAL text. */
export type FrappeTaxMoneyInput = number | string;

/** One income-tax slab band. `toAmount` of 0/null/omitted is open-ended. */
export interface FrappeTaxSlabBand {
	fromAmount: FrappeTaxMoneyInput;
	toAmount?: FrappeTaxMoneyInput | null;
	/**
	 * Optional gate on the annual taxable earning, mirroring the reference
	 * slab condition. The reference stores this as an expression string;
	 * callers express it here as a predicate over the earning.
	 */
	percent: number;
	condition?: (annualTaxableEarning: number) => boolean;
}

/** One surcharge tier or other-charge (cess) row. A zero bound is unbounded. */
export interface FrappeTaxChargeBand {
	description?: string;
	percent: number;
	minTaxableIncome?: FrappeTaxMoneyInput | null;
	maxTaxableIncome?: FrappeTaxMoneyInput | null;
}

/** The configurable slab definition for a payroll period. */
export interface FrappeIncomeTaxSlabConfig {
	slabs: readonly FrappeTaxSlabBand[];
	surchargeSlabs?: readonly FrappeTaxChargeBand[];
	/** Applied sequentially on the running tax total (cess after surcharge). */
	otherTaxesAndCharges?: readonly FrappeTaxChargeBand[];
	/**
	 * Standard deduction subtracted in the total exemption amount whether or
	 * not `allowTaxExemption` is set (new-regime slabs rely on this).
	 */
	standardTaxExemptionAmount?: FrappeTaxMoneyInput;
	/**
	 * When true, per-period exempted deductions reduce taxable earnings and
	 * a declaration/proof amount joins the standard exemption.
	 */
	allowTaxExemption?: boolean;
	/** Annual tax is zero at or below this earning. */
	taxReliefLimit?: FrappeTaxMoneyInput;
	/**
	 * India relief band: between the relief limit and this limit, base tax
	 * is capped at the excess of the earning over the relief limit.
	 */
	marginalReliefLimit?: FrappeTaxMoneyInput;
}

export interface FrappeIncomeTaxInput {
	slab: FrappeIncomeTaxSlabConfig;
	/** Taxable earnings on prior slips this period, before exempted deductions. */
	previousTaxableEarnings?: FrappeTaxMoneyInput;
	/** Exempted deductions on prior slips; subtracted only if the slab allows exemption. */
	previousExemptedEarnings?: FrappeTaxMoneyInput;
	/** Current period taxable earnings on the payment-days basis, before exempted deductions. */
	currentTaxableEarnings?: FrappeTaxMoneyInput;
	currentExemptedEarnings?: FrappeTaxMoneyInput;
	/**
	 * Full-month equivalent of the current period, used to extrapolate
	 * future periods. Defaults to `currentTaxableEarnings`.
	 */
	currentFullMonthTaxableEarnings?: FrappeTaxMoneyInput;
	currentFullMonthExemptedEarnings?: FrappeTaxMoneyInput;
	/**
	 * Future structured taxable earnings for the rest of the period.
	 * When omitted, derived as the net full-month current figure times
	 * (rounded remaining periods - 1).
	 */
	futureTaxableEarnings?: FrappeTaxMoneyInput;
	/** One-off additional taxable earnings included in the structured base. */
	additionalTaxableEarnings?: FrappeTaxMoneyInput;
	/** Additional earnings taxed in full this month, outside the structured base. */
	additionalEarningsWithFullTax?: FrappeTaxMoneyInput;
	/** Taxable income from other sources for the period. */
	otherIncomes?: FrappeTaxMoneyInput;
	unclaimedTaxableBenefits?: FrappeTaxMoneyInput;
	/** Declared exemption amount for the period. */
	declarationExemptionAmount?: FrappeTaxMoneyInput;
	/** Proof-submitted exemption amount for the period. */
	proofExemptionAmount?: FrappeTaxMoneyInput;
	/**
	 * When true, the proof amount replaces the declaration amount (the
	 * reference forces this in the last period when proof is unsubmitted).
	 * Only consulted when the slab allows exemption.
	 */
	deductTaxForUnsubmittedProof?: boolean;
	/**
	 * Sub-periods remaining in the payroll period including the current
	 * one (12 at period start for a full-year monthly employee). Default 1.
	 */
	remainingSubPeriods?: number;
	/**
	 * Current period's share by payment days (payment days / total working
	 * days) when the tax component depends on payment days; otherwise 1.
	 */
	paymentDaysShare?: number;
	/** Tax-component amount already deducted on prior slips this period. */
	previousTaxPaid?: FrappeTaxMoneyInput;
	/** Reviewed opening taxable earnings till date (prior-employer/history evidence). */
	openingTaxableEarnings?: FrappeTaxMoneyInput;
	/** Reviewed opening tax deducted till date. */
	openingTaxDeducted?: FrappeTaxMoneyInput;
}

export interface FrappeIncomeTaxResult {
	/** Amount to deduct on this slip: whole rupees, never negative. */
	deduction: number;
	/** Annual taxable earnings including full-tax additional earnings. */
	taxableEarnings: number;
	/** Annual tax on `taxableEarnings` (structured tax plus full tax on additional earnings). */
	annualTax: number;
	/** Annual taxable earnings on which the structured tax is computed. */
	structuredTaxableEarnings: number;
	structuredAnnualTax: number;
	/** Prior-slip taxable earnings net of exempted deductions; excludes the opening figure. */
	previousTaxableEarnings: number;
	openingTaxableEarnings: number;
	/** Current period net of exempted deductions, payment-days basis. */
	currentTaxableEarnings: number;
	currentFullMonthTaxableEarnings: number;
	futureTaxableEarnings: number;
	additionalTaxableEarnings: number;
	additionalEarningsWithFullTax: number;
	otherIncomes: number;
	unclaimedTaxableBenefits: number;
	/** Standard exemption amount subtracted (from the slab config). */
	standardTaxExemptionAmount: number;
	/** Declaration/proof amount actually applied; zero when exemption is not allowed. */
	exemptionDeclarationAmount: number;
	totalExemptionAmount: number;
	/** Structured base tax after the relief-limit cap, before surcharge. */
	baseTax: number;
	surcharge: number;
	/** Other charges/cess on the structured tax. */
	otherCharges: number;
	fullTaxOnAdditionalEarnings: number;
	previousTaxPaid: number;
	openingTaxDeducted: number;
	previousTotalPaidTaxes: number;
	remainingSubPeriods: number;
	paymentDaysShare: number;
	/** Periods over which unpaid structured tax is spread, payment-days aware. */
	remainingPeriodsForDeduction: number;
	currentStructuredTax: number;
	/** Structured current tax plus full tax, before the payment-days share. */
	currentTax: number;
}

// ── Decimal coercion (flt-tolerant, like the reference) ─────────────

/** Stored value to Decimal; blank/garbage/non-finite reads as zero. */
const dec = (v: FrappeTaxMoneyInput | null | undefined): Decimal => {
	try {
		const d = R(v ?? 0);
		return d.isFinite() ? d : R(0);
	} catch {
		return R(0);
	}
};

const num = (v: number | undefined, fallback: number): number => {
	const n = v === undefined ? Number.NaN : Number(v);
	return Number.isFinite(n) ? n : fallback;
};

/** amount x percent / 100, unrounded. */
const pctOfRaw = (amount: Decimal, percent: Decimal): Decimal =>
	div(mul(amount, percent), 100);

const round2 = (d: Decimal): number =>
	d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

// ── Slab machinery ──────────────────────────────────────────────────

interface PreparedSlab {
	bands: readonly FrappeTaxSlabBand[];
	surchargeTiers: readonly FrappeTaxChargeBand[];
	otherCharges: readonly FrappeTaxChargeBand[];
	reliefLimit: Decimal;
	marginalReliefLimit: Decimal | null;
}

/**
 * Slab-band tax on an annual earning. Bands written 0-250000, 250001-400000
 * continue from the previous band's end, so the boundary is not taxed twice
 * and a fractional earning inside the one-rupee notation gap is still taxed.
 * A gated-out band does not advance that continuation.
 */
const baseTaxFromBands = (
	earning: Decimal,
	bands: readonly FrappeTaxSlabBand[]
): Decimal => {
	let tax = R(0);
	let previousTo: Decimal | null = null;
	for (const band of bands) {
		if (band.condition && !band.condition(earning.toNumber())) continue;
		let start = dec(band.fromAmount);
		if (previousTo !== null && start.eq(previousTo.plus(1))) start = previousTo;
		const to = dec(band.toAmount);
		const end = to.isZero() ? earning : to;
		if (earning.gt(start)) {
			const capped = earning.gt(end) ? end : earning;
			tax = tax.plus(pctOfRaw(sub(capped, start), dec(band.percent)));
		}
		previousTo = to.isZero() ? null : to;
	}
	return tax;
};

const chargeApplies = (
	band: FrappeTaxChargeBand,
	earning: Decimal
): boolean => {
	const min = dec(band.minTaxableIncome);
	if (!min.isZero() && min.gt(earning)) return false;
	const max = dec(band.maxTaxableIncome);
	if (!max.isZero() && max.lt(earning)) return false;
	return true;
};

/** Surcharge rate of the tier below `threshold` (sorted by minimum income). */
const previousTierPercent = (
	tiers: readonly FrappeTaxChargeBand[],
	threshold: Decimal
): Decimal => {
	for (let i = 0; i < tiers.length; i += 1) {
		if (dec(tiers[i].minTaxableIncome).eq(threshold)) {
			return i > 0 ? dec(tiers[i - 1].percent) : R(0);
		}
	}
	return R(0);
};

/**
 * One surcharge tier with marginal relief: the total tax just above the
 * tier threshold may exceed the tax at the threshold by no more than the
 * excess income, so any further excess is taken off the surcharge. The
 * relief can reduce the surcharge to zero but never below it.
 */
const surchargeWithRelief = (
	tier: FrappeTaxChargeBand,
	tax: Decimal,
	earning: Decimal,
	slab: PreparedSlab
): Decimal => {
	const raw = pctOfRaw(tax, dec(tier.percent));
	const threshold = dec(tier.minTaxableIncome);
	const baseAtThreshold = baseTaxFromBands(threshold, slab.bands);
	const totalAtThreshold = add(
		baseAtThreshold,
		pctOfRaw(
			baseAtThreshold,
			previousTierPercent(slab.surchargeTiers, threshold)
		)
	);
	const excessIncome = sub(earning, threshold);
	const excessTax = sub(add(tax, raw), totalAtThreshold);
	if (excessTax.lte(excessIncome)) return raw;
	const relieved = sub(raw, sub(excessTax, excessIncome));
	return relieved.isNegative() ? R(0) : relieved;
};

interface SlabTaxBreakdown {
	annualTax: Decimal;
	baseTax: Decimal;
	surcharge: Decimal;
	otherCharges: Decimal;
}

/**
 * Annual tax by slab for one earning: relief-limit zero, band tax, the
 * relief band cap, surcharge with marginal relief, then other charges in
 * order on the running total (so cess is charged on base tax plus surcharge).
 */
const taxBySlab = (earning: Decimal, slab: PreparedSlab): SlabTaxBreakdown => {
	const zero: SlabTaxBreakdown = {
		annualTax: R(0),
		baseTax: R(0),
		surcharge: R(0),
		otherCharges: R(0),
	};
	if (earning.lte(slab.reliefLimit)) return zero;

	let baseTax = baseTaxFromBands(earning, slab.bands);
	if (
		slab.marginalReliefLimit !== null &&
		earning.gt(slab.reliefLimit) &&
		earning.lt(slab.marginalReliefLimit)
	) {
		const excessOverRelief = sub(earning, slab.reliefLimit);
		if (excessOverRelief.lt(baseTax)) baseTax = excessOverRelief;
	}

	let surcharge = R(0);
	for (const tier of slab.surchargeTiers) {
		if (!chargeApplies(tier, earning)) continue;
		// Tiers are non-overlapping; the matching tier replaces, never stacks.
		surcharge = surchargeWithRelief(tier, baseTax, earning, slab);
	}

	let running = add(baseTax, surcharge);
	let otherTotal = R(0);
	for (const charge of slab.otherCharges) {
		if (!chargeApplies(charge, earning)) continue;
		const amount = pctOfRaw(running, dec(charge.percent));
		running = running.plus(amount);
		otherTotal = otherTotal.plus(amount);
	}

	return { annualTax: running, baseTax, surcharge, otherCharges: otherTotal };
};

// ── Annualized calculation ──────────────────────────────────────────

/**
 * This period's income-tax deduction from the annualized figures.
 * Throws when no slab bands are configured: tax is never estimated from
 * a stored percentage instead.
 */
export const calculateFrappeIncomeTax = (
	input: FrappeIncomeTaxInput
): FrappeIncomeTaxResult => {
	const slabConfig = input?.slab;
	if (
		!slabConfig ||
		!Array.isArray(slabConfig.slabs) ||
		slabConfig.slabs.length === 0
	) {
		throw new Error(
			'calculateFrappeIncomeTax: a configured income tax slab with at least one slab band is required'
		);
	}

	const allowExemption = slabConfig.allowTaxExemption === true;
	const standardExemption = dec(slabConfig.standardTaxExemptionAmount);
	const marginalLimit = dec(slabConfig.marginalReliefLimit);
	const prepared: PreparedSlab = {
		bands: [...slabConfig.slabs].sort((a, b) =>
			dec(a.fromAmount).minus(dec(b.fromAmount)).toNumber()
		),
		surchargeTiers: [...(slabConfig.surchargeSlabs ?? [])].sort((a, b) =>
			dec(a.minTaxableIncome).minus(dec(b.minTaxableIncome)).toNumber()
		),
		otherCharges: [...(slabConfig.otherTaxesAndCharges ?? [])],
		reliefLimit: dec(slabConfig.taxReliefLimit),
		marginalReliefLimit: marginalLimit.isZero() ? null : marginalLimit,
	};

	const remainingSubPeriods = num(input.remainingSubPeriods, 1);
	const paymentDaysShare = num(input.paymentDaysShare, 1);

	const previousNet = sub(
		dec(input.previousTaxableEarnings),
		allowExemption ? dec(input.previousExemptedEarnings) : R(0)
	);
	const openingTaxable = dec(input.openingTaxableEarnings);
	const currentNet = sub(
		dec(input.currentTaxableEarnings),
		allowExemption ? dec(input.currentExemptedEarnings) : R(0)
	);
	const fullMonthNet = sub(
		dec(input.currentFullMonthTaxableEarnings ?? input.currentTaxableEarnings),
		allowExemption
			? dec(
					input.currentFullMonthExemptedEarnings ??
						input.currentExemptedEarnings
				)
			: R(0)
	);

	let futureTaxable: Decimal;
	if (
		input.futureTaxableEarnings !== undefined &&
		input.futureTaxableEarnings !== null
	) {
		futureTaxable = dec(input.futureTaxableEarnings);
	} else {
		const futurePeriods = R(remainingSubPeriods)
			.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
			.minus(1);
		futureTaxable = futurePeriods.lte(0)
			? R(0)
			: mul(fullMonthNet, futurePeriods);
	}

	const declarationApplied = !allowExemption
		? R(0)
		: dec(
				input.deductTaxForUnsubmittedProof
					? input.proofExemptionAmount
					: input.declarationExemptionAmount
			);
	const totalExemption = add(declarationApplied, standardExemption);

	const additional = dec(input.additionalTaxableEarnings);
	const fullTaxAdditional = dec(input.additionalEarningsWithFullTax);
	const otherIncomes = dec(input.otherIncomes);
	const unclaimed = dec(input.unclaimedTaxableBenefits);

	const structuredTaxable = sub(
		add(
			previousNet,
			openingTaxable,
			currentNet,
			futureTaxable,
			additional,
			otherIncomes,
			unclaimed
		),
		totalExemption
	);
	const totalTaxable = add(structuredTaxable, fullTaxAdditional);

	const structured = taxBySlab(structuredTaxable, prepared);
	const fullTaxOnAdditional = fullTaxAdditional.isZero()
		? R(0)
		: sub(taxBySlab(totalTaxable, prepared).annualTax, structured.annualTax);
	const annualTax = add(structured.annualTax, fullTaxOnAdditional);

	const previousPaidSlips = dec(input.previousTaxPaid);
	const openingDeducted = dec(input.openingTaxDeducted);
	const previousTotalPaid = add(previousPaidSlips, openingDeducted);

	const spreadPeriods = add(R(remainingSubPeriods).minus(1), paymentDaysShare);
	const currentStructuredTax = spreadPeriods.gt(0)
		? div(sub(structured.annualTax, previousTotalPaid), spreadPeriods)
		: R(0);
	const currentSum = add(currentStructuredTax, fullTaxOnAdditional);
	const currentTax = currentSum.isNegative() ? R(0) : currentSum;
	const deduction = roundR(mul(currentTax, paymentDaysShare));

	return {
		deduction: deduction.toNumber(),
		taxableEarnings: round2(totalTaxable),
		annualTax: round2(annualTax),
		structuredTaxableEarnings: round2(structuredTaxable),
		structuredAnnualTax: round2(structured.annualTax),
		previousTaxableEarnings: round2(previousNet),
		openingTaxableEarnings: round2(openingTaxable),
		currentTaxableEarnings: round2(currentNet),
		currentFullMonthTaxableEarnings: round2(fullMonthNet),
		futureTaxableEarnings: round2(futureTaxable),
		additionalTaxableEarnings: round2(additional),
		additionalEarningsWithFullTax: round2(fullTaxAdditional),
		otherIncomes: round2(otherIncomes),
		unclaimedTaxableBenefits: round2(unclaimed),
		standardTaxExemptionAmount: round2(standardExemption),
		exemptionDeclarationAmount: round2(declarationApplied),
		totalExemptionAmount: round2(totalExemption),
		baseTax: round2(structured.baseTax),
		surcharge: round2(structured.surcharge),
		otherCharges: round2(structured.otherCharges),
		fullTaxOnAdditionalEarnings: round2(fullTaxOnAdditional),
		previousTaxPaid: round2(previousPaidSlips),
		openingTaxDeducted: round2(openingDeducted),
		previousTotalPaidTaxes: round2(previousTotalPaid),
		remainingSubPeriods,
		paymentDaysShare,
		remainingPeriodsForDeduction: spreadPeriods.toNumber(),
		currentStructuredTax: round2(currentStructuredTax),
		currentTax: round2(currentTax),
	};
};
