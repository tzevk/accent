import { describe, expect, it } from 'vitest';
import { R } from '@/lib/money';
import expectedFixture from '../../../scripts/payroll/reference/expected.json';
import {
	INDIA_NEW_TAX_REGIME_2025_2026,
	type ExplicitTaxAmount,
} from './india-income-tax';
import type {
	PayrollComponent,
	PayrollCalculationInput,
} from './component-calculation';
import { EPF_COMPONENTS_LEFT_OUT_OF_OFFER } from './india-statutory-contributions';
import {
	calculatePayrollWithIndiaStatutory,
	type StatutoryPayrollInput,
} from './statutory-pipeline';

// Amounts below are the captured pinned-bench outcomes in
// scripts/payroll/reference/expected.json at HEAD, not recomputed here.

type ExpectedSlip = Readonly<{
	earnings: readonly Readonly<{ component: string; amount: string }>[];
	deductions: readonly Readonly<{ component: string; amount: string }>[];
	employerContributions: readonly Readonly<{
		component: string;
		amount: string;
	}>[];
	workingDays: string;
	paymentDays: string;
	gross: string;
	totalDeductions: string;
	net: string;
	roundedNet: string;
}>;

const outcomes = expectedFixture.outcomes as Record<
	string,
	{ slip: ExpectedSlip }
>;

function expectedSlip(caseId: string): ExpectedSlip {
	const entry = outcomes[caseId];
	if (!entry) throw new Error(`Missing captured outcome ${caseId}`);
	return entry.slip;
}

function explicit(amount: string): ExplicitTaxAmount {
	return { state: 'explicit', amount };
}

function fixed(
	code: string,
	amount: string,
	flags: Partial<PayrollComponent> = {}
): PayrollComponent {
	return {
		code,
		amount: { kind: 'fixed', value: amount },
		dependsOnPaymentDays: false,
		excludeFromTotal: false,
		statistical: false,
		removeIfZero: false,
		roundToInteger: false,
		precision: 2,
		...flags,
	};
}

const STATUTORY_COMPANY = {
	epfEnabled: true,
	esicEnabled: true,
	professionalTaxEnabled: true,
	lwfEnabled: false,
	multiCompanyEnabled: false,
} as const;

const NO_STATUTE_COMPANY = {
	epfEnabled: false,
	esicEnabled: false,
	professionalTaxEnabled: false,
	lwfEnabled: false,
	multiCompanyEnabled: false,
} as const;

function monthlyStructure(
	overrides: Partial<PayrollCalculationInput> = {}
): PayrollCalculationInput {
	return {
		pay: { kind: 'monthly' },
		paymentDays: '26',
		totalWorkingDays: '26',
		rounding: 'commercial',
		components: {
			earnings: [fixed('BASIC', '21001', { dependsOnPaymentDays: true })],
		},
		...overrides,
	};
}

function statutoryInput(
	overrides: Partial<StatutoryPayrollInput> = {}
): StatutoryPayrollInput {
	return {
		structure: monthlyStructure(),
		period: { startDate: '2026-09-01', endDate: '2026-09-30' },
		company: { ...STATUTORY_COMPANY },
		employee: {
			epfApplicable: true,
			contributeOnActualPfWage: false,
			isPersonWithDisability: false,
			lwfExempted: false,
			employmentState: 'Karnataka',
		},
		componentNames: { BASIC: 'Reference Basic Pay' },
		incomeTax: { kind: 'none' },
		...overrides,
	};
}

function rowsByComponent(
	rows: readonly { component: string; amount: { toString(): string } }[]
): Array<[string, string]> {
	return rows
		.map(
			({ component, amount }) =>
				[component, amount.toString()] as [string, string]
		)
		.sort(([a], [b]) => a.localeCompare(b));
}

function expectedRows(
	rows: readonly { component: string; amount: string }[]
): Array<[string, string]> {
	return rows
		.map(
			({ component, amount }) =>
				[component, R(amount).toString()] as [string, string]
		)
		.sort(([a], [b]) => a.localeCompare(b));
}

describe('captured September/October/August statutory cases through the pipeline', () => {
	it('reproduces September 2026 PF transition and no ESI above ceiling', () => {
		const result = calculatePayrollWithIndiaStatutory(statutoryInput());
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		const expected = expectedSlip('statutory-esi-above-ceiling');
		expect(
			result.provenance.derivedEarnings.map(({ name, amount }) => [
				name,
				amount,
			])
		).toEqual(
			expected.earnings.map(({ component, amount }) => [
				component,
				R(amount).toString(),
			])
		);
		expect(rowsByComponent(result.statutory.deductions)).toEqual(
			expectedRows(expected.deductions)
		);
		expect(rowsByComponent(result.statutory.employerContributions)).toEqual(
			expectedRows(expected.employerContributions)
		);
		expect(R(result.slip.grossPay).eq(expected.gross)).toBe(true);
		expect(R(result.slip.totalDeductions).eq(expected.totalDeductions)).toBe(
			true
		);
		expect(R(result.slip.netPay).eq(expected.net)).toBe(true);
		expect(R(result.slip.roundedNetPay).eq(expected.roundedNet)).toBe(true);
		expect(result.provenance.filingReadiness.ready).toBe(false);
	});

	it('reproduces August 2026 ESI at ceiling with old EPF ceiling', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					paymentDays: '31',
					totalWorkingDays: '31',
					components: {
						earnings: [fixed('BASIC', '21000', { dependsOnPaymentDays: true })],
					},
				}),
				period: { startDate: '2026-08-01', endDate: '2026-08-31' },
			})
		);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		const expected = expectedSlip('statutory-esi-at-ceiling');
		expect(rowsByComponent(result.statutory.deductions)).toEqual(
			expectedRows(expected.deductions)
		);
		expect(rowsByComponent(result.statutory.employerContributions)).toEqual(
			expectedRows(expected.employerContributions)
		);
		expect(R(result.slip.grossPay).eq(expected.gross)).toBe(true);
		expect(R(result.slip.netPay).eq(expected.net)).toBe(true);
		expect(R(result.slip.roundedNetPay).eq(expected.roundedNet)).toBe(true);
	});

	it('reproduces October 2026 revised EPF ceiling and Karnataka PT at threshold', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					paymentDays: '31',
					totalWorkingDays: '31',
					components: {
						earnings: [fixed('BASIC', '25000', { dependsOnPaymentDays: true })],
					},
				}),
				period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			})
		);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		const expected = expectedSlip('statutory-epf-revised-pt-at-threshold');
		expect(rowsByComponent(result.statutory.deductions)).toEqual(
			expectedRows(expected.deductions)
		);
		expect(rowsByComponent(result.statutory.employerContributions)).toEqual(
			expectedRows(expected.employerContributions)
		);
		expect(R(result.slip.grossPay).eq(expected.gross)).toBe(true);
		expect(R(result.slip.totalDeductions).eq(expected.totalDeductions)).toBe(
			true
		);
		expect(R(result.slip.netPay).eq(expected.net)).toBe(true);
		expect(R(result.slip.roundedNetPay).eq(expected.roundedNet)).toBe(true);
	});
});

describe('midyear income tax through the pipeline', () => {
	function midyearInput(
		overrides: Partial<StatutoryPayrollInput> = {}
	): StatutoryPayrollInput {
		return statutoryInput({
			structure: monthlyStructure({
				paymentDays: '31',
				totalWorkingDays: '31',
				components: {
					earnings: [
						fixed('TAXABLE', '180000', { dependsOnPaymentDays: true }),
					],
				},
			}),
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: { ...NO_STATUTE_COMPANY },
			employee: {
				epfApplicable: false,
				contributeOnActualPfWage: false,
				isPersonWithDisability: false,
				lwfExempted: false,
			},
			componentNames: { TAXABLE: 'Reference Taxable Earnings' },
			incomeTax: {
				kind: 'configured',
				taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
				openingTaxableEarnings: explicit('960000'),
				openingTaxDeducted: explicit('62000'),
				remainingSubPeriods: explicit('6'),
				taxableEarningCodes: ['TAXABLE'],
				tdsComponentCode: 'INCOME_TAX',
				tdsPrecision: 2,
				dependsOnPaymentDays: false,
			},
			...overrides,
		});
	}

	it('derives taxable earnings from calculated lines and deducts TDS 23120', () => {
		const result = calculatePayrollWithIndiaStatutory(midyearInput());
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		const expected = expectedSlip('midyear-tax-reviewed-opening');
		const tdsLine = result.slip.deductions.find(
			({ code }) => code === 'INCOME_TAX'
		);
		expect(tdsLine?.amount.toString()).toBe(
			R(expected.deductions[0]?.amount ?? '0').toString()
		);
		expect(R(result.slip.grossPay).eq(expected.gross)).toBe(true);
		expect(R(result.slip.netPay).eq(expected.net)).toBe(true);
		expect(R(result.slip.roundedNetPay).eq(expected.roundedNet)).toBe(true);

		expect(result.provenance.incomeTax.status).toBe('calculated');
		if (result.provenance.incomeTax.status !== 'calculated') return;
		// Derived by the pipeline, never supplied by the caller.
		expect(result.provenance.incomeTax.currentTaxableEarnings).toBe('180000');
		expect(result.provenance.incomeTax.fullCycleTaxableEarnings).toBe('180000');
		expect(result.provenance.incomeTax.annualTaxTotal).toBe('200720');
		expect(result.provenance.incomeTax.payPeriodTds).toBe('23120');
		// Unported tax rules keep the result from ever reading filing-ready.
		expect(result.provenance.filingReadiness.ready).toBe(false);
		expect(
			result.provenance.filingReadiness.reasons.some((reason) =>
				reason.includes(
					'unported-income-tax-rule:tax-exemption-declarations-and-proofs'
				)
			)
		).toBe(true);
	});

	it('derives the payment-days share and prorated taxable earnings for a half month', () => {
		const result = calculatePayrollWithIndiaStatutory(
			midyearInput({
				structure: monthlyStructure({
					paymentDays: '15.5',
					totalWorkingDays: '31',
					components: {
						earnings: [
							fixed('TAXABLE', '180000', { dependsOnPaymentDays: true }),
						],
					},
				}),
				incomeTax: {
					kind: 'configured',
					taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
					openingTaxableEarnings: explicit('960000'),
					openingTaxDeducted: explicit('62000'),
					remainingSubPeriods: explicit('6'),
					taxableEarningCodes: ['TAXABLE'],
					tdsComponentCode: 'INCOME_TAX',
					tdsPrecision: 2,
					dependsOnPaymentDays: true,
				},
			})
		);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.provenance.incomeTax.status).toBe('calculated');
		if (result.provenance.incomeTax.status !== 'calculated') return;
		expect(result.provenance.incomeTax.currentTaxableEarnings).toBe('90000');
		expect(result.provenance.incomeTax.fullCycleTaxableEarnings).toBe('180000');
		expect(result.provenance.incomeTax.paymentDaysShare).toBe('0.5');
		expect(result.provenance.incomeTax.payPeriodTds).toBe('10909.09');
	});
});

describe('source-backed ordering through the seam', () => {
	it('keeps structure lines first, then regional deductions and employer lines', () => {
		const result = calculatePayrollWithIndiaStatutory({
			structure: monthlyStructure({
				paymentDays: '30',
				totalWorkingDays: '30',
				components: {
					earnings: [fixed('BASIC', '15000'), fixed('HRA', '10000')],
					deductions: [fixed('ADVANCE', '500')],
					employerContributions: [fixed('OTHER_EMP', '40')],
				},
			}),
			period: { startDate: '2026-04-01', endDate: '2026-04-30' },
			company: { ...STATUTORY_COMPANY },
			employee: {
				epfApplicable: true,
				contributeOnActualPfWage: false,
				isPersonWithDisability: false,
				lwfExempted: false,
				employmentState: 'Maharashtra',
				gender: 'Male',
			},
			incomeTax: { kind: 'none' },
		});
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		expect(result.slip.deductions.map(({ code }) => code)).toEqual([
			'ADVANCE',
			'Professional_Tax',
			'Employee_State_Insurance',
			'Provident_Fund',
		]);
		expect(result.slip.employerContributions.map(({ code }) => code)).toEqual([
			'OTHER_EMP',
			'Employer_State_Insurance',
			'Employer_Provident_Fund',
			'Employer_Pension_Scheme',
			'Employees_Deposit_Linked_Insurance',
			'EPF_Admin_Charges',
		]);
		expect(result.slip.totalDeductions.toString()).toBe('2612.5');
		expect(result.slip.grossPay.toString()).toBe('25000');
		expect(result.slip.netPay.toString()).toBe('22387.5');
	});

	it('derives Amount-mode VPF payment days from the structure instead of the caller', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					paymentDays: '31',
					totalWorkingDays: '31',
					components: {
						earnings: [fixed('BASIC', '25000', { dependsOnPaymentDays: true })],
					},
				}),
				period: { startDate: '2026-10-01', endDate: '2026-10-31' },
				employee: {
					epfApplicable: true,
					contributeOnActualPfWage: false,
					isPersonWithDisability: false,
					lwfExempted: false,
					employmentState: 'Karnataka',
					vpf: { kind: 'amount', amount: '1000' },
				},
			})
		);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(
			result.statutory.deductions
				.find(({ component }) => component === 'Voluntary Provident Fund')
				?.amount.toString()
		).toBe('1000');
	});
});

describe('duplicate regional and structure lines are blocked', () => {
	it('blocks a structure deduction that already names Provident Fund', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					components: {
						earnings: [fixed('BASIC', '21001', { dependsOnPaymentDays: true })],
						deductions: [fixed('PF_DED', '100')],
					},
				}),
				componentNames: {
					BASIC: 'Reference Basic Pay',
					PF_DED: 'Provident Fund',
				},
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'duplicate_statutory_line'
		);
		expect(
			result.blockers.some(({ message }) => message.includes('Provident Fund'))
		).toBe(true);
	});

	it('blocks an ESI-cleared structure employer row instead of keeping it payable', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					components: {
						earnings: [fixed('BASIC', '21001', { dependsOnPaymentDays: true })],
						employerContributions: [fixed('ESI_EMP', '682.5')],
					},
				}),
				componentNames: {
					BASIC: 'Reference Basic Pay',
					ESI_EMP: 'Employer State Insurance',
				},
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'statutory_employer_conflict'
		);
	});

	it('keeps structure employer rows when EPF does not apply', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					paymentDays: '31',
					totalWorkingDays: '31',
					components: {
						earnings: [fixed('BASIC', '25000', { dependsOnPaymentDays: true })],
						employerContributions: [fixed('EMP_PF', '900')],
					},
				}),
				period: { startDate: '2026-10-01', endDate: '2026-10-31' },
				employee: {
					epfApplicable: false,
					contributeOnActualPfWage: false,
					isPersonWithDisability: false,
					lwfExempted: false,
					employmentState: 'Karnataka',
				},
				componentNames: {
					BASIC: 'Reference Basic Pay',
					EMP_PF: 'Employer Provident Fund',
				},
			})
		);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.provenance.dispositions.epfEmployer).toBe(
			'structure-rows-kept'
		);
		expect(result.slip.employerContributionTotal.toString()).toBe('900');
	});
});

describe('missing evidence blocks with named codes', () => {
	it('blocks when company statutory settings are absent', () => {
		const input = statutoryInput();
		const result = calculatePayrollWithIndiaStatutory({
			...input,
			company: undefined as unknown as StatutoryPayrollInput['company'],
		});
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'statutory_input_missing'
		);
	});

	it('blocks when the caller already uses the component statutory seam', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					statutory: { deductions: [fixed('TAX', '1')] },
				}),
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'structure_statutory_seam_in_use'
		);
	});

	it('blocks a taxable-salary structure component at the structure phase', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					components: {
						earnings: [fixed('BASIC', '21001')],
						deductions: [
							fixed('TDS', '0', { variableBasedOnTaxableSalary: true }),
						],
					},
				}),
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'structure_calculation_failed'
		);
		expect(
			result.blockers.some(({ message }) =>
				message.includes('variableBasedOnTaxableSalary')
			)
		).toBe(true);
	});

	it('blocks when no Basic/DA/RA earning can fund PF and ESI wages', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				structure: monthlyStructure({
					components: { earnings: [fixed('HRA', '21001')] },
				}),
				componentNames: { HRA: 'House Rent Allowance' },
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'statutory_contributions_failed'
		);
		expect(
			result.blockers.some(({ message }) =>
				message.includes('Basic, Dearness Allowance or Retaining Allowance')
			)
		).toBe(true);
	});

	it('blocks periodic professional tax without prior-period figures', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				employee: {
					epfApplicable: true,
					contributeOnActualPfWage: false,
					isPersonWithDisability: false,
					lwfExempted: false,
					employmentState: 'Kerala',
				},
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(
			result.blockers.some(({ message }) => message.includes('prior-period'))
		).toBe(true);
	});

	it('blocks income tax on a missing reviewed opening without defaulting to zero', () => {
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				incomeTax: {
					kind: 'configured',
					taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
					openingTaxableEarnings: { state: 'missing' },
					openingTaxDeducted: explicit('0'),
					remainingSubPeriods: explicit('6'),
					taxableEarningCodes: ['BASIC'],
					tdsComponentCode: 'INCOME_TAX',
					tdsPrecision: 2,
				},
			})
		);
		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.blockers.map(({ code }) => code)).toContain(
			'income_tax_missing_opening_taxable_earnings'
		);
	});

	it('blocks income tax when taxable earning codes are empty or unknown', () => {
		const empty = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				incomeTax: {
					kind: 'configured',
					taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
					openingTaxableEarnings: explicit('0'),
					openingTaxDeducted: explicit('0'),
					remainingSubPeriods: explicit('6'),
					taxableEarningCodes: [],
					tdsComponentCode: 'INCOME_TAX',
					tdsPrecision: 2,
				},
			})
		);
		expect(empty.kind).toBe('blocked');
		if (empty.kind === 'blocked') {
			expect(empty.blockers.map(({ code }) => code)).toContain(
				'income_tax_taxable_components_missing'
			);
		}

		const unknown = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				incomeTax: {
					kind: 'configured',
					taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
					openingTaxableEarnings: explicit('0'),
					openingTaxDeducted: explicit('0'),
					remainingSubPeriods: explicit('6'),
					taxableEarningCodes: ['NOPE'],
					tdsComponentCode: 'INCOME_TAX',
					tdsPrecision: 2,
				},
			})
		);
		expect(unknown.kind).toBe('blocked');
		if (unknown.kind === 'blocked') {
			expect(unknown.blockers.map(({ code }) => code)).toContain(
				'income_tax_taxable_component_unknown'
			);
		}
	});
});

describe('provenance is immutable evidence', () => {
	it('freezes the result and provenance, detached from caller inputs', () => {
		const input = statutoryInput();
		const result = calculatePayrollWithIndiaStatutory(input);
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.provenance)).toBe(true);
		expect(Object.isFrozen(result.provenance.company)).toBe(true);
		expect(Object.isFrozen(result.provenance.derivedEarnings)).toBe(true);
		expect(Object.isFrozen(result.statutory.deductions)).toBe(true);
		expect(() => {
			(result.provenance.period as { startDate: string }).startDate =
				'1999-01-01';
		}).toThrow(TypeError);

		// Mutating the caller's objects after the call cannot rewrite evidence.
		input.componentNames!.BASIC = 'Mutated Name';
		expect(result.provenance.derivedEarnings[0]?.name).toBe(
			'Reference Basic Pay'
		);
		expect(result.provenance.period.startDate).toBe('2026-09-01');
		// Shared module constants are never frozen as a side effect.
		expect(Object.isFrozen(EPF_COMPONENTS_LEFT_OUT_OF_OFFER)).toBe(false);
	});

	it('does not freeze the caller VPF election object', () => {
		const vpf = { kind: 'percentage' as const, percentage: '5' };
		const result = calculatePayrollWithIndiaStatutory(
			statutoryInput({
				employee: {
					epfApplicable: true,
					contributeOnActualPfWage: false,
					isPersonWithDisability: false,
					lwfExempted: false,
					employmentState: 'Karnataka',
					vpf,
				},
			})
		);
		expect(result.kind).toBe('calculated');
		expect(Object.isFrozen(vpf)).toBe(false);
	});
});
