import { describe, expect, it } from 'vitest';
import { R } from '@/lib/money';
import {
	calculateIndiaPayrollContributions,
	capPfWage,
	computeEmployerContributions,
	computePfWage,
	computeVpf,
	epfoRound,
	esiWage,
	fiscalYearPeriod,
	getEpfWageCeiling,
	getEpfWageCeilings,
	getEpsWage,
	getEsiSplit,
	getProfessionalTaxStateConfig,
	halfYearPeriod,
	isLwfDeductionMonth,
	isPfWageComponent,
	professionalTaxSlabAmount,
	type IndiaPayrollContributionsInput,
	type StatutoryEarning,
} from './india-statutory-contributions';

// Expected values below are the pinned India Payroll bench test literals
// (india_payroll a9918501260e01e35138ae2d9af873b136ddc62e), restated against
// synthetic fixtures. They are not recomputed from the implementation.

function earning(
	name: string,
	amount: string,
	defaultAmount: string = amount,
	flags: Partial<StatutoryEarning> = {}
): StatutoryEarning {
	return { name, amount, defaultAmount, ...flags };
}

const ALL_ENABLED = {
	epfEnabled: true,
	esicEnabled: true,
	professionalTaxEnabled: true,
	lwfEnabled: true,
	multiCompanyEnabled: false,
} as const;

function baseInput(
	overrides: Partial<IndiaPayrollContributionsInput> = {}
): IndiaPayrollContributionsInput {
	return {
		period: { startDate: '2026-04-01', endDate: '2026-04-30' },
		company: { ...ALL_ENABLED },
		employee: {
			epfApplicable: true,
			contributeOnActualPfWage: false,
			isPersonWithDisability: false,
			lwfExempted: false,
			employmentState: 'Maharashtra',
			gender: 'Male',
		},
		earnings: [earning('Basic Salary', '15000')],
		grossPay: '15000',
		...overrides,
	};
}

function withEmployee(
	input: IndiaPayrollContributionsInput,
	employee: Partial<IndiaPayrollContributionsInput['employee']>
): IndiaPayrollContributionsInput {
	return { ...input, employee: { ...input.employee, ...employee } };
}

describe('PF wage component heuristic', () => {
	it('recognises Basic, Dearness Allowance and Retaining Allowance names only', () => {
		for (const name of [
			'Basic',
			'Basic Salary',
			'Basic Pay',
			'BASIC WAGES',
			'Basic + DA',
			'Basic + D.A.',
			'Dearness Allowance',
			'Dearness Allowance (DA)',
			'DA',
			'Retaining Allowance',
			'Retaining Allowance (RA)',
			'RA',
			'R.A.',
			'EPF Test Basic',
		]) {
			expect(isPfWageComponent(name), name).toBe(true);
		}
		for (const name of [
			'House Rent Allowance',
			'HRA',
			'Conveyance Allowance',
			'Special Allowance',
			'Medical Allowance',
			'Performance Bonus',
			'Leave Encashment',
			'Daily Allowance',
			'Retention Bonus',
			'Arrear',
			'Fixed Pay',
			'',
			undefined,
			null,
		]) {
			expect(isPfWageComponent(name), String(name)).toBe(false);
		}
	});

	it('counts only Basic/DA/RA paid amounts and never Additional Salary rows', () => {
		const earnings = [
			earning('Basic Salary', '20000'),
			earning('Dearness Allowance', '4000'),
			earning('Retaining Allowance', '1000'),
			earning('HRA', '8000'),
			earning('Conveyance Allowance', '1600'),
			earning('Special Allowance', '9000'),
			earning('Basic Arrear', '5000', '5000', { additionalSalary: true }),
		];
		expect(computePfWage(earnings, 'amount').toString()).toBe('25000');
	});

	it('uses the prorated paid amount, not the full-cycle amount', () => {
		const earnings = [
			earning('Basic Salary', '10000', '20000'),
			earning('Dearness Allowance', '2000', '4000'),
		];
		expect(computePfWage(earnings, 'amount').toString()).toBe('12000');
		expect(computePfWage(earnings, 'defaultAmount').toString()).toBe('24000');
	});
});

describe('EPF wage ceilings (S.O. 5109(E) revision on 2026-09-17)', () => {
	it('is 15000 before the revision and 25000 from it', () => {
		expect(getEpfWageCeiling('2026-08-01', '2026-08-31').toString()).toBe(
			'15000'
		);
		expect(getEpfWageCeiling('2026-09-01', '2026-09-16').toString()).toBe(
			'15000'
		);
		expect(getEpfWageCeiling('2026-09-17', '2026-09-30').toString()).toBe(
			'25000'
		);
		expect(getEpfWageCeiling('2026-10-01', '2026-10-31').toString()).toBe(
			'25000'
		);
		expect(getEpfWageCeiling('2026-10-01').toString()).toBe('25000');
	});

	it('day-weights a straddling period', () => {
		expect(getEpfWageCeiling('2026-09-01', '2026-09-30').toString()).toBe(
			'19666.67'
		);
		expect(getEpfWageCeiling('2026-09-14', '2026-09-20').toString()).toBe(
			'20714.29'
		);
		const september = getEpfWageCeilings('2026-09-01', '2026-09-30');
		expect(september.map((c) => c.ceiling.toString())).toEqual([
			'15000',
			'25000',
		]);
		expect(september.map((c) => [c.days, c.totalDays])).toEqual([
			[16, 30],
			[14, 30],
		]);
	});

	it('caps the wage under each ceiling separately', () => {
		const september = getEpfWageCeilings('2026-09-01', '2026-09-30');
		for (const [wage, expected] of [
			['14000', '14000'],
			['15000', '15000'],
			['20000', '17333.33'],
			['25000', '19666.67'],
			['30000', '19666.67'],
		] as const) {
			expect(capPfWage(wage, september).toString(), wage).toBe(expected);
		}
		expect(
			capPfWage(
				'20000',
				getEpfWageCeilings('2026-08-01', '2026-08-31')
			).toString()
		).toBe('15000');
		expect(
			capPfWage(
				'20000',
				getEpfWageCeilings('2026-10-01', '2026-10-31')
			).toString()
		).toBe('20000');
	});

	it('earns EPS only on days whose ceiling the wage does not exceed', () => {
		const september = getEpfWageCeilings('2026-09-01', '2026-09-30');
		for (const [wage, expected] of [
			['14000', '14000'],
			['20000', '9333.33'],
			['25000', '11666.67'],
			['30000', '0'],
		] as const) {
			expect(getEpsWage(wage, september).toString(), wage).toBe(expected);
		}
		expect(
			getEpsWage(
				'20000',
				getEpfWageCeilings('2026-08-01', '2026-08-31')
			).toString()
		).toBe('0');
		expect(
			getEpsWage(
				'20000',
				getEpfWageCeilings('2026-10-01', '2026-10-31')
			).toString()
		).toBe('20000');
	});

	it('weights a relieved employee on days in service', () => {
		const september = ['2026-09-01', '2026-09-30'] as const;
		for (const [relievingDate, expected] of [
			['2026-09-10', '15000'],
			['2026-09-16', '15000'],
			['2026-09-17', '15588.24'],
			['2026-09-20', '17000'],
			['2026-09-30', '19666.67'],
			['2026-12-31', '19666.67'],
			['2026-08-15', '19666.67'],
		] as const) {
			expect(
				getEpfWageCeiling(...september, { relievingDate }).toString(),
				relievingDate
			).toBe(expected);
		}
		const relieved = getEpfWageCeilings('2026-09-01', '2026-09-30', {
			relievingDate: '2026-09-20',
		});
		expect(capPfWage('20000', relieved).toString()).toBe('16000');
	});

	it('never gives a joiner a larger revised share than the whole period', () => {
		const september = ['2026-09-01', '2026-09-30'] as const;
		for (const joiningDate of [
			'2013-01-01',
			'2026-09-01',
			'2026-09-07',
			'2026-09-10',
			'2026-09-17',
			'2026-09-20',
		]) {
			expect(
				getEpfWageCeiling(...september, { joiningDate }).toString(),
				joiningDate
			).toBe('19666.67');
		}
		expect(
			getEpfWageCeiling(...september, {
				joiningDate: '2026-09-05',
				relievingDate: '2026-09-20',
			}).toString()
		).toBe('17500');
		expect(
			getEpfWageCeiling(...september, {
				joiningDate: '2026-09-10',
				relievingDate: '2026-09-25',
			}).toString()
		).toBe('19666.67');
	});
});

describe('EPFO rounding and VPF', () => {
	it('rounds halves up to the nearest rupee', () => {
		expect(epfoRound('1249.5').toString()).toBe('1250');
		expect(epfoRound('1249.49').toString()).toBe('1249');
		expect(epfoRound('0.5').toString()).toBe('1');
		expect(epfoRound('0').toString()).toBe('0');
	});

	it('prorates Amount-mode VPF by payment days', () => {
		const election = { kind: 'amount' as const, amount: '3000' };
		expect(computeVpf(election, '15000', {}).toString()).toBe('3000');
		expect(
			computeVpf(election, '15000', {
				paymentDays: '25',
				totalWorkingDays: '30',
			}).toString()
		).toBe('2500');
		expect(
			computeVpf(election, '15000', {
				paymentDays: '24.5',
				totalWorkingDays: '30',
			}).toString()
		).toBe('2450');
		// Bench unit test dictates no-slip-days = full amount; the combined
		// calculator requires days for an Amount election (tested below).
	});

	it('computes Percentage-mode VPF on the EPF base', () => {
		expect(
			computeVpf(
				{ kind: 'percentage', percentage: '5' },
				'15000',
				{}
			).toString()
		).toBe('750');
	});
});

describe('employee and employer EPF', () => {
	it('deducts 12% at the pre-revision ceiling and allocates the employer share', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({
				company: {
					...ALL_ENABLED,
					professionalTaxEnabled: false,
					lwfEnabled: false,
					esicEnabled: false,
				},
			})
		);
		const pf = result.deductions.find((d) => d.component === 'Provident Fund');
		expect(pf?.amount.toString()).toBe('1800');
		expect(
			result.employerContributions.map((d) => [
				d.component,
				d.amount.toString(),
			])
		).toEqual([
			['Employer Provident Fund', '550'],
			['Employer Pension Scheme', '1250'],
			['Employees Deposit Linked Insurance', '75'],
			['EPF Admin Charges', '75'],
		]);
		expect(result.epf.status).toBe('applied');
		if (result.epf.status === 'applied') {
			expect(result.epf.pfWage.toString()).toBe('15000');
			expect(result.epf.pfWageCapped.toString()).toBe('15000');
			expect(result.epf.epsWage.toString()).toBe('15000');
			expect(result.epf.leftOutOfOffer).toEqual([
				'Employees Deposit Linked Insurance',
				'EPF Admin Charges',
			]);
		}
	});

	it('caps above-ceiling wages unless contribute-on-actual is elected', () => {
		const capped = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '25000')],
				grossPay: '25000',
			})
		);
		expect(
			capped.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('1800');

		const actual = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					earnings: [earning('Basic Salary', '25000')],
					grossPay: '25000',
				}),
				{ contributeOnActualPfWage: true }
			)
		);
		expect(
			actual.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('3000');
		if (actual.epf.status === 'applied') {
			// EDLI stays on the capped wage even on actual wages (bench rule).
			expect(actual.epf.employer.edli.toString()).toBe('75');
			// EPS wage exceeds the ceiling, so EPS is zero and EPF takes all 12%.
			expect(actual.epf.employer.eps.toString()).toBe('0');
			expect(actual.epf.employer.epf.toString()).toBe('3000');
		}
	});

	it('uses the revised ceiling from October 2026', () => {
		const atCeiling = calculateIndiaPayrollContributions(
			baseInput({
				period: { startDate: '2026-10-01', endDate: '2026-10-31' },
				earnings: [earning('Basic Salary', '25000')],
				grossPay: '25000',
				company: {
					...ALL_ENABLED,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			atCeiling.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('3000');

		const above = calculateIndiaPayrollContributions(
			baseInput({
				period: { startDate: '2026-10-01', endDate: '2026-10-31' },
				earnings: [earning('Basic Salary', '40000')],
				grossPay: '40000',
				company: {
					...ALL_ENABLED,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			above.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('3000');
	});

	it('splits September 2026 by days at each ceiling', () => {
		const september25k = calculateIndiaPayrollContributions(
			baseInput({
				period: { startDate: '2026-09-01', endDate: '2026-09-30' },
				earnings: [earning('Basic Salary', '25000')],
				grossPay: '25000',
				company: {
					...ALL_ENABLED,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			september25k.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('2360');

		const between = calculateIndiaPayrollContributions(
			baseInput({
				period: { startDate: '2026-09-01', endDate: '2026-09-30' },
				earnings: [earning('Basic Salary', '20000')],
				grossPay: '20000',
				company: {
					...ALL_ENABLED,
					esicEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			between.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('2080');
		if (between.epf.status === 'applied') {
			expect(between.epf.pfWageCapped.toString()).toBe('17333.33');
			expect(between.epf.epsWage.toString()).toBe('9333.33');
			expect(between.epf.employer.eps.toString()).toBe('777');
			expect(between.epf.employer.epf.toString()).toBe('1303');
		}
	});

	it('weights ceilings by days in service for joiners and leavers', () => {
		const relievedBefore = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-09-01', endDate: '2026-09-30' },
					earnings: [earning('Basic Salary', '25000')],
					grossPay: '25000',
					company: {
						...ALL_ENABLED,
						esicEnabled: false,
						professionalTaxEnabled: false,
						lwfEnabled: false,
					},
				}),
				{ relievingDate: '2026-09-10' }
			)
		);
		expect(
			relievedBefore.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('1800');

		const relievedAfter = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-09-01', endDate: '2026-09-30' },
					earnings: [earning('Basic Salary', '25000')],
					grossPay: '25000',
					company: {
						...ALL_ENABLED,
						esicEnabled: false,
						professionalTaxEnabled: false,
						lwfEnabled: false,
					},
				}),
				{ relievingDate: '2026-09-20' }
			)
		);
		expect(
			relievedAfter.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('2040');

		const joined = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-09-01', endDate: '2026-09-30' },
					earnings: [earning('Basic Salary', '36051')],
					grossPay: '36051',
					company: {
						...ALL_ENABLED,
						esicEnabled: false,
						professionalTaxEnabled: false,
						lwfEnabled: false,
					},
				}),
				{ joiningDate: '2026-09-07' }
			)
		);
		expect(
			joined.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('2360');
	});

	it('adds VPF in percentage and amount modes', () => {
		const noOther = {
			company: {
				...ALL_ENABLED,
				esicEnabled: false,
				professionalTaxEnabled: false,
				lwfEnabled: false,
			},
		} as const;
		const percentage = calculateIndiaPayrollContributions(
			withEmployee(baseInput(noOther), {
				vpf: { kind: 'percentage', percentage: '5' },
			})
		);
		expect(
			percentage.deductions
				.find((d) => d.component === 'Voluntary Provident Fund')
				?.amount.toString()
		).toBe('750');

		const amount = calculateIndiaPayrollContributions(
			withEmployee(baseInput(noOther), {
				vpf: { kind: 'amount', amount: '2000' },
				paymentDays: '30',
				totalWorkingDays: '30',
			})
		);
		expect(
			amount.deductions
				.find((d) => d.component === 'Voluntary Provident Fund')
				?.amount.toString()
		).toBe('2000');

		const prorated = calculateIndiaPayrollContributions(
			withEmployee(baseInput(noOther), {
				vpf: { kind: 'amount', amount: '3000' },
				paymentDays: '25',
				totalWorkingDays: '30',
			})
		);
		expect(
			prorated.deductions
				.find((d) => d.component === 'Voluntary Provident Fund')
				?.amount.toString()
		).toBe('2500');
	});

	it('emits no EPF employer lines when not applicable, keeping structure rows', () => {
		const result = calculateIndiaPayrollContributions(
			withEmployee(baseInput(), { epfApplicable: false })
		);
		expect(result.epf.status).toBe('not-applicable');
		expect(
			result.deductions.some((d) => d.component === 'Provident Fund')
		).toBe(false);
		expect(
			result.employerContributions.some(
				(d) => d.component === 'Employer Provident Fund'
			)
		).toBe(false);
	});

	it('throws when EPF applies but no Basic/DA/RA earning exists', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({
					earnings: [earning('Fixed Pay', '50000'), earning('HRA', '20000')],
					grossPay: '70000',
				})
			)
		).toThrow(/Basic, Dearness Allowance or Retaining Allowance/);
	});

	it('returns zero EPF without throwing when a wage row exists at zero', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({ earnings: [earning('Basic Salary', '0')], grossPay: '0' })
		);
		expect(result.epf.status).toBe('applied');
		expect(
			result.deductions.some((d) => d.component === 'Provident Fund')
		).toBe(false);
	});
});

describe('ESI', () => {
	it('splits 0.75% / 3.25% on the wage at two decimals', () => {
		const split = getEsiSplit('20000');
		expect(split.covered).toBe(true);
		expect(split.employee.toString()).toBe('150');
		expect(split.employer.toString()).toBe('650');
		expect(split.total.toString()).toBe('800');
	});

	it('treats both ceilings as inclusive', () => {
		expect(getEsiSplit('21000').covered).toBe(true);
		expect(getEsiSplit('21001').covered).toBe(false);
		expect(getEsiSplit('25000', { isPersonWithDisability: true }).covered).toBe(
			true
		);
		expect(getEsiSplit('25001', { isPersonWithDisability: true }).covered).toBe(
			false
		);
		const notCovered = getEsiSplit('21001');
		expect([
			notCovered.employee.toString(),
			notCovered.employer.toString(),
			notCovered.total.toString(),
		]).toEqual(['0', '0', '0']);
	});

	it('lets the ceiling wage decide coverage while the paid wage is levied on', () => {
		expect(getEsiSplit('10000', { ceilingWage: '22000' }).covered).toBe(false);
		const split = getEsiSplit('10000', { ceilingWage: '20000' });
		expect(split.covered).toBe(true);
		expect(split.employee.toString()).toBe('75');
		expect(split.employer.toString()).toBe('325');
	});

	it('counts only payable Basic/DA/RA wages in both amount fields', () => {
		const earnings = [
			earning('Basic', '10000', '12000'),
			earning('Dearness Allowance', '2000', '2400'),
			earning('Retaining Allowance', '1000', '1200'),
			earning('House Rent Allowance', '6000', '6000'),
			earning('Basic', '5000', '5000', { additionalSalary: true }),
			earning('Basic', '900', '900', { statistical: true }),
			earning('Basic', '700', '700', { excludeFromTotal: true }),
		];
		expect(esiWage(earnings, 'amount').toString()).toBe('13000');
		expect(esiWage(earnings, 'defaultAmount').toString()).toBe('15600');
	});

	it('levies ESI on wage components, not gross pay', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '15000'), earning('HRA', '10000')],
				grossPay: '25000',
				company: {
					...ALL_ENABLED,
					epfEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			result.deductions
				.find((d) => d.component === 'Employee State Insurance')
				?.amount.toString()
		).toBe('112.5');
		expect(
			result.employerContributions
				.find((d) => d.component === 'Employer State Insurance')
				?.amount.toString()
		).toBe('487.5');
	});

	it('keeps a high earner out under LOP and levies a covered earner on paid wages', () => {
		const highEarner = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '11000', '22000')],
				grossPay: '11000',
				company: {
					...ALL_ENABLED,
					epfEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(highEarner.esi.status).toBe('not-covered');
		expect(
			highEarner.deductions.some(
				(d) => d.component === 'Employee State Insurance'
			)
		).toBe(false);

		const covered = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '10000', '20000')],
				grossPay: '10000',
				company: {
					...ALL_ENABLED,
					epfEnabled: false,
					professionalTaxEnabled: false,
					lwfEnabled: false,
				},
			})
		);
		expect(
			covered.deductions
				.find((d) => d.component === 'Employee State Insurance')
				?.amount.toString()
		).toBe('75');
		expect(
			covered.employerContributions
				.find((d) => d.component === 'Employer State Insurance')
				?.amount.toString()
		).toBe('325');
	});

	it('applies the disability ceiling only to persons with disability', () => {
		const disabled = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					earnings: [earning('Basic Salary', '23000')],
					grossPay: '23000',
				}),
				{ isPersonWithDisability: true }
			)
		);
		expect(
			disabled.deductions
				.find((d) => d.component === 'Employee State Insurance')
				?.amount.toString()
		).toBe('172.5');

		const standard = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '23000')],
				grossPay: '23000',
			})
		);
		expect(standard.esi.status).toBe('not-covered');
	});

	it('throws when ESI is enabled but no wage component exists', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({
					earnings: [earning('Fixed Pay', '15000')],
					grossPay: '15000',
					company: {
						...ALL_ENABLED,
						epfEnabled: false,
						professionalTaxEnabled: false,
						lwfEnabled: false,
					},
				})
			)
		).toThrow(/Basic, Dearness Allowance or Retaining Allowance/);
	});
});

describe('professional tax', () => {
	it('applies the bench monthly slabs at their boundaries', () => {
		const cases: Array<[string, string, string, string]> = [
			['Assam', '2026-04-01', '15000', '0'],
			['Assam', '2026-04-01', '15001', '180'],
			['Assam', '2026-04-01', '25001', '208'],
			['Gujarat', '2026-04-01', '11999', '0'],
			['Gujarat', '2026-04-01', '12000', '200'],
			['Jharkhand', '2026-04-01', '25000', '0'],
			['Jharkhand', '2026-04-01', '50000', '150'],
			['Jharkhand', '2026-04-01', '90000', '208'],
			['Jharkhand', '2027-03-01', '90000', '212'],
			['Karnataka', '2026-04-01', '24999', '0'],
			['Karnataka', '2026-04-01', '25000', '200'],
			['Karnataka', '2027-02-01', '25000', '300'],
			['Madhya Pradesh', '2026-04-01', '30000', '166'],
			['Madhya Pradesh', '2027-03-01', '30000', '174'],
			['Madhya Pradesh', '2027-03-01', '40000', '212'],
			['Meghalaya', '2026-04-01', '40000', '200'],
			['Odisha', '2026-02-01', '30000', '200'],
			['Odisha', '2026-03-01', '30000', '300'],
			['Odisha', '2026-04-01', '30000', '0'],
			['West Bengal', '2026-09-01', '20000', '130'],
			['West Bengal', '2026-09-01', '120000', '200'],
			['West Bengal', '2026-10-01', '20000', '0'],
			['West Bengal', '2026-10-01', '20001', '100'],
			['West Bengal', '2026-10-01', '50000', '140'],
			['West Bengal', '2026-10-01', '100000', '170'],
			['West Bengal', '2026-10-01', '120000', '208'],
		];
		for (const [state, startDate, gross, expected] of cases) {
			const config = getProfessionalTaxStateConfig(state, startDate);
			const month = Number(startDate.slice(5, 7));
			const amount =
				config.frequency === 'monthly'
					? professionalTaxSlabAmount(gross, config.slabs, month)
					: professionalTaxSlabAmount(gross, config.slabs);
			expect(amount.toString(), `${state} ${startDate} ${gross}`).toBe(
				expected
			);
		}
	});

	it('exempts Maharashtra women up to 25000 gross, inclusive', () => {
		for (const [monthPeriod, gross, expected] of [
			[{ startDate: '2026-01-01', endDate: '2026-01-31' }, '20000', '0'],
			[{ startDate: '2026-01-01', endDate: '2026-01-31' }, '25000', '0'],
			[{ startDate: '2026-01-01', endDate: '2026-01-31' }, '25000.01', '200'],
			[{ startDate: '2026-02-01', endDate: '2026-02-28' }, '25000.01', '300'],
		] as const) {
			const result = calculateIndiaPayrollContributions(
				withEmployee(
					baseInput({
						period: monthPeriod,
						grossPay: gross,
						earnings: [earning('Basic Salary', gross)],
						company: {
							...ALL_ENABLED,
							epfEnabled: false,
							esicEnabled: false,
							lwfEnabled: false,
						},
					}),
					{ gender: 'Female' }
				)
			);
			expect(result.professionalTax.status).toBe('applied');
			if (result.professionalTax.status === 'applied') {
				expect(result.professionalTax.amount.toString()).toBe(expected);
			}
		}
	});

	it('applies periodic slabs to cumulative period gross', () => {
		const cases: Array<[string, string, string]> = [
			['Tamil Nadu', '30000', '180'],
			['Tamil Nadu', '45000', '425'],
			['Tamil Nadu', '60000', '930'],
			['Kerala', '17999', '320'],
			['Kerala', '44999', '600'],
			['Kerala', '125000', '1250'],
			['Bihar', '300000', '0'],
			['Bihar', '300001', '1000'],
			['Bihar', '1000000', '2000'],
			['Bihar', '1000001', '2500'],
		];
		for (const [state, cumulative, expected] of cases) {
			const config = getProfessionalTaxStateConfig(state, '2026-04-01');
			expect(
				professionalTaxSlabAmount(cumulative, config.slabs).toString(),
				`${state} ${cumulative}`
			).toBe(expected);
		}
	});

	it('computes half-year and fiscal periods as the bench does', () => {
		expect(halfYearPeriod('2026-04-01')).toEqual({
			start: '2026-04-01',
			end: '2026-09-30',
		});
		expect(halfYearPeriod('2026-09-15')).toEqual({
			start: '2026-04-01',
			end: '2026-09-30',
		});
		expect(halfYearPeriod('2026-10-01')).toEqual({
			start: '2026-10-01',
			end: '2027-03-31',
		});
		expect(halfYearPeriod('2027-02-10')).toEqual({
			start: '2026-10-01',
			end: '2027-03-31',
		});
		expect(fiscalYearPeriod('2026-04-01')).toEqual({
			start: '2026-04-01',
			end: '2027-03-31',
		});
		expect(fiscalYearPeriod('2026-12-15')).toEqual({
			start: '2026-04-01',
			end: '2027-03-31',
		});
		expect(fiscalYearPeriod('2027-03-31')).toEqual({
			start: '2026-04-01',
			end: '2027-03-31',
		});
	});

	it('charges the full first-period slab on a first periodic slip', () => {
		const result = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					grossPay: '78000',
					earnings: [earning('Basic Salary', '78000')],
				}),
				{
					employmentState: 'Kerala',
					priorPeriodProfessionalTax: { gross: '0', professionalTax: '0' },
				}
			)
		);
		expect(result.professionalTax.status).toBe('applied');
		if (result.professionalTax.status === 'applied') {
			expect(result.professionalTax.amount.toString()).toBe('750');
			expect(result.professionalTax.periodic?.periodStart).toBe('2026-04-01');
			expect(result.professionalTax.periodic?.periodEnd).toBe('2026-09-30');
		}
	});

	it('deducts only the incremental periodic amount', () => {
		const result = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-05-01', endDate: '2026-05-31' },
					grossPay: '15000',
					earnings: [earning('Basic Salary', '15000')],
				}),
				{
					employmentState: 'Tamil Nadu',
					priorPeriodProfessionalTax: {
						gross: '30000',
						professionalTax: '180',
					},
				}
			)
		);
		if (result.professionalTax.status === 'applied') {
			// Cumulative 45000 -> 425 due, minus 180 already deducted.
			expect(result.professionalTax.amount.toString()).toBe('245');
		}
	});

	it('throws for a periodic state without prior-period figures', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { employmentState: 'Kerala' })
			)
		).toThrow(/prior-period/);
	});

	it('throws when professional tax is enabled without a backed state', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { employmentState: undefined })
			)
		).toThrow(/employment state.*required/i);
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { employmentState: 'Delhi' })
			)
		).toThrow(/Delhi.*no backed|unsupported/i);
	});

	it('throws when Maharashtra gender evidence is missing', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { gender: undefined })
			)
		).toThrow(/gender/i);
	});
});

describe('labour welfare fund', () => {
	it('matches the bench deduction-month rules', () => {
		expect(isLwfDeductionMonth('monthly', 4)).toBe(true);
		expect(isLwfDeductionMonth('half-yearly', 6)).toBe(true);
		expect(isLwfDeductionMonth('half-yearly', 12)).toBe(true);
		expect(isLwfDeductionMonth('half-yearly', 4)).toBe(false);
		expect(isLwfDeductionMonth('annual', 12)).toBe(true);
		expect(isLwfDeductionMonth('annual', 11)).toBe(false);
	});

	it('deducts monthly Haryana LWF of 34 in any month', () => {
		// Haryana has no bench professional-tax config; bench LWF tests run
		// with professional tax disabled.
		const result = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					company: { ...ALL_ENABLED, professionalTaxEnabled: false },
				}),
				{ employmentState: 'Haryana' }
			)
		);
		expect(
			result.deductions
				.find((d) => d.component === 'Labour Welfare Fund')
				?.amount.toString()
		).toBe('34');
		expect(result.lwf.status).toBe('applied');
		if (result.lwf.status === 'applied') {
			// Employer share is register evidence only; never a slip line.
			expect(result.lwf.employerAmount.toString()).toBe('68');
			expect(result.lwf.totalAmount.toString()).toBe('102');
		}
		expect(
			result.employerContributions.some(
				(d) => d.component === 'Labour Welfare Fund'
			)
		).toBe(false);
	});

	it('deducts half-yearly Maharashtra LWF only in June and December', () => {
		const june = calculateIndiaPayrollContributions(
			baseInput({ period: { startDate: '2026-06-01', endDate: '2026-06-30' } })
		);
		expect(
			june.deductions
				.find((d) => d.component === 'Labour Welfare Fund')
				?.amount.toString()
		).toBe('25');
		const april = calculateIndiaPayrollContributions(baseInput());
		expect(april.lwf.status).toBe('non-deduction-month');
		expect(
			april.deductions.some((d) => d.component === 'Labour Welfare Fund')
		).toBe(false);
	});

	it('deducts annual Karnataka LWF only in December', () => {
		const december = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-12-01', endDate: '2026-12-31' },
				}),
				{ employmentState: 'Karnataka' }
			)
		);
		expect(
			december.deductions
				.find((d) => d.component === 'Labour Welfare Fund')
				?.amount.toString()
		).toBe('50');
		const november = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					period: { startDate: '2026-11-01', endDate: '2026-11-30' },
				}),
				{ employmentState: 'Karnataka' }
			)
		);
		expect(november.lwf.status).toBe('non-deduction-month');
	});

	it('honours exemption, disabled company settings and no-LWF states', () => {
		const exempted = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					company: { ...ALL_ENABLED, professionalTaxEnabled: false },
				}),
				{ employmentState: 'Haryana', lwfExempted: true }
			)
		);
		expect(exempted.lwf.status).toBe('exempted');

		const disabled = calculateIndiaPayrollContributions(
			baseInput({
				company: { ...ALL_ENABLED, lwfEnabled: false },
			})
		);
		expect(disabled.lwf.status).toBe('company-disabled');

		const noState = calculateIndiaPayrollContributions(
			withEmployee(
				baseInput({
					company: { ...ALL_ENABLED, professionalTaxEnabled: false },
				}),
				{ employmentState: 'Uttar Pradesh' }
			)
		);
		expect(noState.lwf.status).toBe('no-lwf-state');
	});

	it('throws when LWF is enabled without an employment state', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { employmentState: undefined })
			)
		).toThrow(/employment state.*required/i);
	});
});

describe('combined calculator-facing result', () => {
	it('orders deductions and employer lines as the bench hooks do', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [earning('Basic Salary', '15000'), earning('HRA', '10000')],
				grossPay: '25000',
			})
		);
		// Bench deduction hook order: PT, ESI, LWF, EPF. Employer sources: ESI, then EPF.
		expect(
			result.deductions.map((d) => [d.component, d.amount.toString()])
		).toEqual([
			['Professional Tax', '200'],
			['Employee State Insurance', '112.5'],
			['Provident Fund', '1800'],
		]);
		expect(
			result.employerContributions.map((d) => [
				d.component,
				d.amount.toString(),
			])
		).toEqual([
			['Employer State Insurance', '487.5'],
			['Employer Provident Fund', '550'],
			['Employer Pension Scheme', '1250'],
			['Employees Deposit Linked Insurance', '75'],
			['EPF Admin Charges', '75'],
		]);
	});

	it('accepts Decimal amounts from the component calculator', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({
				earnings: [
					{
						name: 'Basic Salary',
						amount: R('15000'),
						defaultAmount: R('15000'),
					},
				],
				grossPay: R('15000'),
			})
		);
		expect(
			result.deductions
				.find((d) => d.component === 'Provident Fund')
				?.amount.toString()
		).toBe('1800');
	});

	it('disables every statute for a company outside multi-company settings', () => {
		const result = calculateIndiaPayrollContributions(
			baseInput({
				company: {
					...ALL_ENABLED,
					multiCompanyEnabled: true,
					companyConfigured: false,
				},
			})
		);
		expect(result.deductions).toEqual([]);
		expect(result.employerContributions).toEqual([]);
		expect(result.epf.status).toBe('company-disabled');
		expect(result.esi.status).toBe('company-disabled');
		expect(result.professionalTax.status).toBe('company-disabled');
		expect(result.lwf.status).toBe('company-disabled');
	});
});

describe('employer contribution registry (slip and CTC wage fields)', () => {
	const employerConfig = {
		epfEnabled: true,
		esicEnabled: true,
		epfApplicable: true,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		startDate: '2026-04-01',
		endDate: '2026-04-30',
	} as const;
	const lopEarnings = [
		earning('Basic Salary', '10000', '20000'),
		earning('HRA', '5000', '5000'),
	];

	it('levies slip employer contributions on paid wages', () => {
		const amounts = computeEmployerContributions(lopEarnings, employerConfig);
		expect(amounts['Employer State Insurance']?.toString()).toBe('325');
		expect(amounts['Employer Provident Fund']?.toString()).toBe('367');
		expect(amounts['Employer Pension Scheme']?.toString()).toBe('833');
		expect(amounts['Employees Deposit Linked Insurance']?.toString()).toBe(
			'50'
		);
		expect(amounts['EPF Admin Charges']?.toString()).toBe('50');
	});

	it('levies CTC employer contributions on full-cycle wages', () => {
		const amounts = computeEmployerContributions(lopEarnings, {
			...employerConfig,
			wageField: 'defaultAmount',
		});
		// Full-cycle wage 20000 is within the ESI ceiling.
		expect(amounts['Employer State Insurance']?.toString()).toBe('650');
		// PF wage 20000 caps at 15000; EPS wage exceeds the ceiling, so EPS is 0.
		expect(amounts['Employer Pension Scheme']?.toString()).toBe('0');
		expect(amounts['Employer Provident Fund']?.toString()).toBe('1800');
		expect(amounts['Employees Deposit Linked Insurance']?.toString()).toBe(
			'75'
		);
		expect(amounts['EPF Admin Charges']?.toString()).toBe('75');
	});

	it('omits EPF employer keys entirely when EPF does not apply', () => {
		const amounts = computeEmployerContributions(lopEarnings, {
			...employerConfig,
			epfApplicable: false,
		});
		expect(Object.keys(amounts)).toEqual(['Employer State Insurance']);
	});

	it('zeroes employer ESI (not omits it) when ESIC is disabled', () => {
		const amounts = computeEmployerContributions(lopEarnings, {
			...employerConfig,
			esicEnabled: false,
		});
		expect(amounts['Employer State Insurance']?.toString()).toBe('0');
	});

	it('judges employer ESI coverage on the full-cycle wage', () => {
		const amounts = computeEmployerContributions(
			[earning('Basic Salary', '10000', '22000')],
			employerConfig
		);
		expect(amounts['Employer State Insurance']?.toString()).toBe('0');
	});
});

describe('unresolved or unsupported inputs fail explicitly', () => {
	it('rejects an inverted or invalid period', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({
					period: { startDate: '2026-04-30', endDate: '2026-04-01' },
				})
			)
		).toThrow(/period/);
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({
					period: { startDate: '2026-02-30', endDate: '2026-03-01' },
				})
			)
		).toThrow(/start date/);
	});

	it('rejects unresolved multi-company configuration', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({ company: { ...ALL_ENABLED, multiCompanyEnabled: true } })
			)
		).toThrow(/companyConfigured|multi-company/i);
	});

	it('rejects negative or malformed money inputs', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({ earnings: [earning('Basic Salary', '-1')] })
			)
		).toThrow(/negative/);
		expect(() =>
			calculateIndiaPayrollContributions(
				baseInput({ earnings: [earning('Basic Salary', 'abc')] })
			)
		).toThrow(/Basic Salary/);
		expect(() =>
			calculateIndiaPayrollContributions(baseInput({ grossPay: '-5' }))
		).toThrow(/negative/);
	});

	it('rejects an Amount-mode VPF election without payment-day evidence', () => {
		expect(() =>
			calculateIndiaPayrollContributions(
				withEmployee(baseInput(), { vpf: { kind: 'amount', amount: '2000' } })
			)
		).toThrow(/payment days/i);
	});

	it('rejects non-boolean eligibility flags from untyped callers', () => {
		const input = baseInput();
		(input.employee as { epfApplicable: unknown }).epfApplicable = 'yes';
		expect(() => calculateIndiaPayrollContributions(input)).toThrow(
			/epfApplicable/
		);
	});
});
