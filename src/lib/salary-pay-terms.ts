import { R, toNumber } from '@/lib/money';

/**
 * Agreed pay terms on a dated Salary Profile (#489).
 *
 * A Pay Basis selects how base pay is earned: a monthly salary or a wage per
 * Payable Hour. The agreed amount belongs to the selected basis only; the
 * other amount is not applicable. An agreement with no Pay Basis is legacy:
 * it keeps the pre-cutover formula and is never silently converted.
 *
 * These helpers are pure: no database, routes or component state.
 */

export type SalaryPayBasis = 'monthly' | 'hourly';

export interface SalaryPayTerms {
	pay_basis: SalaryPayBasis | null;
	agreed_monthly_gross: number | null;
	agreed_hourly_wage: number | null;
	/** True when no Pay Basis is recorded; the legacy formula still applies. */
	legacy: boolean;
}

export type SalaryPayTermsProblem =
	| { field: 'pay_basis'; code: 'invalid_basis' | 'amount_without_basis' }
	| {
			field: 'agreed_monthly_gross' | 'agreed_hourly_wage';
			code: 'amount_required' | 'amount_not_applicable';
	  };

/** Absent means the field was never supplied; zero is present. */
export function isSalaryPayTermPresent(value: unknown): boolean {
	return value !== undefined && value !== null && String(value).trim() !== '';
}

export function isSalaryPayBasis(value: unknown): value is SalaryPayBasis {
	return value === 'monthly' || value === 'hourly';
}

function amountOf(value: unknown): number | null {
	if (!isSalaryPayTermPresent(value)) return null;
	try {
		const amount = R(value as string | number);
		return amount.isFinite() ? toNumber(amount) : null;
	} catch {
		return null;
	}
}

/**
 * Project the stored terms for a read DTO. A stored zero stays zero; a missing
 * amount stays null and is never invented from CTC or a legacy gross.
 */
export function payTermsOf(
	profile: Record<string, unknown> | null | undefined
): SalaryPayTerms {
	const storedBasis = profile?.pay_basis;
	const payBasis = isSalaryPayBasis(storedBasis) ? storedBasis : null;
	return {
		pay_basis: payBasis,
		agreed_monthly_gross: amountOf(profile?.agreed_monthly_gross),
		agreed_hourly_wage: amountOf(profile?.agreed_hourly_wage),
		legacy: !isSalaryPayTermPresent(storedBasis),
	};
}

/**
 * Project an agreement as the historical pricing rule sees it (#486).
 *
 * A month before the agreed-pay cutover keeps its existing rules even when a
 * later-dated edit added explicit terms to the covering agreement. Pricing such
 * a month from those terms would reprice history, so the three agreed fields are
 * cleared to NULL — the exact shape of a legacy agreement. The stored profile is
 * never mutated; this is a read projection for one month's roster.
 */
export function withoutAgreedPayTerms(
	profile: Record<string, unknown>
): Record<string, unknown> {
	return {
		...profile,
		pay_basis: null,
		agreed_monthly_gross: null,
		agreed_hourly_wage: null,
	};
}

/**
 * Cross-field rule for one agreement's terms.
 *
 * - no Pay Basis and no amounts is the legacy agreement;
 * - an amount without a Pay Basis is ambiguous and refused;
 * - the selected basis requires its amount, and only its amount;
 * - an amount for the inactive basis is not applicable and refused.
 *
 * Value-shape checks (negative, non-finite, more than 2 decimals) belong to the
 * caller's money validator.
 */
export function salaryPayTermsProblem(input: {
	pay_basis?: unknown;
	agreed_monthly_gross?: unknown;
	agreed_hourly_wage?: unknown;
}): SalaryPayTermsProblem | null {
	const rawBasis = input.pay_basis;
	const basis = isSalaryPayTermPresent(rawBasis)
		? String(rawBasis).trim()
		: null;
	const monthly = isSalaryPayTermPresent(input.agreed_monthly_gross);
	const hourly = isSalaryPayTermPresent(input.agreed_hourly_wage);

	if (basis !== null && !isSalaryPayBasis(basis)) {
		return { field: 'pay_basis', code: 'invalid_basis' };
	}
	if (basis === null) {
		if (monthly || hourly) {
			return { field: 'pay_basis', code: 'amount_without_basis' };
		}
		return null;
	}
	if (basis === 'monthly') {
		if (hourly) {
			return {
				field: 'agreed_hourly_wage',
				code: 'amount_not_applicable',
			};
		}
		if (!monthly) {
			return { field: 'agreed_monthly_gross', code: 'amount_required' };
		}
		return null;
	}
	if (monthly) {
		return { field: 'agreed_monthly_gross', code: 'amount_not_applicable' };
	}
	if (!hourly) {
		return { field: 'agreed_hourly_wage', code: 'amount_required' };
	}
	return null;
}

export function salaryPayTermsMessage(problem: SalaryPayTermsProblem): string {
	switch (problem.code) {
		case 'invalid_basis':
			return 'Pay Basis must be Monthly salary or Hourly wage';
		case 'amount_without_basis':
			return 'Choose a Pay Basis before recording an agreed amount';
		case 'amount_required':
			return problem.field === 'agreed_monthly_gross'
				? 'Enter the Agreed Monthly Gross'
				: 'Enter the Agreed Hourly Wage';
		case 'amount_not_applicable':
			return problem.field === 'agreed_monthly_gross'
				? 'Agreed Monthly Gross is not applicable to an hourly agreement'
				: 'Agreed Hourly Wage is not applicable to a monthly agreement';
	}
}
