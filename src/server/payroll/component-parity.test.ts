import { describe, expect, it } from 'vitest';
import casesFixture from '../../../scripts/payroll/reference/cases.json';
import expectedFixture from '../../../scripts/payroll/reference/expected.json';
import {
	comparePayrollOutcome,
	type PayrollOutcome,
} from '../../../scripts/payroll/reference/comparison';
import { mul } from '@/lib/money';
import {
	calculatePayrollComponents,
	type PayrollComponent,
	type PayrollCalculationInput,
} from './component-calculation';

/**
 * Direct differential parity for the captured non-statutory cases (#501).
 *
 * Each case in `scripts/payroll/reference/cases.json` is translated into an
 * equivalent `calculatePayrollComponents` input using the same construction
 * as `capture.py` (component abbreviations, master proration flags, salary
 * structure rows, assignment base, submitted hours), run through the real
 * calculator, and compared field by field against the captured upstream
 * outcome in `expected.json` with `comparePayrollOutcome`. Expected values
 * are never derived from Accent output.
 *
 * Statutory and tax cases are excluded by name below: the calculator has no
 * statutory stage yet, so there is no equivalent input to run.
 */

type ReferenceSettings = Readonly<{
	currencyPrecision: number;
	roundingMethod: string;
	includeHolidaysInWorkingDays: boolean;
	fiscalStart: string;
	holidayDates: readonly string[];
}>;

type ReferenceCase = Readonly<{
	id: string;
	kind: string;
	month: string;
	base?: string;
	hourRate?: string;
	submittedPayableHours?: string | null;
	joiningDate?: string;
	relievingDate?: string;
	unpaidLeaveDate?: string;
	assignmentDate?: string;
	extraEarnings?: readonly {
		component: string;
		amount: string;
		masterDependsOnPaymentDays: boolean;
		structureDependsOnPaymentDays: boolean;
		condition?: string;
	}[];
	deduction?: Readonly<{ component: string; formula: string }>;
}>;

const fixture = casesFixture as unknown as {
	settings: ReferenceSettings;
	cases: readonly ReferenceCase[];
};
const settings = fixture.settings;
const outcomes = expectedFixture.outcomes as Record<string, PayrollOutcome>;

// Component abbreviations and master flags are fixed by capture.py.
const NAME_BY_CODE: Readonly<Record<string, string>> = {
	RFB: 'Reference Basic Pay',
	RFH: 'Reference Hourly Wages',
	RFD: 'Reference Gross Dependency',
};

function roundingMode(method: string): PayrollCalculationInput['rounding'] {
	if (method === 'Commercial Rounding') return 'commercial';
	if (method === 'Bankers Rounding') return 'bankers';
	if (method === 'Bankers Rounding Legacy') return 'bankers-legacy';
	throw new Error(`Unsupported reference rounding method: ${method}`);
}

function component(
	code: string,
	amount: PayrollComponent['amount'],
	flags: Partial<PayrollComponent> = {}
): PayrollComponent {
	return {
		code,
		amount,
		dependsOnPaymentDays: false,
		excludeFromTotal: false,
		statistical: false,
		removeIfZero: false,
		roundToInteger: false,
		// Frappe Salary Detail amount precision is the currency precision.
		precision: settings.currencyPrecision,
		...flags,
	};
}

function datesInMonth(month: string): string[] {
	const [yearText, monthText] = month.split('-');
	const year = Number(yearText);
	const monthNumber = Number(monthText);
	const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return Array.from({ length: daysInMonth }, (_, index) => {
		const day = String(index + 1).padStart(2, '0');
		return `${yearText}-${monthText}-${day}`;
	});
}

function totalWorkingDaysInMonth(month: string): number {
	const holidays = new Set(settings.holidayDates);
	return datesInMonth(month).filter((date) => !holidays.has(date)).length;
}

// Mirrors the captured working-day rule: listed holidays excluded, no
// weekly-off configuration, period limited by joining/relieving dates and
// unpaid leave (payrollBasedOn Leave Application in the settings).
function slipDays(testCase: ReferenceCase) {
	const holidays = new Set(settings.holidayDates);
	const monthDates = datesInMonth(testCase.month);
	const joining = testCase.joiningDate ?? settings.fiscalStart;
	const relieving = testCase.relievingDate ?? monthDates[monthDates.length - 1];
	const unpaid = new Set(
		testCase.unpaidLeaveDate ? [testCase.unpaidLeaveDate] : []
	);
	const inPeriod = monthDates.filter(
		(date) => date >= joining && date <= relieving
	);
	return {
		totalWorkingDays: totalWorkingDaysInMonth(testCase.month),
		paymentDays: inPeriod.filter(
			(date) => !holidays.has(date) && !unpaid.has(date)
		).length,
		leaveWithoutPay: inPeriod.filter(
			(date) => unpaid.has(date) && !holidays.has(date)
		).length,
	};
}

// The accent-blocker case carries the hourly inputs with a null submission.
function isHourlyCase(testCase: ReferenceCase): boolean {
	return testCase.kind === 'hourly' || testCase.kind === 'accent-blocker';
}

function buildComponents(testCase: ReferenceCase): {
	components: PayrollCalculationInput['components'];
	nameByCode: Readonly<Record<string, string>>;
} {
	const nameByCode: Record<string, string> = { ...NAME_BY_CODE };
	if (isHourlyCase(testCase)) {
		return {
			components: {
				earnings: [
					component(
						'RFH',
						{ kind: 'hourly' },
						{
							// RFH master has no payment-days dependency.
							masterDependsOnPaymentDays: false,
						}
					),
				],
			},
			nameByCode,
		};
	}
	// capture.py: the basic structure row is formula "base" on the
	// assignment, prorated by both the master (RFB) and the structure row.
	const earnings: PayrollComponent[] = [
		component(
			'RFB',
			{ kind: 'fixed', value: testCase.base ?? '0' },
			{ dependsOnPaymentDays: true, masterDependsOnPaymentDays: true }
		),
	];
	(testCase.extraEarnings ?? []).forEach((extra, index) => {
		const code = `RFX${index + 1}`;
		nameByCode[code] = extra.component;
		earnings.push(
			component(
				code,
				{ kind: 'fixed', value: extra.amount },
				{
					// SalaryStructure.set_missing_values overwrites the structure
					// flag from the Salary Component master in Frappe.
					dependsOnPaymentDays: extra.structureDependsOnPaymentDays,
					masterDependsOnPaymentDays: extra.masterDependsOnPaymentDays,
					...(extra.condition ? { condition: extra.condition } : {}),
				}
			)
		);
	});
	const deductions: PayrollComponent[] = testCase.deduction
		? [
				component(
					'RFD',
					{ kind: 'formula', expression: testCase.deduction.formula },
					// RFD master is explicitly non-prorated in capture.py.
					{ masterDependsOnPaymentDays: false }
				),
			]
		: [];
	return { components: { earnings, deductions }, nameByCode };
}

function runCase(testCase: ReferenceCase): PayrollOutcome {
	const days = slipDays(testCase);
	const { components, nameByCode } = buildComponents(testCase);
	const baseInput: Omit<PayrollCalculationInput, 'components'> = {
		pay: isHourlyCase(testCase)
			? {
					kind: 'hourly',
					agreedHourlyWage: testCase.hourRate ?? '0',
					submittedPayableHours:
						testCase.submittedPayableHours === null ||
						testCase.submittedPayableHours === undefined
							? { state: 'missing' }
							: {
									state: 'submitted',
									hours: testCase.submittedPayableHours,
								},
				}
			: { kind: 'monthly' },
		paymentDays: String(days.paymentDays),
		totalWorkingDays: String(days.totalWorkingDays),
		leaveWithoutPay: String(days.leaveWithoutPay),
		rounding: roundingMode(settings.roundingMethod),
	};
	const result = calculatePayrollComponents({ ...baseInput, components });

	// annualAssignmentCtc is the Salary Structure Assignment CTC, not the
	// slip-period cost. Frappe seeds the assignment from its from_date month
	// at a full cycle (payment days equal working days, no LWP) and
	// annualises the Monthly per-period CTC. Timesheet-based structures have
	// no assignment earnings rows, and a falsy assignment base zeroes the
	// CTC, so the hourly cases project 0 here.
	let annualAssignmentCtc: string;
	if (isHourlyCase(testCase)) {
		annualAssignmentCtc = '0';
	} else {
		const assignmentMonth = (
			testCase.assignmentDate ??
			testCase.joiningDate ??
			settings.fiscalStart
		).slice(0, 7);
		const fullCycleDays = totalWorkingDaysInMonth(assignmentMonth);
		const fullCycle = calculatePayrollComponents({
			...baseInput,
			paymentDays: String(fullCycleDays),
			totalWorkingDays: String(fullCycleDays),
			leaveWithoutPay: '0',
			components,
		});
		annualAssignmentCtc = mul(fullCycle.periodCtc, 12).toString();
	}

	const rows = (
		lines: ReadonlyArray<{ code: string; amount: { toString(): string } }>
	) =>
		lines.map((line) => ({
			component: nameByCode[line.code] ?? line.code,
			amount: line.amount.toString(),
		}));

	return {
		slip: {
			earnings: rows(result.earnings),
			deductions: rows(result.deductions),
			employerContributions: rows(result.employerContributions),
			workingDays: String(days.totalWorkingDays),
			paymentDays: String(days.paymentDays),
			leaveWithoutPay: String(days.leaveWithoutPay),
			workingHours: isHourlyCase(testCase)
				? (testCase.submittedPayableHours ?? '0')
				: '0',
			gross: result.grossPay.toString(),
			totalDeductions: result.totalDeductions.toString(),
			net: result.netPay.toString(),
			roundedNet: result.roundedNetPay.toString(),
			annualAssignmentCtc,
		},
	};
}

const NONSTATUTORY_KINDS = new Set(['monthly', 'hourly']);

// Exact remaining gaps: captured cases with no equivalent calculator input
// until the statutory stage lands. The hourly-missing case is an Accent-only
// blocker with no upstream outcome by design.
const EXCLUDED_CASES: Readonly<Record<string, string>> = {
	'statutory-esi-at-ceiling':
		'statutory stage (EPF/ESI) is not implemented in component-calculation.ts',
	'statutory-esi-above-ceiling':
		'statutory stage (EPF/ESI) is not implemented in component-calculation.ts',
	'statutory-epf-revised-pt-at-threshold':
		'statutory stage (EPF/PT) is not implemented in component-calculation.ts',
	'midyear-tax-reviewed-opening':
		'income-tax stage (variableBasedOnTaxableSalary) is not implemented in component-calculation.ts',
	'hourly-missing': 'Accent-only blocker; no captured upstream outcome exists',
};

describe('direct differential parity against captured Frappe outcomes', () => {
	it('accounts for every captured case exactly once', () => {
		for (const testCase of fixture.cases) {
			if (NONSTATUTORY_KINDS.has(testCase.kind)) {
				expect(outcomes, testCase.id).toHaveProperty(testCase.id);
				expect(EXCLUDED_CASES, testCase.id).not.toHaveProperty(testCase.id);
			} else {
				expect(EXCLUDED_CASES, testCase.id).toHaveProperty(testCase.id);
			}
		}
	});

	for (const testCase of fixture.cases) {
		if (!NONSTATUTORY_KINDS.has(testCase.kind)) continue;
		it(`${testCase.id} matches the captured outcome`, () => {
			expect(
				comparePayrollOutcome(outcomes[testCase.id], runCase(testCase))
			).toEqual([]);
		});
	}

	it('hourly-missing blocks as an Accent-only requirement', () => {
		const blocker = fixture.cases.find((c) => c.id === 'hourly-missing');
		expect(blocker).toBeDefined();
		expect(outcomes).not.toHaveProperty('hourly-missing');
		expect(() => runCase(blocker as ReferenceCase)).toThrow(
			/missing submitted Payable Hours/i
		);
	});
});
