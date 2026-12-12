import { describe, expect, it } from 'vitest';
import {
	calculatePayrollComponents,
	validatePayrollComponentExpression,
	type PayrollComponent,
	type PayrollCalculationInput,
} from './component-calculation';

const monthly = {
	pay: { kind: 'monthly' },
	paymentDays: '15',
	totalWorkingDays: '20',
	rounding: 'commercial',
} satisfies Omit<PayrollCalculationInput, 'components' | 'statutory'>;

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

function formula(
	code: string,
	expression: string,
	flags: Partial<PayrollComponent> = {}
): PayrollComponent {
	return {
		...fixed(code, '0', flags),
		amount: { kind: 'formula', expression },
	};
}

describe('Frappe payroll components', () => {
	it('weights only payment-day rows and separates cash pay from period CTC', () => {
		const result = calculatePayrollComponents({
			...monthly,
			components: {
				earnings: [
					fixed('BASIC', '1000', { dependsOnPaymentDays: true }),
					fixed('BONUS', '100'),
					fixed('NONCASH', '50', { excludeFromTotal: true }),
				],
				deductions: [fixed('DEDUCTION', '30')],
				employerContributions: [
					fixed('EMPLOYER', '80', { dependsOnPaymentDays: true }),
				],
			},
		});

		expect(result.earnings.map(({ amount }) => amount.toString())).toEqual([
			'750',
			'100',
			'50',
		]);
		expect(result.grossPay.toString()).toBe('850');
		expect(result.totalDeductions.toString()).toBe('30');
		expect(result.netPay.toString()).toBe('820');
		expect(result.employerContributionTotal.toString()).toBe('60');
		expect(result.periodCtc.toString()).toBe('960');
	});

	it('prorates a dependent formula from its full-cycle amount, not the prorated context', () => {
		const result = calculatePayrollComponents({
			...monthly,
			components: {
				earnings: [
					fixed('BASIC', '1000', { dependsOnPaymentDays: true }),
					fixed('ALLOW', '200'),
					// Full-cycle default is 200 * 0.5 = 100, then 100 * 15/20 = 75.
					// Evaluating against prorated context would wrongly give 100.
					formula('SPECIAL', 'ALLOW * 0.5', {
						dependsOnPaymentDays: true,
					}),
					// Non-prorated formulas cascade from prorated predecessors:
					// 750 * 0.5 = 375.
					formula('HRA', 'BASIC * 0.5'),
				],
				deductions: [formula('PF', 'BASIC * 0.12')],
				employerContributions: [formula('EPF', 'gross_pay * 0.1')],
			},
		});

		expect(
			result.earnings.map(({ code, amount }) => [code, amount.toString()])
		).toEqual([
			['BASIC', '750'],
			['ALLOW', '200'],
			['SPECIAL', '75'],
			['HRA', '375'],
		]);
		expect(result.grossPay.toString()).toBe('1400');
		expect(result.deductions[0]?.amount.toString()).toBe('90');
		expect(result.employerContributions[0]?.amount.toString()).toBe('140');
	});

	it('uses Frappe integer truncation of total working days for proration', () => {
		// cint(20.5) is 20 in Frappe, so 1000 * 19.5 / 20 = 975.
		const result = calculatePayrollComponents({
			...monthly,
			paymentDays: '19.5',
			totalWorkingDays: '20.5',
			components: {
				earnings: [fixed('BASIC', '1000', { dependsOnPaymentDays: true })],
			},
		});

		expect(result.earnings[0]?.amount.toString()).toBe('975');
	});

	it('lets the Salary Component master flag overwrite the structure proration flag', () => {
		// SalaryStructure.set_missing_values in Frappe overwrites each
		// structure row's depends_on_payment_days from the Salary Component
		// master, so a conflicting structure flag does not survive.
		const result = calculatePayrollComponents({
			...monthly,
			components: {
				earnings: [
					fixed('MASTER_ON', '1000', {
						dependsOnPaymentDays: false,
						masterDependsOnPaymentDays: true,
					}),
					fixed('MASTER_OFF', '1000', {
						dependsOnPaymentDays: true,
						masterDependsOnPaymentDays: false,
					}),
					// No master flag supplied: the resolved flag is used as before.
					fixed('RESOLVED_ON', '1000', { dependsOnPaymentDays: true }),
				],
			},
		});

		expect(result.earnings.map(({ amount }) => amount.toString())).toEqual([
			'750',
			'1000',
			'750',
		]);
	});

	it('short-circuits dead condition branches like Python and/or', () => {
		const result = calculatePayrollComponents({
			...monthly,
			components: {
				earnings: [
					fixed('BASIC', '1000'),
					fixed('DEAD_AND', '1', {
						condition: 'payment_days > 99 and UNKNOWN_REF > 0',
					}),
					fixed('DEAD_AND_DIV', '1', {
						condition: 'payment_days > 99 and 1 / 0 > 0',
					}),
					fixed('DEAD_NESTED', '1', {
						condition: 'payment_days > 99 and (UNKNOWN_REF > 0 or 1 / 0 > 0)',
					}),
					fixed('LIVE_OR', '7', {
						condition: 'payment_days > 0 or UNKNOWN_REF > 0',
					}),
					fixed('LIVE_OR_DIV', '8', {
						condition: 'payment_days > 0 or 1 / 0 > 0',
					}),
				],
			},
		});

		expect(result.earnings.map(({ code }) => code)).toEqual([
			'BASIC',
			'LIVE_OR',
			'LIVE_OR_DIV',
		]);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: {
					earnings: [
						fixed('BASIC', '1000'),
						fixed('LIVE_AND', '1', {
							condition: 'payment_days > 0 and UNKNOWN_REF > 0',
						}),
					],
				},
			})
		).toThrow(/Unknown reference "UNKNOWN_REF"/);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: {
					earnings: [
						fixed('BASIC', '1000'),
						fixed('LIVE_OR_RHS', '1', {
							condition: 'payment_days > 99 or UNKNOWN_REF > 0',
						}),
					],
				},
			})
		).toThrow(/Unknown reference "UNKNOWN_REF"/);
	});

	it('omits condition-false rows and keeps statistical rows reference-only', () => {
		const result = calculatePayrollComponents({
			...monthly,
			components: {
				earnings: [
					fixed('BASIC', '1000'),
					fixed('STAT', '500', { statistical: true }),
					fixed('COND', '999', { condition: 'payment_days > 99' }),
					fixed('COND2', '7', {
						condition: '(payment_days > 0) and BASIC > 0',
					}),
					formula('ONSTAT', 'STAT * 0.1'),
				],
			},
		});

		expect(result.earnings.map(({ code }) => code)).toEqual([
			'BASIC',
			'COND2',
			'ONSTAT',
		]);
		expect(result.earnings[2]?.amount.toString()).toBe('50');
		expect(result.grossPay.toString()).toBe('1057');
		expect(result.statisticalComponents).toEqual([
			{ code: 'STAT', amount: expect.objectContaining({}) },
		]);
		expect(result.statisticalComponents[0]?.amount.toString()).toBe('500');
		expect(result.periodCtc.toString()).toBe('1057');
	});

	it('resolves condition-omitted components as zero for later formulas', () => {
		// The omitted row reads 0 in the actual context, while its full-cycle
		// default (SSA context, leave_without_pay 0) still feeds the default
		// evaluation of a later payment-day-dependent formula.
		const result = calculatePayrollComponents({
			...monthly,
			leaveWithoutPay: '1',
			components: {
				earnings: [
					fixed('OMITTED', '1000', {
						condition: 'leave_without_pay == 0',
					}),
					formula('ONOMITTED', 'OMITTED + 10'),
					formula('ONDEFAULT', 'OMITTED * 0.5', {
						dependsOnPaymentDays: true,
					}),
				],
			},
		});

		expect(
			result.earnings.map(({ code, amount }) => [code, amount.toString()])
		).toEqual([
			['ONOMITTED', '10'],
			['ONDEFAULT', '375'],
		]);
	});

	it('drops zero rows only when removeIfZero is set, keeping a zero context value', () => {
		const result = calculatePayrollComponents({
			...monthly,
			paymentDays: '0',
			components: {
				earnings: [
					fixed('BASIC', '1000', {
						dependsOnPaymentDays: true,
						removeIfZero: true,
					}),
					fixed('ZEROKEPT', '0'),
					formula('ONZERO', 'BASIC + 10'),
				],
			},
		});

		expect(result.earnings.map(({ code }) => code)).toEqual([
			'ZEROKEPT',
			'ONZERO',
		]);
		expect(result.earnings[0]?.amount.toString()).toBe('0');
		expect(result.earnings[1]?.amount.toString()).toBe('10');
	});

	it('applies the requested Frappe rounding mode', () => {
		const components = {
			earnings: [
				fixed('HALF', '100.005'),
				fixed('INT', '2.5', { roundToInteger: true }),
			],
		};

		const commercial = calculatePayrollComponents({
			...monthly,
			paymentDays: '20',
			rounding: 'commercial',
			components,
		});
		expect(commercial.earnings[0]?.amount.toString()).toBe('100.01');
		expect(commercial.earnings[1]?.amount.toString()).toBe('3');

		const bankers = calculatePayrollComponents({
			...monthly,
			paymentDays: '20',
			rounding: 'bankers',
			components,
		});
		expect(bankers.earnings[0]?.amount.toString()).toBe('100');
		expect(bankers.earnings[1]?.amount.toString()).toBe('2');

		// Frappe legacy default: precision-0 ties go to even, but a
		// precision-2 tie goes to floor + 1 (100.01, not 100.00).
		const legacy = calculatePayrollComponents({
			...monthly,
			paymentDays: '20',
			rounding: 'bankers-legacy',
			components,
		});
		expect(legacy.earnings[0]?.amount.toString()).toBe('100.01');
		expect(legacy.earnings[1]?.amount.toString()).toBe('2');
	});
});

describe('hourly pay from submitted Payable Hours', () => {
	const hourly = {
		pay: {
			kind: 'hourly',
			agreedHourlyWage: '250.50',
			submittedPayableHours: { state: 'submitted', hours: '40' },
		},
		paymentDays: '20',
		totalWorkingDays: '20',
		rounding: 'commercial',
	} satisfies Omit<PayrollCalculationInput, 'components' | 'statutory'>;

	it('prices the hourly earning from agreed wage times submitted hours', () => {
		const result = calculatePayrollComponents({
			...hourly,
			components: {
				earnings: [{ ...fixed('WAGES', '0'), amount: { kind: 'hourly' } }],
			},
		});

		expect(result.earnings[0]?.amount.toString()).toBe('10020');
		expect(result.grossPay.toString()).toBe('10020');
	});

	it('keeps an explicitly submitted zero valid', () => {
		const result = calculatePayrollComponents({
			...hourly,
			pay: {
				kind: 'hourly',
				agreedHourlyWage: '250.50',
				submittedPayableHours: { state: 'submitted', hours: '0' },
			},
			components: {
				earnings: [{ ...fixed('WAGES', '0'), amount: { kind: 'hourly' } }],
			},
		});

		expect(result.earnings[0]?.amount.toString()).toBe('0');
	});

	it('blocks hourly pricing when no Timesheet was submitted', () => {
		expect(() =>
			calculatePayrollComponents({
				...hourly,
				pay: {
					kind: 'hourly',
					agreedHourlyWage: '250.50',
					submittedPayableHours: { state: 'missing' },
				},
				components: {
					earnings: [{ ...fixed('WAGES', '0'), amount: { kind: 'hourly' } }],
				},
			})
		).toThrow(/missing submitted Payable Hours.*WAGES/i);
	});

	it('blocks hourly pricing distinctly when the time read failed', () => {
		expect(() =>
			calculatePayrollComponents({
				...hourly,
				pay: {
					kind: 'hourly',
					agreedHourlyWage: '250.50',
					submittedPayableHours: { state: 'unavailable' },
				},
				components: {
					earnings: [{ ...fixed('WAGES', '0'), amount: { kind: 'hourly' } }],
				},
			})
		).toThrow(/unavailable.*WAGES/i);
	});
});

describe('statutory seam', () => {
	it('appends statutory-stage lines in Frappe positions without pricing them here', () => {
		const result = calculatePayrollComponents({
			...monthly,
			paymentDays: '20',
			components: {
				earnings: [fixed('BASIC', '10000')],
				deductions: [fixed('ADVANCE', '500')],
			},
			statutory: {
				deductions: [formula('TAX', 'gross_pay * 0.1')],
				employerContributions: [fixed('PF_EMP', '1200')],
			},
		});

		expect(result.totalDeductions.toString()).toBe('1500');
		expect(result.netPay.toString()).toBe('8500');
		expect(result.employerContributionTotal.toString()).toBe('1200');
		expect(result.periodCtc.toString()).toBe('11200');
	});
});

describe('unsupported and invalid inputs', () => {
	it('rejects unknown references, unsupported functions and operators', () => {
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: { earnings: [formula('X', 'NOPE * 2')] },
			})
		).toThrow(/Unknown reference "NOPE".*X/);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: { earnings: [formula('X', 'abs(BASIC)')] },
			})
		).toThrow(/Unsupported function "abs".*X/);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: { earnings: [formula('X', 'BASIC % 2')] },
			})
		).toThrow(/Unsupported.*X/);
	});

	it('rejects tax-variable components until the statutory stage owns them', () => {
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: {
					deductions: [
						fixed('TDS', '0', { variableBasedOnTaxableSalary: true }),
					],
				},
			})
		).toThrow(/variableBasedOnTaxableSalary.*TDS|TDS.*variable/i);
	});

	it('rejects duplicate codes, bad precision and impossible day counts', () => {
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: {
					earnings: [fixed('BASIC', '1'), fixed('BASIC', '2')],
				},
			})
		).toThrow(/duplicate.*BASIC/i);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				components: { earnings: [fixed('BASIC', '1', { precision: -1 })] },
			})
		).toThrow(/precision.*BASIC/i);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				paymentDays: '21',
				components: { earnings: [fixed('BASIC', '1')] },
			})
		).toThrow(/Payment days/);
	});

	it('rejects proration when total working days truncates to zero', () => {
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				paymentDays: '0.5',
				totalWorkingDays: '0.5',
				components: {
					earnings: [fixed('BASIC', '100', { dependsOnPaymentDays: true })],
				},
			})
		).toThrow(/BASIC.*zero|zero.*BASIC/i);
	});

	it('rejects hourly amounts on non-earning rows and prorated hourly rows', () => {
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				pay: {
					kind: 'hourly',
					agreedHourlyWage: '100',
					submittedPayableHours: { state: 'submitted', hours: '10' },
				},
				paymentDays: '20',
				components: {
					deductions: [{ ...fixed('WAGES', '0'), amount: { kind: 'hourly' } }],
				},
			})
		).toThrow(/hourly.*earning|WAGES/i);
		expect(() =>
			calculatePayrollComponents({
				...monthly,
				pay: {
					kind: 'hourly',
					agreedHourlyWage: '100',
					submittedPayableHours: { state: 'submitted', hours: '10' },
				},
				paymentDays: '20',
				components: {
					earnings: [
						{
							...fixed('WAGES', '0', { dependsOnPaymentDays: true }),
							amount: { kind: 'hourly' },
						},
					],
				},
			})
		).toThrow(/hourly.*payment days|WAGES/i);
	});

	it('validates expressions for review on the same restricted grammar', () => {
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'min(BASIC * 0.5, 400) + max(0, leave_without_pay)',
				mode: 'formula',
				references: ['BASIC'],
			})
		).not.toThrow();
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'BASIC > 0 and payment_days > 0',
				mode: 'condition',
				references: ['BASIC'],
			})
		).not.toThrow();
		// Strict at review: unknown references reject even in a branch the
		// runtime parser would short-circuit for its dummy values.
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'payment_days > 99 and NOPE > 0',
				mode: 'condition',
				references: ['BASIC'],
			})
		).toThrow(/Unknown reference "NOPE"/);
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'abs(BASIC)',
				mode: 'formula',
				references: ['BASIC'],
			})
		).toThrow(/Unsupported function "abs"/);
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'BASIC % 2',
				mode: 'formula',
				references: ['BASIC'],
			})
		).toThrow(/Unsupported character "%"/);
		expect(() =>
			validatePayrollComponentExpression({
				code: 'HRA',
				expression: 'BASIC and BASIC',
				mode: 'formula',
				references: ['BASIC'],
			})
		).toThrow(/Unsupported keyword "and"/);
	});

	it('supports min, max, ceil and floor in formulas', () => {
		const result = calculatePayrollComponents({
			...monthly,
			paymentDays: '20',
			components: {
				earnings: [
					fixed('BASIC', '1000'),
					formula('CAPPED', 'min(BASIC * 0.5, 400)'),
					formula('ROUNDEDUP', 'ceil(BASIC / 3)'),
				],
			},
		});

		expect(result.earnings.map(({ amount }) => amount.toString())).toEqual([
			'1000',
			'400',
			'334',
		]);
	});
});
