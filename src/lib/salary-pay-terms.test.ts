import { describe, expect, it } from 'vitest';
import {
	payTermsIssueOfProfile,
	payTermsIssueOfTerms,
	payTermsOf,
} from '@/lib/salary-pay-terms';

describe('payTermsOf — shared Decimal amount reader', () => {
	it('rounds stored amounts half-up through the money reader', () => {
		const terms = payTermsOf({
			pay_basis: 'monthly',
			monthly_earnings: '2.675',
			overtime_rate: '300.00',
		});
		expect(terms.monthly_earnings).toBe(2.68);
		expect(terms.overtime_rate).toBe(300);
	});

	it('keeps a stored zero present and a missing amount null', () => {
		const terms = payTermsOf({
			pay_basis: 'hourly',
			hourly_wage: '0.00',
		});
		expect(terms.hourly_wage).toBe(0);
		expect(terms.monthly_earnings).toBeNull();
	});
});

describe('payTermsIssueOfTerms — the single pay-terms issue switch', () => {
	it('returns the shared readiness code for every gap', () => {
		expect(payTermsIssueOfProfile(null)).toBeNull();
		expect(payTermsIssueOfProfile({})).toBe('pay_basis_missing');
		expect(
			payTermsIssueOfProfile({ pay_basis: 'monthly', overtime_rate: 300 })
		).toBe('monthly_earnings_missing');
		expect(
			payTermsIssueOfProfile({ pay_basis: 'hourly', overtime_rate: 300 })
		).toBe('hourly_wage_missing');
		expect(
			payTermsIssueOfProfile({
				pay_basis: 'monthly',
				monthly_earnings: 100,
				hourly_wage: 50,
				overtime_rate: 300,
			})
		).toBe('pay_basis_conflicting');
		expect(
			payTermsIssueOfProfile({
				pay_basis: 'hourly',
				hourly_wage: 200,
				overtime_rate: 300,
			})
		).toBeNull();
	});

	it('agrees between the terms projection and a profile projection', () => {
		const profile = { pay_basis: 'monthly', overtime_rate: 300 };
		expect(payTermsIssueOfTerms(payTermsOf(profile))).toBe(
			payTermsIssueOfProfile(profile)
		);
	});
});
