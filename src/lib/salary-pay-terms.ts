import { moneyOrNull } from '@/lib/money';

/**
 * Explicit Pay Basis terms on a dated Salary Profile (#504).
 *
 * A Pay Basis selects how base pay is earned: agreed Monthly earnings for a
 * payable month, or an agreed Hourly wage per payable hour. The choice is
 * independent of Salary Type, and neither amount is ever worked out from
 * monthly CTC (`employer_cost`), a legacy gross, or a legacy hourly rate.
 *
 * The overtime rate is separate: the full agreed rate for one overtime hour,
 * stored directly rather than derived from the wage or an OT multiplier.
 *
 * An agreement with no Pay Basis is legacy. It keeps its recorded terms, the
 * missing terms stay missing, and no amount is invented for it. These helpers
 * are pure: no database, routes or component state.
 */

export type SalaryPayBasis = 'monthly' | 'hourly';

export type SalaryPayTermField =
	| 'pay_basis'
	| 'monthly_earnings'
	| 'hourly_wage'
	| 'overtime_rate';

export interface SalaryPayTerms {
	pay_basis: SalaryPayBasis | null;
	monthly_earnings: number | null;
	hourly_wage: number | null;
	overtime_rate: number | null;
	/** True when no Pay Basis is recorded and no basis amount is present. */
	legacy: boolean;
	/** True only when the chosen basis, its amount and the overtime rate are recorded without conflict. */
	complete: boolean;
	missing_fields: SalaryPayTermField[];
	/** Amounts recorded for the basis the agreement does not use. */
	conflicting_fields: SalaryPayTermField[];
}

export type SalaryPayTermsProblem =
	| { field: 'pay_basis'; code: 'invalid_basis' | 'amount_without_basis' }
	| {
			field: 'monthly_earnings' | 'hourly_wage';
			code: 'amount_required' | 'amount_not_applicable';
	  };

/** Absent means the field was never supplied; zero is present. */
export function isSalaryPayTermPresent(value: unknown): boolean {
	return value !== undefined && value !== null && String(value).trim() !== '';
}

export function isSalaryPayBasis(value: unknown): value is SalaryPayBasis {
	return value === 'monthly' || value === 'hourly';
}

/**
 * The one readiness issue switch for explicit Pay Basis terms. Roster
 * readiness, finalize gating and generation refusal all derive their
 * code here so the three surfaces can never disagree on a gap; each
 * caller maps the code to its own error shape.
 */
export const PAY_TERMS_ISSUES = {
	PAY_BASIS_MISSING: 'pay_basis_missing',
	MONTHLY_EARNINGS_MISSING: 'monthly_earnings_missing',
	HOURLY_WAGE_MISSING: 'hourly_wage_missing',
	PAY_BASIS_CONFLICTING: 'pay_basis_conflicting',
} as const;

export type PayTermsIssue =
	(typeof PAY_TERMS_ISSUES)[keyof typeof PAY_TERMS_ISSUES];

/** The explicit-terms gap of one projected agreement, or null when it can price. */
export function payTermsIssueOfTerms(
	terms: Pick<
		SalaryPayTerms,
		'pay_basis' | 'monthly_earnings' | 'hourly_wage' | 'conflicting_fields'
	>
): PayTermsIssue | null {
	if (terms.conflicting_fields.length > 0) {
		return PAY_TERMS_ISSUES.PAY_BASIS_CONFLICTING;
	}
	if (terms.pay_basis === null) return PAY_TERMS_ISSUES.PAY_BASIS_MISSING;
	if (terms.pay_basis === 'monthly' && terms.monthly_earnings === null) {
		return PAY_TERMS_ISSUES.MONTHLY_EARNINGS_MISSING;
	}
	if (terms.pay_basis === 'hourly' && terms.hourly_wage === null) {
		return PAY_TERMS_ISSUES.HOURLY_WAGE_MISSING;
	}
	return null;
}

/** The explicit-terms gap of one stored profile, or null when it can price. */
export function payTermsIssueOfProfile(
	profile: Record<string, unknown> | null | undefined
): PayTermsIssue | null {
	if (!profile) return null;
	return payTermsIssueOfTerms(payTermsOf(profile));
}

/**
 * Project the stored terms for a read DTO. A stored zero stays zero; a
 * missing or unusable amount stays null and is never invented from CTC.
 */
export function payTermsOf(
	profile: Record<string, unknown> | null | undefined
): SalaryPayTerms {
	const storedBasis = profile?.pay_basis;
	const payBasis = isSalaryPayBasis(storedBasis) ? storedBasis : null;
	const monthlyEarnings = moneyOrNull(profile?.monthly_earnings);
	const hourlyWage = moneyOrNull(profile?.hourly_wage);
	const overtimeRate = moneyOrNull(profile?.overtime_rate);

	const missingFields: SalaryPayTermField[] = [];
	const conflictingFields: SalaryPayTermField[] = [];
	if (payBasis === null) {
		missingFields.push('pay_basis');
		if (monthlyEarnings !== null) conflictingFields.push('monthly_earnings');
		if (hourlyWage !== null) conflictingFields.push('hourly_wage');
	} else if (payBasis === 'monthly') {
		if (monthlyEarnings === null) missingFields.push('monthly_earnings');
		if (hourlyWage !== null) conflictingFields.push('hourly_wage');
	} else {
		if (hourlyWage === null) missingFields.push('hourly_wage');
		if (monthlyEarnings !== null) conflictingFields.push('monthly_earnings');
	}
	if (overtimeRate === null) missingFields.push('overtime_rate');

	return {
		pay_basis: payBasis,
		monthly_earnings: monthlyEarnings,
		hourly_wage: hourlyWage,
		overtime_rate: overtimeRate,
		legacy:
			!isSalaryPayTermPresent(storedBasis) &&
			monthlyEarnings === null &&
			hourlyWage === null,
		complete: missingFields.length === 0 && conflictingFields.length === 0,
		missing_fields: missingFields,
		conflicting_fields: conflictingFields,
	};
}

/**
 * Cross-field rule for one agreement's terms.
 *
 * - no Pay Basis and no basis amounts is the legacy agreement;
 * - a basis amount without a Pay Basis is ambiguous and refused;
 * - the selected basis requires its amount, and only its amount;
 * - the overtime rate is independent and carries no cross-field rule here.
 *
 * Value-shape checks (negative, non-finite, more than 2 decimals) belong to
 * the caller's money validator.
 */
export function salaryPayTermsProblem(input: {
	pay_basis?: unknown;
	monthly_earnings?: unknown;
	hourly_wage?: unknown;
}): SalaryPayTermsProblem | null {
	const rawBasis = input.pay_basis;
	const basis = isSalaryPayTermPresent(rawBasis)
		? String(rawBasis).trim()
		: null;
	const monthly = isSalaryPayTermPresent(input.monthly_earnings);
	const hourly = isSalaryPayTermPresent(input.hourly_wage);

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
			return { field: 'hourly_wage', code: 'amount_not_applicable' };
		}
		if (!monthly) {
			return { field: 'monthly_earnings', code: 'amount_required' };
		}
		return null;
	}
	if (monthly) {
		return { field: 'monthly_earnings', code: 'amount_not_applicable' };
	}
	if (!hourly) {
		return { field: 'hourly_wage', code: 'amount_required' };
	}
	return null;
}

export function salaryPayTermsMessage(problem: SalaryPayTermsProblem): string {
	switch (problem.code) {
		case 'invalid_basis':
			return 'Pay Basis must be Monthly earnings or Hourly wage';
		case 'amount_without_basis':
			return 'Choose a Pay Basis before recording an agreed amount';
		case 'amount_required':
			return problem.field === 'monthly_earnings'
				? 'Enter the monthly earnings'
				: 'Enter the hourly wage';
		case 'amount_not_applicable':
			return problem.field === 'monthly_earnings'
				? 'Monthly earnings do not apply to an hourly agreement'
				: 'Hourly wage does not apply to a monthly agreement';
	}
}
