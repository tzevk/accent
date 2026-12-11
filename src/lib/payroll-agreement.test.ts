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

const explicitFlags = {
	statistical: false,
	excludeFromTotal: false,
	variableBasedOnTaxableSalary: false,
	removeIfZero: false,
	roundToInteger: false,
} as const;

function monthlyWith(components: unknown[]) {
	return { payBasis: 'monthly', payStream: 'payroll', components };
}

const explicitBasic = {
	code: 'basic',
	kind: 'earning',
	amountKind: 'fixed',
	amount: '1000.00',
	proration: 'payment_days',
	...explicitFlags,
	precision: 2,
} as const;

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

	it('decodes legacy stored components unchanged, without inventing rules', () => {
		const stored = parseStoredPayrollAgreementTerms(
			monthlyWith([
				{
					code: 'basic',
					kind: 'earning',
					amount: '1000.00',
					proration: 'payment_days',
				},
			])
		);
		expect(stored).toEqual(
			monthlyWith([
				{
					code: 'basic',
					kind: 'earning',
					amount: '1000.00',
					proration: 'payment_days',
				},
			])
		);
		expect(stored.components[0]).not.toHaveProperty('precision');
		expect(stored.components[0]).not.toHaveProperty('statistical');
		expect(stored.components[0]).not.toHaveProperty('amountKind');
	});

	it('round-trips explicit formula, condition, flag, and precision terms', () => {
		const terms = monthlyWith([
			explicitBasic,
			{
				code: 'hra',
				kind: 'earning',
				amountKind: 'formula',
				formula: 'basic * 0.5',
				condition: 'basic > 0',
				proration: 'fixed',
				statistical: false,
				excludeFromTotal: false,
				variableBasedOnTaxableSalary: false,
				removeIfZero: true,
				roundToInteger: true,
				precision: 0,
			},
			{
				code: 'stat_ref',
				kind: 'earning',
				amountKind: 'fixed',
				amount: '500.00',
				proration: 'fixed',
				statistical: true,
				excludeFromTotal: false,
				variableBasedOnTaxableSalary: false,
				removeIfZero: false,
				roundToInteger: false,
				precision: 2,
			},
		]);
		const parsed = payrollAgreementTermsSchema.parse(terms);
		expect(parsed).toEqual(terms);
		expect(parseStoredPayrollAgreementTerms(terms)).toEqual(terms);
		// Explicit false and zero stay present, unlike a legacy component.
		expect(parsed.components[1]).toHaveProperty('statistical', false);
		expect(parsed.components[1]).toHaveProperty('precision', 0);
	});

	it('rejects fixed and formula contradictions in either direction', () => {
		const cases = [
			[{ ...explicitBasic, formula: 'basic * 2' }, 'formula'],
			[
				{
					code: 'hra',
					kind: 'earning',
					amountKind: 'formula',
					amount: '10',
					formula: 'basic * 2',
					proration: 'fixed',
					...explicitFlags,
					precision: 2,
				},
				'amount',
			],
			[
				{
					code: 'hra',
					kind: 'earning',
					amountKind: 'formula',
					proration: 'fixed',
					...explicitFlags,
					precision: 2,
				},
				'formula',
			],
			[
				{
					code: 'hra',
					kind: 'earning',
					amountKind: 'fixed',
					proration: 'fixed',
					...explicitFlags,
					precision: 2,
				},
				'amount',
			],
		] as const;
		for (const [component, field] of cases) {
			const result = payrollAgreementTermsSchema.safeParse(
				monthlyWith([explicitBasic, component])
			);
			expect(result.success).toBe(false);
			if (result.success) continue;
			expect(
				result.error.issues.some(
					(issue) =>
						issue.path[0] === 'components' &&
						issue.path[1] === 1 &&
						issue.path[2] === field
				)
			).toBe(true);
		}
	});

	it('rejects invalid formulas and conditions at review time', () => {
		const formulaCases = [
			'abs(basic)',
			'basic % 2',
			'nope * 2',
			'basic *',
			'basic / 0',
			'hra + 1',
			'pf * 0.1',
		];
		for (const formula of formulaCases) {
			const result = payrollAgreementTermsSchema.safeParse(
				monthlyWith([
					explicitBasic,
					{
						code: 'hra',
						kind: 'earning',
						amountKind: 'formula',
						formula,
						proration: 'fixed',
						...explicitFlags,
						precision: 2,
					},
					{
						code: 'pf',
						kind: 'deduction',
						amount: '10',
						proration: 'fixed',
					},
				])
			);
			expect(result.success, formula).toBe(false);
			if (result.success) continue;
			expect(
				result.error.issues.some(
					(issue) =>
						issue.path[0] === 'components' &&
						issue.path[1] === 1 &&
						issue.path[2] === 'formula'
				),
				formula
			).toBe(true);
		}

		for (const condition of ['nope > 0', 'basic >', 'basic === 1']) {
			const result = payrollAgreementTermsSchema.safeParse(
				monthlyWith([
					explicitBasic,
					{
						code: 'hra',
						kind: 'earning',
						amountKind: 'fixed',
						amount: '10',
						condition,
						proration: 'fixed',
						...explicitFlags,
						precision: 2,
					},
				])
			);
			expect(result.success, condition).toBe(false);
			if (result.success) continue;
			expect(
				result.error.issues.some(
					(issue) =>
						issue.path[0] === 'components' &&
						issue.path[1] === 1 &&
						issue.path[2] === 'condition'
				),
				condition
			).toBe(true);
		}
	});

	it('requires explicit precision and flags on explicit-rules components', () => {
		const withoutPrecision = payrollAgreementTermsSchema.safeParse(
			monthlyWith([
				explicitBasic,
				{
					code: 'hra',
					kind: 'earning',
					amountKind: 'formula',
					formula: 'basic * 0.5',
					proration: 'fixed',
					...explicitFlags,
				},
			])
		);
		expect(withoutPrecision.success).toBe(false);
		if (!withoutPrecision.success) {
			expect(
				withoutPrecision.error.issues.some(
					(issue) => issue.path[2] === 'precision'
				)
			).toBe(true);
		}

		const { statistical: _statistical, ...withoutStatistical } = explicitBasic;
		const withoutFlag = payrollAgreementTermsSchema.safeParse(
			monthlyWith([withoutStatistical])
		);
		expect(withoutFlag.success).toBe(false);
		if (!withoutFlag.success) {
			expect(
				withoutFlag.error.issues.some(
					(issue) => issue.path[2] === 'statistical'
				)
			).toBe(true);
		}

		const badPrecision = payrollAgreementTermsSchema.safeParse(
			monthlyWith([{ ...explicitBasic, precision: 7 }])
		);
		expect(badPrecision.success).toBe(false);
	});

	it('rejects reserved component codes at review time', () => {
		for (const code of ['gross_pay', 'leave_without_pay', 'payment_days']) {
			const result = payrollAgreementTermsSchema.safeParse(
				monthlyWith([
					{ ...explicitBasic, code },
					{ ...explicitBasic, code: 'hra' },
				])
			);
			expect(result.success, code).toBe(false);
			if (result.success) continue;
			expect(
				result.error.issues.some(
					(issue) =>
						issue.path[0] === 'components' &&
						issue.path[1] === 0 &&
						issue.path[2] === 'code'
				),
				code
			).toBe(true);
		}
	});
});
