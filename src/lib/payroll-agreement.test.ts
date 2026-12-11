import { describe, expect, it } from 'vitest';
import {
	parseStoredPayrollAgreementTerms,
	payrollAgreementTermsSchema,
	selectPayrollAgreement,
	type PayrollAgreement,
} from './payroll-agreement';

const reviewedTerms = {
	payBasis: 'hourly',
	payStream: 'contract',
	hourlyWage: '0.00',
	hourlyWageComponentCode: 'basic_wage',
	components: [],
} as const;

function agreement(fields: Partial<PayrollAgreement> = {}): PayrollAgreement {
	return {
		id: 1,
		employeeId: 42,
		legacyProfileId: 13,
		legacySnapshot: { employer_cost: '85000.00' },
		effectiveFrom: '2026-11-01',
		effectiveTo: '2026-11-30',
		isEligible: true,
		terms: null,
		reviewedBy: null,
		reviewedAt: null,
		version: 1,
		...fields,
	};
}

describe('effective payroll agreements', () => {
	it('never treats copied CTC as reviewed terms', () => {
		expect(selectPayrollAgreement([agreement()], '2026-11-30')).toMatchObject({
			kind: 'unreviewed',
			agreementId: 1,
		});
	});

	it('keeps a reviewed zero and never uses a future or cancelled agreement', () => {
		const terms = payrollAgreementTermsSchema.parse(reviewedTerms);
		const rows = [
			agreement({ terms, reviewedBy: 7, reviewedAt: '2026-11-23 12:00:00' }),
			agreement({ id: 2, effectiveFrom: '2026-12-01', effectiveTo: null }),
			agreement({ id: 3, isEligible: false }),
		];
		expect(selectPayrollAgreement(rows, '2026-11-30')).toMatchObject({
			kind: 'reviewed',
			agreement: { id: 1, terms: { hourlyWage: '0.00' } },
		});
		expect(selectPayrollAgreement(rows, '2026-12-01')).toMatchObject({
			kind: 'unreviewed',
			agreementId: 2,
		});
		expect(selectPayrollAgreement(rows, '2026-10-31')).toMatchObject({
			kind: 'missing',
		});
	});

	it('blocks competing terms before checking approval', () => {
		expect(
			selectPayrollAgreement(
				[agreement(), agreement({ id: 2, effectiveTo: null })],
				'2026-11-30'
			)
		).toMatchObject({ kind: 'ambiguous', agreementIds: [1, 2] });
	});

	it('requires an hourly wage component that new reviews cannot omit, reserve, or reuse', () => {
		const { hourlyWageComponentCode: _omitted, ...withoutCode } = reviewedTerms;
		expect(payrollAgreementTermsSchema.safeParse(withoutCode).success).toBe(
			false
		);
		expect(
			payrollAgreementTermsSchema.safeParse({
				...reviewedTerms,
				hourlyWageComponentCode: 'gross_pay',
			}).success
		).toBe(false);
		expect(
			payrollAgreementTermsSchema.safeParse({
				...reviewedTerms,
				components: [
					{
						code: 'basic_wage',
						kind: 'earning',
						amount: '10',
						proration: 'fixed',
					},
				],
			}).success
		).toBe(false);
		expect(
			payrollAgreementTermsSchema.safeParse({
				payBasis: 'monthly',
				payStream: 'payroll',
				hourlyWageComponentCode: 'basic_wage',
				components: [
					{
						code: 'basic',
						kind: 'earning',
						amount: '0',
						proration: 'payment_days',
					},
				],
			}).success
		).toBe(false);
	});

	it('reads pre-feature hourly terms as unresolved stored terms, never as complete', () => {
		const stored = parseStoredPayrollAgreementTerms({
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
			components: [],
		});
		expect(stored).toEqual({
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
			hourlyWageComponentCode: null,
			components: [],
		});
		expect(
			selectPayrollAgreement(
				[
					agreement({
						terms: stored,
						reviewedBy: 7,
						reviewedAt: '2026-11-23 12:00:00',
					}),
				],
				'2026-11-30'
			)
		).toMatchObject({
			kind: 'unreviewed',
			agreementId: 1,
			message: expect.stringMatching(/hourly wage component/),
		});
		expect(() =>
			parseStoredPayrollAgreementTerms({ payBasis: 'hourly' })
		).toThrow();
	});

	it('requires explicit monthly earnings or an hourly wage', () => {
		expect(
			payrollAgreementTermsSchema.safeParse({
				payBasis: 'monthly',
				payStream: 'payroll',
				components: [],
			}).success
		).toBe(false);
		expect(
			payrollAgreementTermsSchema.safeParse({
				...reviewedTerms,
				hourlyWage: '',
			}).success
		).toBe(false);
		expect(
			payrollAgreementTermsSchema.safeParse({
				payBasis: 'monthly',
				payStream: 'payroll',
				components: [
					{
						code: 'basic',
						kind: 'earning',
						amount: '0',
						proration: 'payment_days',
					},
				],
			}).success
		).toBe(true);
	});
});
