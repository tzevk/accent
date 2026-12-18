import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { calculateFrappeIndia } from '@/lib/payroll-frappe-india';
import { priceFrappePayroll, type FrappePricingInput } from './frappe-price';

type PayCase = {
	name: string;
	workingDays: number;
	payableDays: number;
	salary?: number;
	rate?: number;
	selectedHours?: number[];
	joining?: string;
	relieving?: string;
	prorate?: boolean;
	deductions?: number;
};
const pay: PayCase[] = [];
for (const workingDays of [24, 25.5, 26, 28]) {
	for (const missingDays of [0, 0.5, 1, 10, workingDays]) {
		const payableDays = workingDays - missingDays;
		for (const salary of [0, 123.45, 30000, 45001.02]) {
			pay.push({ name: 'monthly', workingDays, payableDays, salary });
		}
		pay.push({
			name: 'monthly fixed',
			workingDays,
			payableDays,
			salary: 30000,
			prorate: false,
		});
		pay.push({
			name: 'joiner',
			workingDays,
			payableDays,
			salary: 23100.25,
			joining: '2026-02-15',
		});
		pay.push({
			name: 'leaver',
			workingDays,
			payableDays,
			salary: 23100.25,
			relieving: '2026-02-15',
		});
		for (const selectedHours of [[0], [2], [7.5], [1.25, 4.5]]) {
			pay.push({
				name: 'timesheet',
				workingDays,
				payableDays,
				rate: 500,
				selectedHours,
				prorate: true,
			});
			pay.push({
				name: 'timesheet joiner',
				workingDays,
				payableDays,
				rate: 130.52,
				selectedHours,
				joining: '2026-02-15',
				prorate: true,
			});
		}
	}
}
pay.push({
	name: 'negative net before submission',
	workingDays: 26,
	payableDays: 26,
	salary: 1000,
	deductions: 1100,
});

const statutory = [
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 10000,
		components: { Basic: [6000, 6000], HRA: [4000, 4000] },
	},
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 15000,
		components: { Basic: [15000, 15000] },
	},
	{
		start: '2026-09-01',
		end: '2026-09-30',
		gross: 20000,
		components: { Basic: [20000, 20000] },
	},
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 25000,
		components: { Basic: [15000, 15000], HRA: [10000, 10000] },
	},
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 13000,
		components: { Basic: [13000, 26000] },
	},
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 7500,
		components: { Basic: [7500, 7500] },
	},
	{
		start: '2026-01-01',
		end: '2026-01-31',
		gross: 20000,
		gender: 'Female',
		components: { Basic: [20000, 20000] },
	},
	{
		start: '2026-02-01',
		end: '2026-02-28',
		gross: 30000,
		components: { Basic: [30000, 30000] },
	},
	{
		start: '2026-06-01',
		end: '2026-06-30',
		gross: 30000,
		components: { Basic: [30000, 30000] },
	},
	{
		start: '2026-12-01',
		end: '2026-12-31',
		gross: 26000,
		state: 'Karnataka',
		disabled: true,
		components: { Basic: [25000, 25000] },
	},
];

const oracleEnabled = process.env.ACCENT_FRAPPE_SOURCE_TEST === '1';
const upstream: Array<Record<string, number | string | null>> = oracleEnabled
	? execFileSync(
			'python',
			[
				fileURLToPath(
					new URL(
						'../../../scripts/payroll/frappe-source-oracle.py',
						import.meta.url
					)
				),
				fileURLToPath(
					new URL(
						'../../../../frappe-review/hrms/hrms/payroll/doctype/salary_slip/salary_slip.py',
						import.meta.url
					)
				),
				fileURLToPath(new URL('../../../../frappe-review', import.meta.url)),
			],
			{ input: JSON.stringify([...pay, ...statutory]), encoding: 'utf8' }
		)
			.trim()
			.split(/\r?\n/)
			.map((line) => JSON.parse(line))
	: [];
const cents = (amount: number) => Number(amount.toFixed(2));

it.skipIf(!oracleEnabled).each(pay.map((test, index) => ({ ...test, index })))(
	'$index $name',
	(test) => {
		const structure =
			test.rate === undefined
				? ({
						basis: 'monthly',
						components: [
							{
								name: 'Basic',
								abbreviation: 'B',
								type: 'earning',
								amount: test.salary,
								dependsOnPaymentDays: test.prorate,
							},
						],
					} satisfies FrappePricingInput['terms'])
				: ({
						basis: 'timesheet',
						components: [],
						hourlyRate: test.rate,
						hourlyComponent: 'Hourly Wages',
						hourlyDependsOnPaymentDays: test.prorate,
					} satisfies FrappePricingInput['terms']);
		if (test.deductions !== undefined)
			structure.components.push({
				name: 'Loan',
				abbreviation: 'L',
				type: 'deduction',
				amount: test.deductions,
				dependsOnPaymentDays: false,
			});
		const slip = priceFrappePayroll({
			month: '2026-02-01',
			periodEnd: '2026-02-28',
			employeeId: 1,
			profileId: 1,
			employmentStart: test.joining ?? '2026-02-01',
			employmentEnd: test.relieving ?? null,
			terms: structure,
			timesheet: test.selectedHours
				? {
						id: 1,
						hours: test.selectedHours.reduce(
							(total, hours) => total + hours,
							0
						),
					}
				: null,
			india: null,
			incomeTax: null,
			calendar: {
				totalWorkingDays: test.workingDays,
				paymentDays: test.payableDays,
				partialEmployment: !!(test.joining || test.relieving),
				unpaidDays: 0,
				endDate: test.relieving ?? '2026-02-28',
			},
		});
		const reference = upstream[test.index];
		expect([slip.total_earnings, slip.net_pay], JSON.stringify(test)).toEqual([
			cents(reference.gross),
			cents(reference.net),
		]);
		if (test.deductions === 1100)
			expect(reference.rejection).toEqual('Net Pay cannot be less than 0');
	}
);

it
	.skipIf(!oracleEnabled)
	.each(statutory.map((test, index) => ({ ...test, index })))(
	'India statutory reference $index',
	(test) => {
		const slip = calculateFrappeIndia({
			startDate: test.start,
			endDate: test.end,
			grossPay: test.gross,
			earnings: Object.entries(test.components).flatMap(([name, values]) =>
				values ? [{ name, amount: values[0], defaultAmount: values[1] }] : []
			),
			config: {
				enableEpf: true,
				epfApplicable: true,
				epsMember: true,
				enableEsic: true,
				enableProfessionalTax: true,
				enableLwf: true,
				employmentState: test.state ?? 'Maharashtra',
				gender: test.gender,
				isPersonWithDisability: test.disabled,
			},
		});
		const deduction = (name: string) =>
			slip.deductions.find((row) => row.name === name)?.amount ?? 0;
		const contribution = (name: string) =>
			slip.employerContributions.find((row) => row.name === name)?.amount ?? 0;
		expect({
			pf: deduction('Provident Fund'),
			employerPf:
				contribution('Employer Provident Fund') +
				contribution('Employer Pension Scheme'),
			esi: deduction('Employee State Insurance'),
			employerEsi: contribution('Employer State Insurance'),
			pt: deduction('Professional Tax'),
			lwf: deduction('Labour Welfare Fund'),
			employerLwf: slip.evidence.lwfEmployerAmount,
		}).toEqual(upstream[pay.length + test.index]);
	}
);
