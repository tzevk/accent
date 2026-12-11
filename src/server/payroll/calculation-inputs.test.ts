import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PayrollAgreementResolution } from '@/lib/payroll-agreement';
import { calculatePayrollComponents } from './component-calculation';
import {
	buildPayrollCalculationInput,
	readPayrollCalculationInput,
	type PayrollCalculationEvidenceInput,
	type PayrollSettingsEvidence,
} from './calculation-inputs';

const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	resolvePayrollAgreement: vi.fn(),
	readSubmittedTimesheet: vi.fn(),
}));

vi.mock('@/server/payroll-agreements', () => ({
	resolvePayrollAgreement: mocks.resolvePayrollAgreement,
}));
vi.mock('@/server/timesheets/submissions', () => ({
	readSubmittedTimesheet: mocks.readSubmittedTimesheet,
}));

const connection = {
	query: (query: unknown, values?: unknown) =>
		typeof query === 'string'
			? Promise.resolve()
			: mocks.execute(query, values),
} as unknown as PoolConnection;

const leaveSettings: PayrollSettingsEvidence = {
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: false,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'commercial',
};

const reviewedMonthly: PayrollAgreementResolution = {
	kind: 'reviewed',
	source: 'payroll_agreements',
	agreement: {
		id: 11,
		employeeId: 42,
		legacyProfileId: 13,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		terms: {
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amount: '1000.00',
					proration: 'payment_days',
				},
				{ code: 'bonus', kind: 'earning', amount: '100', proration: 'fixed' },
				{ code: 'pf', kind: 'deduction', amount: '50.00', proration: 'fixed' },
			],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 3,
	},
};

function evidence(
	overrides: Partial<PayrollCalculationEvidenceInput> = {}
): PayrollCalculationEvidenceInput {
	return {
		employeeId: 42,
		month: '2026-02',
		agreement: reviewedMonthly,
		submittedTimesheet: { kind: 'missing' },
		employment: {
			state: 'read',
			joiningDate: '2020-01-01',
			hireDate: null,
			exitDate: null,
		},
		calendar: { state: 'read', fullDayHolidays: [], halfDayHolidays: [] },
		settings: leaveSettings,
		leaveDays: { state: 'read', days: [] },
		attendanceDays: { state: 'read', days: [] },
		...overrides,
	};
}

describe('buildPayrollCalculationInput — monthly agreement', () => {
	it('maps a reviewed monthly agreement to the pure calculation contract', () => {
		const result = buildPayrollCalculationInput(evidence());

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.input.paymentDays).toBe('28');
		expect(result.input.totalWorkingDays).toBe('28');
		// Read leave evidence resolved an explicit zero LWP amount.
		expect(result.input.leaveWithoutPay).toBe('0');
		expect(result.input.rounding).toBe('commercial');
		expect(result.input.pay).toEqual({ kind: 'monthly' });
		expect(result.input.components.earnings).toEqual([
			{
				code: 'basic',
				amount: { kind: 'fixed', value: '1000.00' },
				dependsOnPaymentDays: true,
				excludeFromTotal: false,
				statistical: false,
				removeIfZero: false,
				roundToInteger: false,
				precision: 2,
			},
			{
				code: 'bonus',
				amount: { kind: 'fixed', value: '100' },
				dependsOnPaymentDays: false,
				excludeFromTotal: false,
				statistical: false,
				removeIfZero: false,
				roundToInteger: false,
				precision: 2,
			},
		]);
		expect(result.evidence.agreement).toMatchObject({
			agreementId: 11,
			version: 3,
			reviewedBy: 7,
			legacyProfileId: 13,
			payBasis: 'monthly',
			payStream: 'payroll',
		});
		expect(result.evidence.componentPrecision).toBe(2);

		const calculated = calculatePayrollComponents(result.input);
		expect(calculated.grossPay.toString()).toBe('1100');
		expect(calculated.netPay.toString()).toBe('1050');
	});

	it('clips payment days to the employment start inside the period', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				employment: {
					state: 'read',
					joiningDate: '2026-02-15',
					hireDate: '2019-01-01',
					exitDate: null,
				},
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// 15–28 February 2026 inclusive; joining_date wins over hire_date.
		expect(result.input.paymentDays).toBe('14');
		expect(result.input.totalWorkingDays).toBe('28');
		expect(result.evidence.employment).toMatchObject({
			employmentStart: '2026-02-15',
			employmentStartSource: 'joining_date',
			actualStartDate: '2026-02-15',
			actualEndDate: '2026-02-28',
		});
		expect(calculatePayrollComponents(result.input).grossPay.toString()).toBe(
			'600'
		);
	});

	it('prorates by payment days with full and half holidays, leave, and an exit date', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				employment: {
					state: 'read',
					joiningDate: '2020-01-01',
					hireDate: null,
					exitDate: '2026-02-20',
				},
				calendar: {
					state: 'read',
					fullDayHolidays: [{ date: '2026-02-10', source: 'test:holiday:1' }],
					halfDayHolidays: [{ date: '2026-02-11', source: 'test:holiday:2' }],
				},
				leaveDays: {
					state: 'read',
					days: [
						{
							date: '2026-02-03',
							kind: 'lwp',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:1',
						},
						{
							date: '2026-02-04',
							kind: 'lwp',
							halfDay: true,
							includeHoliday: false,
							source: 'test:leave:2',
						},
						{
							date: '2026-02-10',
							kind: 'lwp',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:3',
						},
						{
							date: '2026-02-11',
							kind: 'lwp',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:4',
						},
					],
				},
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// Total: 28 - 1 full - 0.5 half = 26.5. Actual days to 20 Feb: base
		// 20 - 1 - 0.5 = 18.5. LWP: 1 + 0.5 + 0 (full holiday skipped) + 0.5
		// (half holiday) = 2. Payment days: 16.5.
		expect(result.input.totalWorkingDays).toBe('26.5');
		expect(result.input.paymentDays).toBe('16.5');
		expect(result.input.leaveWithoutPay).toBe('2');
		expect(result.evidence.leaveWithoutPayDays).toBe('2');
		expect(result.evidence.employment.actualEndDate).toBe('2026-02-20');
		expect(result.evidence.calendar.fullDayHolidays).toEqual([
			{ date: '2026-02-10', source: 'test:holiday:1' },
		]);
		// 1000 * 16.5 / trunc(26.5) = 634.62, plus the fixed 100 bonus.
		expect(calculatePayrollComponents(result.input).grossPay.toString()).toBe(
			'734.62'
		);
	});

	it('exposes resolved LWP to formulas as leave_without_pay without inventing it when unavailable', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				leaveDays: {
					state: 'read',
					days: [
						{
							date: '2026-02-03',
							kind: 'lwp',
							halfDay: true,
							includeHoliday: false,
							source: 'test:leave:half',
						},
					],
				},
			})
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// Half-day LWP at the recorded 0.5 fraction leaves 0.5 LWP.
		expect(result.input.leaveWithoutPay).toBe('0.5');

		const earnings = result.input.components.earnings?.map((component) =>
			component.code === 'bonus'
				? {
						...component,
						amount: {
							kind: 'formula' as const,
							expression: 'leave_without_pay * 100',
						},
					}
				: component
		);
		const calculated = calculatePayrollComponents({
			...result.input,
			components: { ...result.input.components, earnings },
		});
		// Basic 1000 * 27.5/28 = 982.14, plus 0.5 * 100 from the formula.
		expect(calculated.grossPay.toString()).toBe('1032.14');

		const unavailable = buildPayrollCalculationInput(
			evidence({ leaveDays: { state: 'unavailable' } })
		);
		expect(unavailable.kind).toBe('blocked');
		if (unavailable.kind === 'blocked') {
			expect(unavailable.reasons.map(({ code }) => code)).toContain(
				'leave_evidence_unavailable'
			);
			// No ready input exists to carry an invented zero.
			expect(unavailable.evidence.leaveWithoutPayDays).toBeNull();
		}
	});
});

const explicitMonthly: PayrollAgreementResolution = {
	kind: 'reviewed',
	source: 'payroll_agreements',
	agreement: {
		id: 31,
		employeeId: 42,
		legacyProfileId: null,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		terms: {
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amountKind: 'fixed',
					amount: '1000.00',
					proration: 'payment_days',
					statistical: false,
					excludeFromTotal: false,
					variableBasedOnTaxableSalary: false,
					removeIfZero: false,
					roundToInteger: false,
					precision: 2,
				},
				{
					code: 'hra',
					kind: 'earning',
					amountKind: 'formula',
					formula: 'basic * 0.333',
					condition: 'basic > 0',
					proration: 'fixed',
					statistical: false,
					excludeFromTotal: false,
					variableBasedOnTaxableSalary: false,
					removeIfZero: false,
					roundToInteger: false,
					precision: 0,
				},
				{
					code: 'bonus',
					kind: 'earning',
					amountKind: 'fixed',
					amount: '100.00',
					condition: 'basic > 2000',
					proration: 'fixed',
					statistical: false,
					excludeFromTotal: false,
					variableBasedOnTaxableSalary: false,
					removeIfZero: false,
					roundToInteger: false,
					precision: 2,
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
				{
					code: 'noncash',
					kind: 'earning',
					amountKind: 'fixed',
					amount: '50.00',
					proration: 'fixed',
					statistical: false,
					excludeFromTotal: true,
					variableBasedOnTaxableSalary: false,
					removeIfZero: false,
					roundToInteger: false,
					precision: 2,
				},
				{
					code: 'pf',
					kind: 'deduction',
					amountKind: 'formula',
					formula: 'basic * 0.12',
					proration: 'fixed',
					statistical: false,
					excludeFromTotal: false,
					variableBasedOnTaxableSalary: false,
					removeIfZero: false,
					roundToInteger: false,
					precision: 2,
				},
			],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 4,
	},
};

describe('buildPayrollCalculationInput — explicit component rules', () => {
	it('maps formula, condition, flags, and precision and prices them end to end', () => {
		const result = buildPayrollCalculationInput(
			evidence({ agreement: explicitMonthly })
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.input.components.earnings).toContainEqual({
			code: 'hra',
			amount: { kind: 'formula', expression: 'basic * 0.333' },
			dependsOnPaymentDays: false,
			excludeFromTotal: false,
			statistical: false,
			removeIfZero: false,
			roundToInteger: false,
			precision: 0,
			condition: 'basic > 0',
			variableBasedOnTaxableSalary: false,
		});
		expect(result.input.components.earnings).toContainEqual(
			expect.objectContaining({
				code: 'bonus',
				condition: 'basic > 2000',
			})
		);
		expect(result.input.components.deductions).toContainEqual(
			expect.objectContaining({
				code: 'pf',
				amount: { kind: 'formula', expression: 'basic * 0.12' },
			})
		);
		// Mixed precisions have no single shared value to report.
		expect(result.evidence.componentPrecision).toBeNull();

		const calculated = calculatePayrollComponents(result.input);
		// Full February: basic 1000, hra 333 at precision 0, bonus omitted by
		// its condition, stat_ref reference-only, noncash excluded from gross.
		expect(calculated.earnings.map(({ code }) => code)).toEqual([
			'basic',
			'hra',
			'noncash',
		]);
		expect(calculated.statisticalComponents.map(({ code }) => code)).toEqual([
			'stat_ref',
		]);
		expect(calculated.grossPay.toString()).toBe('1333');
		expect(calculated.deductions[0]?.amount.toString()).toBe('120');
		expect(calculated.netPay.toString()).toBe('1213');
	});

	it('blocks an explicit-rules component that omits precision instead of defaulting it', () => {
		if (explicitMonthly.kind !== 'reviewed') throw new Error('fixture');
		const components = explicitMonthly.agreement.terms.components.map(
			(component) =>
				component.code === 'hra'
					? { ...component, precision: undefined }
					: component
		);
		const result = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...explicitMonthly,
					agreement: {
						...explicitMonthly.agreement,
						terms: {
							...explicitMonthly.agreement.terms,
							components,
						},
					},
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'component_precision_missing',
					componentCode: 'hra',
					field: 'precision',
				}),
			])
		);
	});

	it('blocks an invalid formula supplied directly to the adapter', () => {
		if (explicitMonthly.kind !== 'reviewed') throw new Error('fixture');
		const components = explicitMonthly.agreement.terms.components.map(
			(component) =>
				component.code === 'hra'
					? { ...component, formula: 'basic % 2' }
					: component
		);
		const result = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...explicitMonthly,
					agreement: {
						...explicitMonthly.agreement,
						terms: {
							...explicitMonthly.agreement.terms,
							components,
						},
					},
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'component_formula_invalid',
					componentCode: 'hra',
					field: 'formula',
				}),
			])
		);
	});

	it('maps a taxable-salary variable flag through, where the calculator still refuses it', () => {
		const taxableVariable: PayrollAgreementResolution = {
			kind: 'reviewed',
			source: 'payroll_agreements',
			agreement: {
				id: 32,
				employeeId: 42,
				legacyProfileId: null,
				effectiveFrom: '2026-01-01',
				effectiveTo: null,
				terms: {
					payBasis: 'monthly',
					payStream: 'payroll',
					components: [
						{
							code: 'basic',
							kind: 'earning',
							amountKind: 'fixed',
							amount: '1000.00',
							proration: 'fixed',
							statistical: false,
							excludeFromTotal: false,
							variableBasedOnTaxableSalary: false,
							removeIfZero: false,
							roundToInteger: false,
							precision: 2,
						},
						{
							code: 'tds',
							kind: 'deduction',
							amountKind: 'fixed',
							amount: '0.00',
							proration: 'fixed',
							statistical: false,
							excludeFromTotal: false,
							variableBasedOnTaxableSalary: true,
							removeIfZero: false,
							roundToInteger: false,
							precision: 2,
						},
					],
				},
				reviewedAt: '2026-01-02 10:00:00',
				reviewedBy: 7,
				version: 1,
			},
		};
		const result = buildPayrollCalculationInput(
			evidence({ agreement: taxableVariable })
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.input.components.deductions).toContainEqual(
			expect.objectContaining({
				code: 'tds',
				variableBasedOnTaxableSalary: true,
			})
		);
		// Remaining gap: the pure calculator owns no taxable-salary tax
		// stage yet, so pricing this input still throws its named refusal.
		expect(() => calculatePayrollComponents(result.input)).toThrow(
			/variableBasedOnTaxableSalary/
		);
	});
});

describe('buildPayrollCalculationInput — blockers without invented defaults', () => {
	it('blocks when Frappe payroll settings are not supplied', () => {
		const result = buildPayrollCalculationInput(
			evidence({ settings: undefined })
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons.map(({ code }) => code)).toContain(
			'payroll_settings_missing'
		);
		expect(result.evidence.settings).toBeNull();
		expect(result.evidence.paymentDays).toBeNull();
	});

	it('blocks invalid settings fields instead of defaulting them', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				settings: {
					...leaveSettings,
					dailyWagesFractionForHalfDay: '1.5',
					rounding: 'nearest' as never,
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const fields = result.reasons
			.filter(({ code }) => code === 'payroll_settings_invalid')
			.map(({ field }) => field);
		expect(fields).toEqual(
			expect.arrayContaining(['dailyWagesFractionForHalfDay', 'rounding'])
		);
	});

	it('blocks each non-reviewed agreement resolution and preserves its identity', () => {
		const cases: Array<[PayrollAgreementResolution, string]> = [
			[{ kind: 'missing', message: 'No agreement.' }, 'agreement_missing'],
			[
				{ kind: 'unreviewed', agreementId: 5, message: 'Review #5.' },
				'agreement_unreviewed',
			],
			[
				{ kind: 'ambiguous', agreementIds: [5, 6], message: 'Multiple.' },
				'agreement_ambiguous',
			],
			[
				{ kind: 'unavailable', message: 'Could not read.' },
				'agreement_unavailable',
			],
		];
		for (const [agreement, code] of cases) {
			const result = buildPayrollCalculationInput(evidence({ agreement }));
			expect(result.kind).toBe('blocked');
			if (result.kind !== 'blocked') continue;
			expect(result.reasons).toEqual(
				expect.arrayContaining([expect.objectContaining({ code })])
			);
		}
		const ambiguous = buildPayrollCalculationInput(
			evidence({
				agreement: {
					kind: 'ambiguous',
					agreementIds: [5, 6],
					message: 'Multiple.',
				},
			})
		);
		expect(ambiguous.evidence.agreement).toMatchObject({
			kind: 'ambiguous',
			agreementIds: [5, 6],
		});
	});

	it('blocks a reserved component code from the flat agreement', () => {
		if (reviewedMonthly.kind !== 'reviewed') throw new Error('fixture');
		const result = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...reviewedMonthly,
					agreement: {
						...reviewedMonthly.agreement,
						terms: {
							payBasis: 'monthly',
							payStream: 'payroll',
							components: [
								{
									code: 'payment_days',
									kind: 'earning',
									amount: '10',
									proration: 'fixed',
								},
								{
									code: 'basic',
									kind: 'earning',
									amount: '1000',
									proration: 'payment_days',
								},
							],
						},
					},
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual([
			expect.objectContaining({
				code: 'component_code_reserved',
				componentCode: 'payment_days',
			}),
		]);
	});

	it('never falls back from an invalid joining date to hire_date', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				employment: {
					state: 'read',
					joiningDate: '2026-02-30',
					hireDate: '2020-01-01',
					exitDate: null,
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'employment_dates_invalid',
					field: 'joiningDate',
				}),
			])
		);
		expect(result.evidence.employment).toMatchObject({
			employmentStartSource: 'joining_date',
			actualStartDate: null,
		});
	});

	it('blocks employment that does not overlap the period', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				employment: {
					state: 'read',
					joiningDate: '2026-03-05',
					hireDate: null,
					exitDate: null,
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons.map(({ code }) => code)).toContain(
			'employment_outside_period'
		);
	});

	it('blocks duplicate holiday evidence and partially paid leave without its fraction', () => {
		const duplicate = buildPayrollCalculationInput(
			evidence({
				calendar: {
					state: 'read',
					fullDayHolidays: [
						{ date: '2026-02-10', source: 'test:holiday:1' },
						{ date: '2026-02-10', source: 'test:holiday:2' },
					],
					halfDayHolidays: [],
				},
			})
		);
		expect(duplicate.kind).toBe('blocked');
		if (duplicate.kind === 'blocked') {
			expect(duplicate.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'calendar_evidence_invalid',
						date: '2026-02-10',
					}),
				])
			);
		}

		const ppl = buildPayrollCalculationInput(
			evidence({
				leaveDays: {
					state: 'read',
					days: [
						{
							date: '2026-02-03',
							kind: 'ppl',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:ppl',
						},
					],
				},
			})
		);
		expect(ppl.kind).toBe('blocked');
		if (ppl.kind === 'blocked') {
			expect(ppl.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'leave_evidence_invalid',
						date: '2026-02-03',
					}),
				])
			);
		}
	});
});

describe('buildPayrollCalculationInput — duplicate day evidence fails closed', () => {
	it('blocks duplicate leave dates in Leave-based payment days', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				leaveDays: {
					state: 'read',
					days: [
						{
							date: '2026-02-03',
							kind: 'lwp',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:1',
						},
						{
							date: '2026-02-03',
							kind: 'lwp',
							halfDay: false,
							includeHoliday: false,
							source: 'test:leave:2',
						},
					],
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'leave_evidence_invalid',
					date: '2026-02-03',
				}),
			])
		);
		expect(result.evidence.paymentDays).toBeNull();
	});

	it('blocks duplicate attendance dates in Attendance-based payment days', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				settings: { ...leaveSettings, payrollBasedOn: 'Attendance' },
				attendanceDays: {
					state: 'read',
					days: [
						{ date: '2026-02-03', status: 'Present', source: 'test:att:1' },
						{ date: '2026-02-03', status: 'Absent', source: 'test:att:2' },
					],
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'attendance_evidence_invalid',
					date: '2026-02-03',
				}),
			])
		);
	});
});

/**
 * Pre-feature hourly evidence: a recorded wage but no wage-component
 * selection. Cast through unknown because current reviewed terms require the
 * selection; the adapter must still treat this shape as unresolved.
 */
const reviewedHourly = {
	kind: 'reviewed',
	source: 'payroll_agreements',
	agreement: {
		id: 21,
		employeeId: 42,
		legacyProfileId: null,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		terms: {
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
			components: [
				{
					code: 'allowance',
					kind: 'earning',
					amount: '10',
					proration: 'fixed',
				},
			],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 1,
	},
} as unknown as PayrollAgreementResolution;

const reviewedHourlyPriced: PayrollAgreementResolution = {
	kind: 'reviewed',
	source: 'payroll_agreements',
	agreement: {
		id: 22,
		employeeId: 42,
		legacyProfileId: null,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		terms: {
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
			hourlyWageComponentCode: 'basic_wage',
			components: [
				{
					code: 'allowance',
					kind: 'earning',
					amount: '10',
					proration: 'fixed',
				},
				{ code: 'pf', kind: 'deduction', amount: '5', proration: 'fixed' },
			],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 1,
	},
};

function submittedHours(
	payableHours: string
): PayrollCalculationEvidenceInput['submittedTimesheet'] {
	return {
		kind: 'submitted',
		submission: {
			id: '22222222-2222-4222-8222-222222222222',
			payable_hours: payableHours,
			revision: 'b'.repeat(64),
			submitted_at_ms: 1_700_000_000_000,
		},
	};
}

describe('buildPayrollCalculationInput — hourly agreements', () => {
	it('preserves an explicit submitted zero but blocks the unexpressible wage component', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourly,
				submittedTimesheet: {
					kind: 'submitted',
					submission: {
						id: '11111111-1111-4111-8111-111111111111',
						payable_hours: '0.000000000',
						revision: 'a'.repeat(64),
						submitted_at_ms: 1_700_000_000_000,
					},
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons.map(({ code }) => code)).toEqual([
			'hourly_component_unresolved',
		]);
		expect(result.evidence.agreement).toMatchObject({
			agreementId: 21,
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
		});
		expect(result.evidence.submittedTimesheet).toMatchObject({
			state: 'submitted',
			submissionId: '11111111-1111-4111-8111-111111111111',
			payableHours: '0.000000000',
			submittedPayableHours: { state: 'submitted', hours: '0.000000000' },
		});
	});

	it('prices a reviewed hourly wage component from submitted Payable Hours', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourlyPriced,
				submittedTimesheet: submittedHours('10.000000000'),
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.input.pay).toEqual({
			kind: 'hourly',
			agreedHourlyWage: '250.50',
			submittedPayableHours: { state: 'submitted', hours: '10.000000000' },
		});
		expect(result.input.components.earnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'basic_wage',
					amount: { kind: 'hourly' },
					dependsOnPaymentDays: false,
				}),
			])
		);
		expect(result.evidence.agreement).toMatchObject({
			payBasis: 'hourly',
			hourlyWage: '250.50',
			hourlyWageComponentCode: 'basic_wage',
		});
		const calculated = calculatePayrollComponents(result.input);
		// 250.50 x 10 submitted hours, plus the fixed 10 allowance, less pf 5.
		expect(calculated.grossPay.toString()).toBe('2515');
		expect(calculated.netPay.toString()).toBe('2510');
	});

	it('keeps an explicit submitted zero and an explicit zero wage priced at zero', () => {
		if (reviewedHourlyPriced.kind !== 'reviewed') throw new Error('fixture');
		const noFixedComponents = {
			...reviewedHourlyPriced,
			agreement: {
				...reviewedHourlyPriced.agreement,
				terms: { ...reviewedHourlyPriced.agreement.terms, components: [] },
			},
		} as PayrollAgreementResolution;

		const zeroHours = buildPayrollCalculationInput(
			evidence({
				agreement: noFixedComponents,
				submittedTimesheet: submittedHours('0.000000000'),
			})
		);
		expect(zeroHours.kind).toBe('ready');
		if (zeroHours.kind === 'ready') {
			const calculated = calculatePayrollComponents(zeroHours.input);
			expect(calculated.earnings).toEqual([
				expect.objectContaining({ code: 'basic_wage' }),
			]);
			expect(calculated.earnings[0]?.amount.toString()).toBe('0');
			expect(calculated.grossPay.toString()).toBe('0');
		}

		const zeroWage = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...noFixedComponents,
					agreement: {
						...noFixedComponents.agreement,
						terms:
							noFixedComponents.agreement.terms.payBasis === 'hourly'
								? {
										...noFixedComponents.agreement.terms,
										hourlyWage: '0.00',
									}
								: noFixedComponents.agreement.terms,
					},
				} as PayrollAgreementResolution,
				submittedTimesheet: submittedHours('10.000000000'),
			})
		);
		expect(zeroWage.kind).toBe('ready');
		if (zeroWage.kind === 'ready') {
			expect(
				calculatePayrollComponents(zeroWage.input).grossPay.toString()
			).toBe('0');
		}
	});

	it('blocks only on the submission when the hourly wage component is recorded', () => {
		const missing = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourlyPriced,
				submittedTimesheet: { kind: 'missing' },
			})
		);
		expect(missing.kind).toBe('blocked');
		if (missing.kind === 'blocked') {
			expect(missing.reasons.map(({ code }) => code)).toEqual([
				'submitted_timesheet_missing',
			]);
		}

		const unavailable = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourlyPriced,
				submittedTimesheet: { kind: 'unavailable' },
			})
		);
		expect(unavailable.kind).toBe('blocked');
		if (unavailable.kind === 'blocked') {
			expect(unavailable.reasons.map(({ code }) => code)).toEqual([
				'submitted_timesheet_unavailable',
			]);
		}
	});

	it('blocks a wage component code that duplicates or reserves a slip field', () => {
		if (reviewedHourlyPriced.kind !== 'reviewed') throw new Error('fixture');
		const terms = reviewedHourlyPriced.agreement.terms;
		if (terms.payBasis !== 'hourly') throw new Error('fixture');

		const duplicate = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...reviewedHourlyPriced,
					agreement: {
						...reviewedHourlyPriced.agreement,
						terms: {
							...terms,
							components: [
								...terms.components,
								{
									code: 'basic_wage',
									kind: 'earning' as const,
									amount: '1',
									proration: 'fixed' as const,
								},
							],
						},
					},
				} as PayrollAgreementResolution,
				submittedTimesheet: submittedHours('1.000000000'),
			})
		);
		expect(duplicate.kind).toBe('blocked');
		if (duplicate.kind === 'blocked') {
			expect(duplicate.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'hourly_component_invalid',
						componentCode: 'basic_wage',
					}),
				])
			);
		}

		const reserved = buildPayrollCalculationInput(
			evidence({
				agreement: {
					...reviewedHourlyPriced,
					agreement: {
						...reviewedHourlyPriced.agreement,
						terms: { ...terms, hourlyWageComponentCode: 'gross_pay' },
					},
				} as PayrollAgreementResolution,
				submittedTimesheet: submittedHours('1.000000000'),
			})
		);
		expect(reserved.kind).toBe('blocked');
		if (reserved.kind === 'blocked') {
			expect(reserved.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'hourly_component_invalid',
						componentCode: 'gross_pay',
					}),
				])
			);
		}
	});

	it('blocks hourly pricing distinctly for missing and unavailable submissions', () => {
		const missing = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourly,
				submittedTimesheet: { kind: 'missing' },
			})
		);
		expect(missing.kind).toBe('blocked');
		if (missing.kind === 'blocked') {
			expect(missing.reasons.map(({ code }) => code)).toEqual(
				expect.arrayContaining([
					'submitted_timesheet_missing',
					'hourly_component_unresolved',
				])
			);
		}

		const unavailable = buildPayrollCalculationInput(
			evidence({
				agreement: reviewedHourly,
				submittedTimesheet: { kind: 'unavailable' },
			})
		);
		expect(unavailable.kind).toBe('blocked');
		if (unavailable.kind === 'blocked') {
			expect(unavailable.reasons.map(({ code }) => code)).toEqual(
				expect.arrayContaining([
					'submitted_timesheet_unavailable',
					'hourly_component_unresolved',
				])
			);
		}
	});
});

describe('buildPayrollCalculationInput — Attendance-based payment days', () => {
	const attendanceSettings: PayrollSettingsEvidence = {
		...leaveSettings,
		payrollBasedOn: 'Attendance',
		considerUnmarkedAttendanceAs: 'Absent',
	};
	const attendanceDays = [
		{ date: '2026-02-01', status: 'Present', source: 'test:att:1' },
		{ date: '2026-02-02', status: 'Absent', source: 'test:att:2' },
		{
			date: '2026-02-03',
			status: 'On Leave',
			leaveKind: 'lwp',
			includeHoliday: false,
			source: 'test:att:3',
		},
		{
			date: '2026-02-04',
			status: 'Half Day',
			halfDayStatus: 'Absent',
			source: 'test:att:4',
		},
		{
			date: '2026-02-05',
			status: 'Half Day',
			halfDayStatus: 'Present',
			leaveKind: 'lwp',
			includeHoliday: false,
			source: 'test:att:5',
		},
		{
			date: '2026-02-06',
			status: 'On Leave',
			leaveKind: 'paid',
			source: 'test:att:6',
		},
	] as const;

	it('deducts absent, LWP, half-absent, and unmarked days in Frappe positions', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				settings: attendanceSettings,
				attendanceDays: { state: 'read', days: [...attendanceDays] },
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// Base 28; LWP 1 + 0.5 = 1.5; absent 1; marked 6 so unmarked 22;
		// half-absent 1 * 0.5. Payment: 28 - 1.5 - 1 - 22 - 0.5 = 3.
		expect(result.input.paymentDays).toBe('3');
		expect(result.evidence.leaveWithoutPayDays).toBe('1.5');
		expect(result.evidence.absentDays).toBe('23.5');
	});

	it('keeps unmarked days payable when settings say Present', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				settings: {
					...attendanceSettings,
					considerUnmarkedAttendanceAs: 'Present',
				},
				attendanceDays: { state: 'read', days: [...attendanceDays] },
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.input.paymentDays).toBe('25');
		expect(result.evidence.absentDays).toBe('1.5');
	});

	it('blocks half-day attendance without its worked-half evidence', () => {
		const result = buildPayrollCalculationInput(
			evidence({
				settings: attendanceSettings,
				attendanceDays: {
					state: 'read',
					days: [
						{ date: '2026-02-01', status: 'Half Day', source: 'test:att:half' },
					],
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'attendance_evidence_invalid',
					date: '2026-02-01',
				}),
			])
		);
	});
});

describe('readPayrollCalculationInput — Accent evidence reader', () => {
	beforeEach(() => {
		mocks.execute.mockReset();
		mocks.resolvePayrollAgreement.mockReset();
		mocks.readSubmittedTimesheet.mockReset();
		mocks.resolvePayrollAgreement.mockResolvedValue(reviewedMonthly);
		mocks.readSubmittedTimesheet.mockResolvedValue({ kind: 'missing' });
	});

	it('reads employment, holidays, weekly offs, and leave into a ready input', async () => {
		mocks.execute
			.mockResolvedValueOnce([
				[{ joining_date: '2020-01-01', hire_date: null, exit_date: null }],
			])
			.mockResolvedValueOnce([[{ id: 9, date: '2026-02-02', is_optional: 0 }]])
			.mockResolvedValueOnce([
				[
					{
						id: 71,
						attendance_date: '2026-02-03',
						status: 'LWP',
						leave_days: '1',
						sandwich_original_status: null,
					},
				],
			]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
			settings: leaveSettings,
		});

		expect(mocks.resolvePayrollAgreement).toHaveBeenCalledWith(connection, {
			employeeId: 42,
			asOf: '2026-02-01',
		});
		expect(mocks.readSubmittedTimesheet).toHaveBeenCalledWith(
			{ employeeId: 42, month: '2026-02' },
			connection
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// Sundays (1, 8, 15, 22) and 2nd/4th Saturdays (14, 28) are Accent
		// weekly offs; 2 Feb is a holiday_master day: 7 full holidays.
		expect(result.input.totalWorkingDays).toBe('21');
		expect(result.input.paymentDays).toBe('20');
		expect(result.evidence.calendar.fullDayHolidays).toEqual(
			expect.arrayContaining([
				{ date: '2026-02-02', source: 'holiday_master:9' },
				{ date: '2026-02-01', source: 'accent_weekly_off:sunday' },
				{
					date: '2026-02-14',
					source: 'accent_weekly_off:second_or_fourth_saturday',
				},
			])
		);
		expect(result.evidence.agreement.agreementId).toBe(11);
		// 1000 * 20 / 21 = 952.38, plus the fixed 100 bonus.
		expect(calculatePayrollComponents(result.input).grossPay.toString()).toBe(
			'1052.38'
		);
	});

	it('anchors agreement resolution at a joining date inside the period', async () => {
		mocks.execute
			.mockResolvedValueOnce([
				[
					{
						joining_date: new Date(Date.UTC(2026, 1, 15)),
						hire_date: '2019-01-01',
						exit_date: null,
					},
				],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
			settings: leaveSettings,
		});

		expect(mocks.resolvePayrollAgreement).toHaveBeenCalledWith(connection, {
			employeeId: 42,
			asOf: '2026-02-15',
		});
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.evidence.employment).toMatchObject({
			joiningDate: '2026-02-15',
			employmentStartSource: 'joining_date',
			actualStartDate: '2026-02-15',
		});
	});

	it('maps Accent attendance statuses for Attendance-based settings', async () => {
		mocks.execute
			.mockResolvedValueOnce([
				[{ joining_date: '2020-01-01', hire_date: null, exit_date: null }],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[
					{
						id: 1,
						attendance_date: '2026-02-03',
						status: 'A',
						leave_days: null,
						sandwich_original_status: null,
					},
					{
						id: 2,
						attendance_date: '2026-02-04',
						status: 'HD',
						leave_days: '0.5',
						sandwich_original_status: null,
					},
				],
			]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
			settings: {
				...leaveSettings,
				payrollBasedOn: 'Attendance',
				considerUnmarkedAttendanceAs: 'Present',
			},
		});

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		// Weekly offs only: total 28 - 6 = 22. Absent 1, HD unpaid half is
		// LWP 0.5 plus half-absent 0.5: payment 22 - 0.5 - 1 - 0.5 = 20.
		expect(result.input.totalWorkingDays).toBe('22');
		expect(result.input.paymentDays).toBe('20');
		expect(result.evidence.leaveWithoutPayDays).toBe('0.5');
		expect(result.evidence.absentDays).toBe('1.5');
	});

	it('reads persisted effective settings when the caller supplies none', async () => {
		mocks.execute
			.mockResolvedValueOnce([
				[{ joining_date: '2020-01-01', hire_date: null, exit_date: null }],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([
				[
					{
						id: 4,
						version: 2,
						effective_from: '2026-01-01',
						effective_to: null,
						payroll_based_on: 'Leave',
						include_holidays_in_total_working_days: 0,
						consider_marked_attendance_on_holidays: 0,
						consider_unmarked_attendance_as: 'Present',
						daily_wages_fraction_for_half_day: '0.500000000',
						rounding: 'commercial',
					},
				],
			]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
		});

		expect(result.kind).toBe('ready');
		expect(result.evidence.settings).toEqual(leaveSettings);
		expect(result.evidence.calculationSettings).toEqual({
			id: 4,
			version: 2,
			effectiveFrom: '2026-01-01',
			effectiveTo: null,
		});
	});

	it('names missing, ambiguous, unavailable, and invalid persisted settings distinctly', async () => {
		const employment = [
			{ joining_date: '2020-01-01', hire_date: null, exit_date: null },
		];
		const settingsRow = (overrides: Record<string, unknown> = {}) => ({
			id: 4,
			version: 1,
			effective_from: '2026-01-01',
			effective_to: null,
			payroll_based_on: 'Leave',
			include_holidays_in_total_working_days: 0,
			consider_marked_attendance_on_holidays: 0,
			consider_unmarked_attendance_as: 'Present',
			daily_wages_fraction_for_half_day: '0.5',
			rounding: 'commercial',
			...overrides,
		});
		const run = async (settingsRead: () => Promise<[unknown[]]>) => {
			mocks.execute.mockReset();
			mocks.resolvePayrollAgreement.mockResolvedValue(reviewedMonthly);
			mocks.readSubmittedTimesheet.mockResolvedValue({ kind: 'missing' });
			mocks.execute
				.mockResolvedValueOnce([employment])
				.mockResolvedValueOnce([[]])
				.mockResolvedValueOnce([[]])
				.mockImplementationOnce(settingsRead);
			return readPayrollCalculationInput(connection, {
				employeeId: 42,
				month: '2026-02',
			});
		};

		const missing = await run(async () => [[]]);
		expect(missing.kind).toBe('blocked');
		if (missing.kind === 'blocked') {
			expect(missing.reasons.map(({ code }) => code)).toContain(
				'payroll_settings_missing'
			);
			expect(missing.evidence.calculationSettings).toBeNull();
		}

		const ambiguous = await run(async () => [
			[settingsRow(), settingsRow({ id: 5, version: 2 })],
		]);
		expect(ambiguous.kind).toBe('blocked');
		if (ambiguous.kind === 'blocked') {
			expect(ambiguous.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'payroll_settings_ambiguous',
						settingsIds: [4, 5],
					}),
				])
			);
			expect(ambiguous.evidence.calculationSettings).toBeNull();
		}

		const unavailable = await run(async () => {
			throw new Error('connection lost');
		});
		expect(unavailable.kind).toBe('blocked');
		if (unavailable.kind === 'blocked') {
			expect(unavailable.reasons.map(({ code }) => code)).toContain(
				'payroll_settings_unavailable'
			);
		}

		const invalid = await run(async () => [
			[settingsRow({ rounding: 'nearest' })],
		]);
		expect(invalid.kind).toBe('blocked');
		if (invalid.kind === 'blocked') {
			expect(invalid.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: 'payroll_settings_invalid',
						field: 'rounding',
					}),
				])
			);
			expect(invalid.evidence.calculationSettings).toMatchObject({
				id: 4,
				version: 1,
			});
		}
	});

	it('blocks when no persisted settings cover the period even when every other read succeeds', async () => {
		mocks.execute
			.mockResolvedValueOnce([
				[{ joining_date: '2020-01-01', hire_date: null, exit_date: null }],
			])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]])
			.mockResolvedValueOnce([[]]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
		});

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons.map(({ code }) => code)).toContain(
			'payroll_settings_missing'
		);
	});

	it('fails closed on ambiguous HD, paid-half, ML/L, and duplicate day rows from Accent storage', async () => {
		const employment = [
			{ joining_date: '2020-01-01', hire_date: null, exit_date: null },
		];
		const cases: Array<{
			name: string;
			rows: Array<Record<string, unknown>>;
		}> = [
			{
				name: 'HD with null leave_days',
				rows: [
					{
						id: 1,
						attendance_date: '2026-02-03',
						status: 'HD',
						leave_days: null,
						sandwich_original_status: null,
					},
				],
			},
			{
				name: 'paid leave half day',
				rows: [
					{
						id: 1,
						attendance_date: '2026-02-03',
						status: 'PL',
						leave_days: '0.5',
						sandwich_original_status: null,
					},
				],
			},
			{
				name: 'ML leave code without paid mapping',
				rows: [
					{
						id: 1,
						attendance_date: '2026-02-03',
						status: 'ML',
						leave_days: '1',
						sandwich_original_status: null,
					},
				],
			},
			{
				name: 'duplicate day rows',
				rows: [
					{
						id: 1,
						attendance_date: '2026-02-03',
						status: 'P',
						leave_days: null,
						sandwich_original_status: null,
					},
					{
						id: 2,
						attendance_date: '2026-02-03',
						status: 'LWP',
						leave_days: '1',
						sandwich_original_status: null,
					},
				],
			},
		];

		for (const mode of ['Leave', 'Attendance'] as const) {
			for (const { name, rows } of cases) {
				mocks.execute.mockReset();
				mocks.resolvePayrollAgreement.mockResolvedValue(reviewedMonthly);
				mocks.readSubmittedTimesheet.mockResolvedValue({ kind: 'missing' });
				mocks.execute
					.mockResolvedValueOnce([employment])
					.mockResolvedValueOnce([[]])
					.mockResolvedValueOnce([rows]);

				const result = await readPayrollCalculationInput(connection, {
					employeeId: 42,
					month: '2026-02',
					settings: { ...leaveSettings, payrollBasedOn: mode },
				});

				expect(result.kind, `${mode} mode: ${name}`).toBe('blocked');
				if (result.kind !== 'blocked') continue;
				expect(
					result.reasons.map(({ code }) => code),
					`${mode} mode: ${name}`
				).toContain(
					mode === 'Leave'
						? 'leave_evidence_unavailable'
						: 'attendance_evidence_unavailable'
				);
				expect(result.evidence.paymentDays).toBeNull();
			}
		}
	});

	it('records a failed employment read as unavailable, never as a fallback date', async () => {
		mocks.execute
			.mockRejectedValueOnce(new Error('connection lost'))
			.mockResolvedValue([[]]);

		const result = await readPayrollCalculationInput(connection, {
			employeeId: 42,
			month: '2026-02',
			settings: leaveSettings,
		});

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'employment_evidence_unavailable' }),
			])
		);
		expect(mocks.resolvePayrollAgreement).toHaveBeenCalledWith(connection, {
			employeeId: 42,
			asOf: '2026-02-01',
		});
	});
});
