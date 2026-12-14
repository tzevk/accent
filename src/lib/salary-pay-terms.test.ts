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
		});
		expect(terms.monthly_earnings).toBe(2.68);
	});

	it('ignores a stored overtime rate and projects the retired term as null', () => {
		const terms = payTermsOf({
			pay_basis: 'monthly',
			monthly_earnings: '40000.00',
			overtime_rate: '300.00',
		});
		expect(terms.overtime_rate).toBeNull();
		expect(terms.complete).toBe(true);
		expect(terms.missing_fields).toEqual([]);

		const legacy = payTermsOf({ overtime_rate: '300.00' });
		expect(legacy.legacy).toBe(true);
		expect(legacy.missing_fields).toEqual(['pay_basis']);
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
		expect(payTermsIssueOfProfile({ pay_basis: 'monthly' })).toBe(
			'monthly_earnings_missing'
		);
		expect(payTermsIssueOfProfile({ pay_basis: 'hourly' })).toBe(
			'hourly_wage_missing'
		);
		expect(
			payTermsIssueOfProfile({
				pay_basis: 'monthly',
				monthly_earnings: 100,
				hourly_wage: 50,
			})
		).toBe('pay_basis_conflicting');
		expect(
			payTermsIssueOfProfile({ pay_basis: 'hourly', hourly_wage: 200 })
		).toBeNull();
	});

	it('agrees between the terms projection and a profile projection', () => {
		const profile = { pay_basis: 'monthly' };
		expect(payTermsIssueOfTerms(payTermsOf(profile))).toBe(
			payTermsIssueOfProfile(profile)
		);
	});
});
