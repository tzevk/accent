import { describe, expect, it } from 'vitest';

import {
	calculateFrappeIndia,
	type FrappeIndiaConfig,
	type FrappeIndiaEarningRow,
	type FrappeIndiaInput,
} from '@/lib/payroll-frappe-india';

/**
 * Worked examples from the upstream India Payroll test suites (HRMS 5853ecb,
 * India Payroll 6af2054), restated with hardcoded expected amounts. Absent
 * rows read as zero, as upstream slip assertions do.
 */

const DEFAULT_CONFIG: FrappeIndiaConfig = {
	enableEpf: true,
	enableEsic: true,
	enableProfessionalTax: true,
	enableLwf: true,
	epfApplicable: true,
};

function earning(
	name: string,
	amount: number,
	defaultAmount = amount,
	extra: Partial<FrappeIndiaEarningRow> = {}
): FrappeIndiaEarningRow {
	return { name, amount, defaultAmount, ...extra };
}

function basic(amount: number, defaultAmount = amount): FrappeIndiaEarningRow {
	return earning('Basic Salary', amount, defaultAmount);
}

interface CalcOverrides {
	startDate?: string;
	endDate?: string;
	dateOfJoining?: string;
	relievingDate?: string;
	grossPay?: number;
	earnings?: FrappeIndiaEarningRow[];
	paymentDays?: number;
	totalWorkingDays?: number;
	priorPeriodGrossPay?: number;
	priorPeriodProfessionalTaxDeducted?: number;
	config?: FrappeIndiaConfig;
}

function calc(overrides: CalcOverrides = {}) {
	const input: FrappeIndiaInput = {
		startDate: overrides.startDate ?? '2026-04-01',
		endDate: overrides.endDate ?? '2026-04-30',
		dateOfJoining: overrides.dateOfJoining,
		relievingDate: overrides.relievingDate,
		grossPay: overrides.grossPay ?? 15_000,
		earnings: overrides.earnings ?? [basic(15_000)],
		paymentDays: overrides.paymentDays,
		totalWorkingDays: overrides.totalWorkingDays,
		priorPeriodGrossPay: overrides.priorPeriodGrossPay,
		priorPeriodProfessionalTaxDeducted:
			overrides.priorPeriodProfessionalTaxDeducted,
		config: { ...DEFAULT_CONFIG, ...overrides.config },
	};
	return calculateFrappeIndia(input);
}

function amountOf(
	rows: { name: string; amount: number }[],
	name: string
): number {
	return rows.find((row) => row.name === name)?.amount ?? 0;
}

const PF = 'Provident Fund';
const VPF = 'Voluntary Provident Fund';
const ER_PF = 'Employer Provident Fund';
const EPS = 'Employer Pension Scheme';
const EDLI = 'Employees Deposit Linked Insurance';
const ADMIN = 'EPF Admin Charges';
const ESI_EE = 'Employee State Insurance';
const ESI_ER = 'Employer State Insurance';
const PT = 'Professional Tax';
const LWF = 'Labour Welfare Fund';

describe('EPF employee and employer shares', () => {
	it('deducts 12% at the pre-revision ceiling, split 1250 EPS / 550 EPF', () => {
		const result = calc();
		expect(amountOf(result.deductions, PF)).toBe(1800);
		expect(amountOf(result.employerContributions, EPS)).toBe(1250);
		expect(amountOf(result.employerContributions, ER_PF)).toBe(550);
		expect(amountOf(result.employerContributions, EDLI)).toBe(75);
		expect(amountOf(result.employerContributions, ADMIN)).toBe(75);
		expect(result.evidence.pfWageCeiling).toBe(15000);
		expect(result.evidence.pfWageCapped).toBe(15000);
		expect(result.evidence.epsWage).toBe(15000);
	});

	it('caps above the ceiling unless contribute-on-actual is elected', () => {
		const capped = calc({ grossPay: 25_000, earnings: [basic(25_000)] });
		expect(amountOf(capped.deductions, PF)).toBe(1800);

		const actual = calc({
			grossPay: 25_000,
			earnings: [basic(25_000)],
			config: { contributeOnActualPfWage: true },
		});
		expect(amountOf(actual.deductions, PF)).toBe(3000);
	});

	it('uses the revised ₹25,000 ceiling from October 2026', () => {
		const atCeiling = calc({
			startDate: '2026-10-01',
			endDate: '2026-10-31',
			grossPay: 25_000,
			earnings: [basic(25_000)],
		});
		expect(amountOf(atCeiling.deductions, PF)).toBe(3000);
		expect(atCeiling.evidence.pfWageCeiling).toBe(25000);

		const above = calc({
			startDate: '2026-10-01',
			endDate: '2026-10-31',
			grossPay: 40_000,
			earnings: [basic(40_000)],
		});
		expect(amountOf(above.deductions, PF)).toBe(3000);
	});

	it('weights September 2026 across the 17 Sept revision boundary', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			grossPay: 25_000,
			earnings: [basic(25_000)],
		});
		expect(result.evidence.pfWageCeiling).toBe(19666.67);
		expect(result.evidence.pfWageCapped).toBe(19666.67);
		expect(amountOf(result.deductions, PF)).toBe(2360);
	});

	it('caps a wage between the ceilings under each ceiling separately', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			grossPay: 20_000,
			earnings: [basic(20_000)],
		});
		expect(result.evidence.pfWageCapped).toBe(17333.33);
		expect(amountOf(result.deductions, PF)).toBe(2080);
		expect(result.evidence.epsWage).toBe(9333.33);
		expect(amountOf(result.employerContributions, EPS)).toBe(777);
		expect(amountOf(result.employerContributions, ER_PF)).toBe(1303);
		expect(result.evidence.edliWage).toBe(17333.33);
	});

	it('weights the ceiling by days in service after relief on 20 Sept', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			relievingDate: '2026-09-20',
			grossPay: 25_000,
			earnings: [basic(25_000)],
		});
		expect(result.evidence.pfWageCeiling).toBe(17000);
		expect(amountOf(result.deductions, PF)).toBe(2040);
	});

	it('keeps the previous ceiling whole when relieved before the revision', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			relievingDate: '2026-09-10',
			grossPay: 25_000,
			earnings: [basic(25_000)],
		});
		expect(amountOf(result.deductions, PF)).toBe(1800);
	});

	it('never gives a mid-period joiner a larger revised share', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			dateOfJoining: '2026-09-07',
			grossPay: 20_000,
			earnings: [basic(20_000)],
		});
		expect(result.evidence.pfWageCapped).toBe(17333.33);
		expect(amountOf(result.deductions, PF)).toBe(2080);
	});

	it('weights joining and relief inside one short service window', () => {
		const result = calc({
			startDate: '2026-09-01',
			endDate: '2026-09-30',
			dateOfJoining: '2026-09-05',
			relievingDate: '2026-09-20',
			grossPay: 25_000,
			earnings: [basic(25_000)],
		});
		expect(result.evidence.pfWageCeiling).toBe(17500);
		expect(amountOf(result.deductions, PF)).toBe(2100);
	});

	it('keeps EPS for a member above the ceiling, rounds 2082.50 up to 2083', () => {
		const result = calc({
			startDate: '2026-10-01',
			endDate: '2026-10-31',
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: { epsMember: true },
		});
		expect(amountOf(result.deductions, PF)).toBe(3000);
		expect(amountOf(result.employerContributions, EPS)).toBe(2083);
		expect(amountOf(result.employerContributions, ER_PF)).toBe(917);
	});

	it('stops EPS at 58 and sends the whole employer 12% to EPF', () => {
		const after58 = calc({
			grossPay: 15_000,
			config: { epsMember: true, dateOfBirth: '1967-01-15' },
		});
		expect(amountOf(after58.employerContributions, EPS)).toBe(0);
		expect(amountOf(after58.employerContributions, ER_PF)).toBe(1800);

		const turns58MidJune = calc({
			startDate: '2026-06-01',
			endDate: '2026-06-30',
			grossPay: 15_000,
			config: { dateOfBirth: '1968-06-16' },
		});
		expect(turns58MidJune.evidence.epsWage).toBe(7500);
		expect(amountOf(turns58MidJune.employerContributions, EPS)).toBe(625);

		const turns58OnFirst = calc({
			startDate: '2026-06-01',
			endDate: '2026-06-30',
			grossPay: 15_000,
			config: { dateOfBirth: '1968-06-01' },
		});
		expect(turns58OnFirst.evidence.epsWage).toBe(0);
		expect(amountOf(turns58OnFirst.employerContributions, ER_PF)).toBe(1800);
	});

	it('counts only Basic, DA and Retaining Allowance in PF wage', () => {
		const result = calc({
			grossPay: 43_600,
			earnings: [
				earning('Basic Salary', 20_000),
				earning('Dearness Allowance', 4_000),
				earning('Retaining Allowance', 1_000),
				earning('House Rent Allowance', 8_000),
				earning('Conveyance Allowance', 1_600),
				earning('Special Allowance', 9_000),
				earning('Basic Arrear', 5_000, 5_000, {
					additionalSalary: 'ADSAL-0001',
				}),
			],
		});
		expect(result.evidence.pfWagePaid).toBe(25000);
		expect(result.evidence.pfWageFullCycle).toBe(25000);
	});

	it('levies PF on the paid wage under LOP, not the full-cycle wage', () => {
		const result = calc({
			grossPay: 12_000,
			earnings: [
				earning('Basic Salary', 10_000, 20_000),
				earning('Dearness Allowance', 2_000, 4_000),
			],
		});
		expect(result.evidence.pfWagePaid).toBe(12000);
		expect(result.evidence.pfWageFullCycle).toBe(24000);
		expect(amountOf(result.deductions, PF)).toBe(1440);
	});

	it('supports full-cycle employer wages for a CTC-style evaluation', () => {
		const result = calc({
			grossPay: 12_000,
			earnings: [earning('Basic Salary', 10_000, 20_000)],
			config: { employerWageBasis: 'fullCycle' },
		});
		expect(amountOf(result.deductions, PF)).toBe(1200);
		expect(result.evidence.employerPfWage).toBe(20000);
		expect(result.evidence.employerPfWageCapped).toBe(15000);
		expect(amountOf(result.employerContributions, EPS)).toBe(0);
		expect(amountOf(result.employerContributions, ER_PF)).toBe(1800);
	});

	it('adds Percentage-mode VPF on the EPF base', () => {
		const result = calc({
			config: { vpfMode: 'Percentage', vpfPercentage: 5 },
		});
		expect(amountOf(result.deductions, PF)).toBe(1800);
		expect(amountOf(result.deductions, VPF)).toBe(750);
	});

	it('adds Amount-mode VPF fixed, and prorated by payment days under LOP', () => {
		const fixed = calc({
			config: { vpfMode: 'Amount', vpfAmount: 2000, vpfPercentage: 5 },
		});
		expect(amountOf(fixed.deductions, VPF)).toBe(2000);

		const prorated = calc({
			paymentDays: 25,
			totalWorkingDays: 30,
			config: { vpfMode: 'Amount', vpfAmount: 3000 },
		});
		expect(amountOf(prorated.deductions, VPF)).toBe(2500);
	});

	it('suppresses every EPF row when not applicable or EPF is disabled', () => {
		const notApplicable = calc({ config: { epfApplicable: false } });
		expect(amountOf(notApplicable.deductions, PF)).toBe(0);
		expect(amountOf(notApplicable.deductions, VPF)).toBe(0);
		expect(amountOf(notApplicable.employerContributions, EPS)).toBe(0);
		expect(amountOf(notApplicable.employerContributions, ER_PF)).toBe(0);

		const disabled = calc({ config: { enableEpf: false } });
		expect(amountOf(disabled.deductions, PF)).toBe(0);
		expect(amountOf(disabled.employerContributions, EDLI)).toBe(0);
	});
});

describe('ESIC paid versus full-cycle wages', () => {
	it('splits 0.75% / 3.25% below the ceiling', () => {
		const result = calc();
		expect(amountOf(result.deductions, ESI_EE)).toBe(112.5);
		expect(amountOf(result.employerContributions, ESI_ER)).toBe(487.5);
		expect(result.evidence.esiCeiling).toBe(21000);
		expect(result.evidence.esiCovered).toBe(1);
	});

	it('covers an employee at the exact ceiling, none above it', () => {
		const atCeiling = calc({ grossPay: 21_000, earnings: [basic(21_000)] });
		expect(amountOf(atCeiling.deductions, ESI_EE)).toBe(157.5);

		const above = calc({ grossPay: 25_000, earnings: [basic(25_000)] });
		expect(amountOf(above.deductions, ESI_EE)).toBe(0);
		expect(amountOf(above.employerContributions, ESI_ER)).toBe(0);
		expect(above.evidence.esiCovered).toBe(0);
	});

	it('uses the ₹25,000 ceiling for a person with disability', () => {
		const covered = calc({
			grossPay: 23_000,
			earnings: [basic(23_000)],
			config: { isPersonWithDisability: true },
		});
		expect(amountOf(covered.deductions, ESI_EE)).toBe(172.5);
		expect(covered.evidence.esiCeiling).toBe(25000);

		const above = calc({
			grossPay: 25_001,
			earnings: [basic(25_001)],
			config: { isPersonWithDisability: true },
		});
		expect(amountOf(above.deductions, ESI_EE)).toBe(0);
	});

	it('judges coverage on the full-cycle wage and levies on the paid wage', () => {
		const result = calc({
			grossPay: 10_000,
			earnings: [earning('Basic Salary', 10_000, 20_000)],
		});
		expect(amountOf(result.deductions, ESI_EE)).toBe(75);
		expect(amountOf(result.employerContributions, ESI_ER)).toBe(325);

		const fullCycle = calc({
			grossPay: 10_000,
			earnings: [earning('Basic Salary', 10_000, 20_000)],
			config: { employerWageBasis: 'fullCycle' },
		});
		expect(amountOf(fullCycle.deductions, ESI_EE)).toBe(75);
		expect(amountOf(fullCycle.employerContributions, ESI_ER)).toBe(650);
	});

	it('keeps a high earner out when LOP drops the paid wage below the ceiling', () => {
		const result = calc({
			grossPay: 11_000,
			earnings: [earning('Basic Salary', 11_000, 22_000)],
		});
		expect(result.evidence.esiWagePaid).toBe(11000);
		expect(result.evidence.esiWageFullCycle).toBe(22000);
		expect(result.evidence.esiCovered).toBe(0);
		expect(amountOf(result.deductions, ESI_EE)).toBe(0);
	});

	it('counts only wage heads, excluding Additional Salary and statistical rows', () => {
		const result = calc({
			grossPay: 25_000,
			earnings: [
				earning('Basic', 10_000, 12_000),
				earning('Dearness Allowance', 2_000, 2_400),
				earning('Retaining Allowance', 1_000, 1_200),
				earning('House Rent Allowance', 6_000),
				earning('Basic', 5_000, 5_000, { additionalSalary: 'HR-ADS-0001' }),
				earning('Basic', 900, 900, { statisticalComponent: true }),
			],
		});
		expect(result.evidence.esiWagePaid).toBe(13000);
		expect(result.evidence.esiWageFullCycle).toBe(15600);
		expect(amountOf(result.deductions, ESI_EE)).toBe(97.5);
	});

	it('ignores excludeFromTotal for ESI but not for PF wage', () => {
		const result = calc({
			grossPay: 15_000,
			earnings: [
				earning('Basic Salary', 10_000),
				earning('Basic Salary', 5_000, 5_000, { excludeFromTotal: true }),
			],
		});
		expect(result.evidence.esiWagePaid).toBe(10000);
		expect(result.evidence.pfWagePaid).toBe(15000);
	});

	it('levies on wage components even when gross pay crosses the ceiling', () => {
		const result = calc({
			grossPay: 25_000,
			earnings: [basic(15_000), earning('House Rent Allowance', 10_000)],
		});
		expect(amountOf(result.deductions, ESI_EE)).toBe(112.5);
	});

	it('adds no ESI when ESIC is disabled', () => {
		const result = calc({ config: { enableEsic: false } });
		expect(amountOf(result.deductions, ESI_EE)).toBe(0);
		expect(amountOf(result.employerContributions, ESI_ER)).toBe(0);
	});
});

describe('Professional Tax', () => {
	it('charges Maharashtra ₹200 in a normal month and ₹300 in February', () => {
		const april = calc({
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: { employmentState: 'Maharashtra', gender: 'Male' },
		});
		expect(amountOf(april.deductions, PT)).toBe(200);

		const february = calc({
			startDate: '2026-02-01',
			endDate: '2026-02-28',
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: { employmentState: 'Maharashtra', gender: 'Male' },
		});
		expect(amountOf(february.deductions, PT)).toBe(300);
	});

	it('exempts Maharashtra women up to ₹25,000, including in February', () => {
		for (const [startDate, endDate, grossPay, expected] of [
			['2026-01-01', '2026-01-31', 20_000, 0],
			['2026-01-01', '2026-01-31', 25_000, 0],
			['2026-01-01', '2026-01-31', 25_000.01, 200],
			['2026-02-01', '2026-02-28', 25_000, 0],
			['2026-02-01', '2026-02-28', 25_000.01, 300],
		] as const) {
			const result = calc({
				startDate,
				endDate,
				grossPay,
				earnings: [basic(grossPay)],
				config: { employmentState: 'Maharashtra', gender: 'Female' },
			});
			expect(amountOf(result.deductions, PT)).toBe(expected);
		}
	});

	it('attains a senior-citizen age on the day before the birthday', () => {
		// Period ends 30 April 2026: born 1 May attains the age that day.
		const exempt = calc({
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: {
				employmentState: 'Karnataka',
				gender: 'Male',
				dateOfBirth: '1966-05-01',
			},
		});
		expect(amountOf(exempt.deductions, PT)).toBe(0);

		const notYet = calc({
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: {
				employmentState: 'Karnataka',
				gender: 'Male',
				dateOfBirth: '1966-05-02',
			},
		});
		expect(amountOf(notYet.deductions, PT)).toBe(200);
	});

	it('applies the monthly slabs and dated revisions by state', () => {
		const cases: [string, string, string, number, number][] = [
			['Assam', '2026-04-01', '2026-04-30', 15_000, 0],
			['Assam', '2026-04-01', '2026-04-30', 15_001, 180],
			['Assam', '2026-04-01', '2026-04-30', 25_001, 208],
			['Gujarat', '2026-04-01', '2026-04-30', 11_999, 0],
			['Gujarat', '2026-04-01', '2026-04-30', 12_000, 200],
			['Jharkhand', '2026-04-01', '2026-04-30', 50_000, 150],
			['Jharkhand', '2027-03-01', '2027-03-31', 90_000, 212],
			['Karnataka', '2027-02-01', '2027-02-28', 25_000, 300],
			['Madhya Pradesh', '2027-03-01', '2027-03-31', 30_000, 174],
			['Odisha', '2026-03-01', '2026-03-31', 30_000, 300],
			['Odisha', '2026-04-01', '2026-04-30', 30_000, 0],
			['West Bengal', '2026-09-01', '2026-09-30', 20_000, 130],
			['West Bengal', '2026-10-01', '2026-10-31', 20_000, 0],
			['West Bengal', '2026-10-01', '2026-10-31', 20_001, 100],
			['West Bengal', '2026-10-01', '2026-10-31', 50_000, 140],
			['West Bengal', '2026-10-01', '2026-10-31', 120_000, 208],
		];
		for (const [state, startDate, endDate, grossPay, expected] of cases) {
			const result = calc({
				startDate,
				endDate,
				grossPay,
				earnings: [basic(grossPay)],
				config: { employmentState: state, gender: 'Male' },
			});
			expect(amountOf(result.deductions, PT)).toBe(expected);
		}
	});

	it('charges the full first-period slab for a half-yearly state', () => {
		const kerala = calc({
			grossPay: 78_000,
			earnings: [basic(78_000)],
			config: { employmentState: 'Kerala', gender: 'Male' },
		});
		expect(amountOf(kerala.deductions, PT)).toBe(750);
		expect(kerala.evidence.professionalTaxPeriodGross).toBe(78000);
	});

	it('deducts only the increment for periodic states, floored at zero', () => {
		const secondMonth = calc({
			startDate: '2026-05-01',
			endDate: '2026-05-31',
			grossPay: 78_000,
			earnings: [basic(78_000)],
			priorPeriodGrossPay: 78_000,
			priorPeriodProfessionalTaxDeducted: 750,
			config: { employmentState: 'Kerala', gender: 'Male' },
		});
		expect(secondMonth.evidence.professionalTaxPeriodGross).toBe(156000);
		expect(amountOf(secondMonth.deductions, PT)).toBe(500);

		const alreadyCovered = calc({
			startDate: '2026-05-01',
			endDate: '2026-05-31',
			grossPay: 1_000,
			earnings: [basic(1_000)],
			priorPeriodGrossPay: 78_000,
			priorPeriodProfessionalTaxDeducted: 1250,
			config: { employmentState: 'Kerala', gender: 'Male' },
		});
		expect(amountOf(alreadyCovered.deductions, PT)).toBe(0);
	});

	it('applies yearly slabs to cumulative fiscal-year gross', () => {
		const crossing = calc({
			grossPay: 1,
			earnings: [basic(1)],
			priorPeriodGrossPay: 300_000,
			priorPeriodProfessionalTaxDeducted: 0,
			config: { employmentState: 'Bihar', gender: 'Male' },
		});
		expect(amountOf(crossing.deductions, PT)).toBe(1000);
	});

	it('adds no PT when disabled or the state has no PT rules', () => {
		const disabled = calc({
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: {
				employmentState: 'Maharashtra',
				gender: 'Male',
				enableProfessionalTax: false,
			},
		});
		expect(amountOf(disabled.deductions, PT)).toBe(0);

		const noRules = calc({
			grossPay: 30_000,
			earnings: [basic(30_000)],
			config: { employmentState: 'Goa', gender: 'Male' },
		});
		expect(amountOf(noRules.deductions, PT)).toBe(0);
	});
});

describe('Labour Welfare Fund', () => {
	it('deducts Maharashtra LWF only in June and December', () => {
		const june = calc({
			startDate: '2026-06-01',
			endDate: '2026-06-30',
			config: { employmentState: 'Maharashtra' },
		});
		expect(amountOf(june.deductions, LWF)).toBe(25);
		expect(june.evidence.lwfEmployeeAmount).toBe(25);
		expect(june.evidence.lwfEmployerAmount).toBe(75);
		expect(amountOf(june.employerContributions, LWF)).toBe(0);

		const july = calc({
			startDate: '2026-07-01',
			endDate: '2026-07-31',
			config: { employmentState: 'Maharashtra' },
		});
		expect(amountOf(july.deductions, LWF)).toBe(0);
	});

	it('deducts monthly-state LWF every month', () => {
		const april = calc({ config: { employmentState: 'Haryana' } });
		expect(amountOf(april.deductions, LWF)).toBe(34);
		expect(april.evidence.lwfEmployerAmount).toBe(68);
	});

	it('deducts annual-state LWF only in December', () => {
		const december = calc({
			startDate: '2026-12-01',
			endDate: '2026-12-31',
			config: { employmentState: 'Karnataka' },
		});
		expect(amountOf(december.deductions, LWF)).toBe(50);

		const june = calc({
			startDate: '2026-06-01',
			endDate: '2026-06-30',
			config: { employmentState: 'Karnataka' },
		});
		expect(amountOf(june.deductions, LWF)).toBe(0);
	});

	it('keeps paise amounts for Delhi half-yearly LWF', () => {
		const june = calc({
			startDate: '2026-06-01',
			endDate: '2026-06-30',
			config: { employmentState: 'Delhi' },
		});
		expect(amountOf(june.deductions, LWF)).toBe(0.75);
		expect(june.evidence.lwfEmployerAmount).toBe(2.25);
	});

	it('honours the exemption flag, the master switch and states without LWF', () => {
		const june = { startDate: '2026-06-01', endDate: '2026-06-30' } as const;
		const exempted = calc({
			...june,
			config: { employmentState: 'Maharashtra', lwfExempted: true },
		});
		expect(amountOf(exempted.deductions, LWF)).toBe(0);

		const disabled = calc({
			...june,
			config: { employmentState: 'Maharashtra', enableLwf: false },
		});
		expect(amountOf(disabled.deductions, LWF)).toBe(0);

		const noLwfState = calc({
			...june,
			config: { employmentState: 'Bihar' },
		});
		expect(amountOf(noLwfState.deductions, LWF)).toBe(0);
	});
});
