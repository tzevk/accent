import { describe, expect, it } from 'vitest';
import casesFixture from './cases.json';
import { comparePayrollOutcome, type PayrollOutcome } from './comparison';
import expectedFixture from './expected.json';

const output: PayrollOutcome = {
	slip: {
		earnings: [
			{ component: 'Basic', amount: '60.50' },
			{ component: 'Fixed', amount: '39.50' },
		],
		deductions: [{ component: 'Employee PF', amount: '12' }],
		employerContributions: [{ component: 'Employer PF', amount: '12' }],
		workingDays: '31',
		paymentDays: '31',
		leaveWithoutPay: '0',
		workingHours: '0',
		gross: '100.00',
		totalDeductions: '12',
		net: '88',
		roundedNet: '88',
		annualAssignmentCtc: '1344',
	},
	ecr: {
		filename: 'ECR_Reference.txt',
		row_count: 1,
		content: '1#~#TEST#~#100#~#100#~#0#~#100#~#12#~#0#~#12#~#0#~#0',
	},
};

describe('payroll reference comparison', () => {
	it('compares exact decimal values regardless of insignificant zeros', () => {
		expect(
			comparePayrollOutcome(output, {
				...output,
				slip: { ...output.slip, gross: '100' },
			})
		).toEqual([]);
	});

	it('finds component, rounding and file discrepancies even when gross and net match', () => {
		expect(
			comparePayrollOutcome(output, {
				slip: {
					...output.slip,
					earnings: [...output.slip.earnings].reverse(),
					employerContributions: [],
					roundedNet: '89',
				},
				ecr: { ...output.ecr, content: '' },
			}).map((difference) => difference.path)
		).toEqual([
			'slip.roundedNet',
			'slip.earnings[0].component',
			'slip.earnings[0].amount',
			'slip.earnings[1].component',
			'slip.earnings[1].amount',
			'slip.employerContributions[0]',
			'ecr.content',
		]);
	});

	it('ignores regional row order in deductions and employer contributions, but not earnings', () => {
		const reordered: PayrollOutcome = {
			...output,
			slip: {
				...output.slip,
				deductions: [
					{ component: 'Professional Tax', amount: '5' },
					{ component: 'Employee PF', amount: '12' },
				],
				employerContributions: [
					{ component: 'Employer PF', amount: '12' },
					{ component: 'Employer ESI', amount: '3' },
				],
			},
		};
		const reference: PayrollOutcome = {
			...reordered,
			slip: {
				...reordered.slip,
				deductions: [...reordered.slip.deductions].reverse(),
				employerContributions: [
					...reordered.slip.employerContributions,
				].reverse(),
			},
		};
		expect(comparePayrollOutcome(reference, reordered)).toEqual([]);
	});

	it('reports omitted ECR evidence instead of ignoring missing files', () => {
		expect(comparePayrollOutcome(output, { slip: output.slip })).toEqual([
			{ path: 'ecr', expected: output.ecr, actual: undefined },
		]);
	});

	it('rejects float or formatted amount inputs at the comparison boundary', () => {
		expect(() =>
			comparePayrollOutcome(output, {
				...output,
				slip: { ...output.slip, gross: 100 },
			})
		).toThrow();
		expect(() =>
			comparePayrollOutcome(output, {
				...output,
				slip: { ...output.slip, gross: '₹100.00' },
			})
		).toThrow();
	});
});

// Hand-derived from the pinned sources in README.md. These anchors fail if a
// rerun of capture.sh drifts, instead of blessing whatever it prints today.
describe('captured upstream fixture (expected.json)', () => {
	const outcomes = expectedFixture.outcomes as Record<string, PayrollOutcome>;

	it('covers every non-blocker case with the settings it was captured under', () => {
		expect(expectedFixture.provenance).toBe('captured-frappe');
		expect(expectedFixture.settings).toEqual(casesFixture.settings);
		for (const testCase of casesFixture.cases) {
			if (testCase.kind === 'accent-blocker') {
				expect(outcomes).not.toHaveProperty(testCase.id);
			} else {
				expect(outcomes).toHaveProperty(testCase.id);
				expect(
					comparePayrollOutcome(outcomes[testCase.id], outcomes[testCase.id])
				).toEqual([]);
			}
		}
	});

	it('matches the partial month: fixed unprorated, prorated 14/26, bonus skipped on LWP', () => {
		const handDerived: PayrollOutcome = {
			slip: {
				earnings: [
					{ component: 'Reference Basic Pay', amount: '14000' },
					{ component: 'Reference Fixed', amount: '1100.25' },
					{ component: 'Reference Prorated', amount: '538.64' },
				],
				deductions: [
					{ component: 'Reference Gross Dependency', amount: '350' },
				],
				employerContributions: [],
				workingDays: '26',
				paymentDays: '14',
				leaveWithoutPay: '1',
				workingHours: '0',
				gross: '15638.89',
				totalDeductions: '350',
				net: '15288.89',
				roundedNet: '15289',
				annualAssignmentCtc: '343206.96',
			},
		};
		expect(
			comparePayrollOutcome(
				handDerived,
				outcomes['partial-with-fixed-prorated-and-lwp']
			)
		).toEqual([]);
	});

	it('matches hourly rounding: 123.45 x 7.5 = 925.875 -> 925.88, rounded net 926', () => {
		const handDerived: PayrollOutcome = {
			slip: {
				earnings: [{ component: 'Reference Hourly Wages', amount: '925.88' }],
				deductions: [],
				employerContributions: [],
				workingDays: '26',
				paymentDays: '26',
				leaveWithoutPay: '0',
				workingHours: '7.5',
				gross: '925.88',
				totalDeductions: '0',
				net: '925.88',
				roundedNet: '926',
				annualAssignmentCtc: '0',
			},
		};
		expect(
			comparePayrollOutcome(handDerived, outcomes['hourly-nonzero'])
		).toEqual([]);
	});

	it('matches September 2026 EPF transition: wage capped per ceiling, day-weighted', () => {
		// cap_pf_wage(21001, [(15000, 16/30), (25000, 14/30)]) = 17800.47.
		// EPS wage counts only the revised-ceiling days: 21001 x 14/30 = 9800.47.
		const handDerived: PayrollOutcome = {
			slip: {
				earnings: [{ component: 'Reference Basic Pay', amount: '21001' }],
				deductions: [{ component: 'Provident Fund', amount: '2136' }],
				employerContributions: [
					{ component: 'Employer Provident Fund', amount: '1320' },
					{ component: 'EPF Admin Charges', amount: '89' },
					{ component: 'Employer Pension Scheme', amount: '816' },
					{ component: 'Employees Deposit Linked Insurance', amount: '89' },
				],
				workingDays: '26',
				paymentDays: '26',
				leaveWithoutPay: '0',
				workingHours: '0',
				gross: '21001',
				totalDeductions: '2136',
				net: '18865',
				roundedNet: '18865',
				annualAssignmentCtc: '275412',
			},
			ecr: {
				filename: 'ECR_Reference_501_Payroll_September_2026.txt',
				row_count: 1,
				content:
					'000000000007#~#REFERENCE CASE 07#~#21001#~#17800#~#9800#~#17800#~#2136#~#816#~#1320#~#0#~#0',
			},
		};
		expect(
			comparePayrollOutcome(
				handDerived,
				outcomes['statutory-esi-above-ceiling']
			)
		).toEqual([]);
	});

	it('matches the revised ceiling and Karnataka PT at 25000 in October', () => {
		const handDerived: PayrollOutcome = {
			slip: {
				earnings: [{ component: 'Reference Basic Pay', amount: '25000' }],
				deductions: [
					{ component: 'Provident Fund', amount: '3000' },
					{ component: 'Professional Tax', amount: '200' },
				],
				employerContributions: [
					{ component: 'Employer Pension Scheme', amount: '2083' },
					{ component: 'Employees Deposit Linked Insurance', amount: '125' },
					{ component: 'EPF Admin Charges', amount: '125' },
					{ component: 'Employer Provident Fund', amount: '917' },
				],
				workingDays: '31',
				paymentDays: '31',
				leaveWithoutPay: '0',
				workingHours: '0',
				gross: '25000',
				totalDeductions: '3200',
				net: '21800',
				roundedNet: '21800',
				annualAssignmentCtc: '323400',
			},
			ecr: {
				filename: 'ECR_Reference_501_Payroll_October_2026.txt',
				row_count: 1,
				content:
					'000000000008#~#REFERENCE CASE 08#~#25000#~#25000#~#25000#~#25000#~#3000#~#2083#~#917#~#0#~#0',
			},
		};
		expect(
			comparePayrollOutcome(
				handDerived,
				outcomes['statutory-epf-revised-pt-at-threshold']
			)
		).toEqual([]);
	});

	it('matches midyear tax: (200720 projected tax - 62000 opening) / 6 periods = 23120', () => {
		// Projected taxable: 960000 opening + 180000 current + 5 x 180000 future.
		// Less 75000 standard exemption: slab tax 193000 plus 4% cess = 200720.
		const handDerived: PayrollOutcome = {
			slip: {
				earnings: [
					{ component: 'Reference Taxable Earnings', amount: '180000' },
				],
				deductions: [{ component: 'Reference Income Tax', amount: '23120' }],
				employerContributions: [],
				workingDays: '31',
				paymentDays: '31',
				leaveWithoutPay: '0',
				workingHours: '0',
				gross: '180000',
				totalDeductions: '23120',
				net: '156880',
				roundedNet: '156880',
				annualAssignmentCtc: '2160000',
			},
		};
		expect(
			comparePayrollOutcome(
				handDerived,
				outcomes['midyear-tax-reviewed-opening']
			)
		).toEqual([]);
	});
});
