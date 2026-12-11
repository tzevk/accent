import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PayrollAgreementResolution } from '@/lib/payroll-agreement';
import {
	selectStatutoryCompanySettings,
	selectStatutoryEmployeeEligibility,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibilityRecord,
	type StatutoryOpeningRecord,
	type StatutoryOpenings,
} from '@/lib/statutory-payroll-evidence';
import { INDIA_NEW_TAX_REGIME_2025_2026 } from './india-income-tax';
import {
	buildPayrollCalculationInput,
	type PayrollCalculationEvidenceInput,
	type PayrollSettingsEvidence,
} from './calculation-inputs';
import {
	buildStatutoryPayrollInputs,
	type RecordedSlipEvidence,
	type StatutoryIncomeTaxEvidenceInput,
	type StatutoryPayrollEvidenceInput,
} from './statutory-inputs';
import { calculatePayrollWithIndiaStatutory } from './statutory-pipeline';
import {
	composePayrollPreview,
	previewPayrollCalculation,
	type PayrollPreviewBlocker,
	type PayrollPreviewResult,
} from './payroll-preview';

const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	resolvePayrollAgreement: vi.fn(),
	readSubmittedTimesheet: vi.fn(),
	readCompanyRecords: vi.fn(),
	readEmployeeRecords: vi.fn(),
	readOpeningRecords: vi.fn(),
	beginTransaction: vi.fn(),
	commit: vi.fn(),
	rollback: vi.fn(),
}));

vi.mock('@/server/payroll-agreements', () => ({
	resolvePayrollAgreement: mocks.resolvePayrollAgreement,
}));
vi.mock('@/server/timesheets/submissions', () => ({
	readSubmittedTimesheet: mocks.readSubmittedTimesheet,
}));
vi.mock('@/server/payroll-statutory-evidence', () => ({
	readStatutoryCompanySettingsRecords: mocks.readCompanyRecords,
	readStatutoryEmployeeEligibilityRecords: mocks.readEmployeeRecords,
	readStatutoryOpeningRecords: mocks.readOpeningRecords,
}));

const connection = {
	query: (query: unknown, values?: unknown) =>
		typeof query === 'string'
			? Promise.resolve()
			: mocks.execute(query, values),
	beginTransaction: mocks.beginTransaction,
	commit: mocks.commit,
	rollback: mocks.rollback,
} as unknown as PoolConnection;

const COMPANY_KEY = 'Accent Techno Solutions Pvt Ltd';

const leaveSettings: PayrollSettingsEvidence = {
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: false,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'commercial',
};

const reviewedMonthlyTaxable: PayrollAgreementResolution = {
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
					code: 'TAXABLE',
					kind: 'earning',
					amount: '180000',
					proration: 'payment_days',
				},
			],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 1,
	},
};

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
			components: [],
		},
		reviewedAt: '2026-01-02 10:00:00',
		reviewedBy: 7,
		version: 1,
	},
};

function submittedHours(payableHours: string) {
	return {
		kind: 'submitted' as const,
		submission: {
			id: '22222222-2222-4222-8222-222222222222',
			payable_hours: payableHours,
			revision: 'b'.repeat(64),
			submitted_at_ms: 1_700_000_000_000,
		},
	};
}

function calculationEvidence(
	overrides: Partial<PayrollCalculationEvidenceInput> = {}
): PayrollCalculationEvidenceInput {
	return {
		employeeId: 42,
		month: '2026-10',
		agreement: reviewedMonthlyTaxable,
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

const companyRecord: StatutoryCompanySettingsRecord = {
	id: 3,
	companyKey: COMPANY_KEY,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	settings: {
		epfEnabled: false,
		esicEnabled: false,
		professionalTaxEnabled: false,
		lwfEnabled: false,
		multiCompanyEnabled: false,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 2,
};

const eligibilityRecord: StatutoryEmployeeEligibilityRecord = {
	id: 5,
	employeeId: 42,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	eligibility: {
		epfApplicable: false,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		lwfExempted: false,
		employmentState: 'Karnataka',
		vpf: null,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 1,
};

function openingRecord(
	id: number,
	openings: StatutoryOpenings
): StatutoryOpeningRecord {
	return {
		id,
		employeeId: 42,
		fiscalYearStart: '2026-04-01',
		openings,
		reviewedBy: 7,
		reviewedAt: '2026-10-01 09:00:00',
		version: 1,
	};
}

const slip = (
	slipId: number,
	month: string,
	taxDeducted: string | null
): RecordedSlipEvidence => ({
	slipId,
	month,
	taxDeducted,
	paymentStatus: 'paid',
});

// Apr–May tax is in the opening (12000); Jun–Sep slips total 50000.
const midyearSlips: RecordedSlipEvidence[] = [
	slip(101, '2026-06', '14000'),
	slip(102, '2026-07', '12000'),
	slip(103, '2026-08', '12000'),
	slip(104, '2026-09', '12000'),
];

const midyearOpening = openingRecord(9, {
	taxableEarningsOpening: {
		amount: '960000',
		coversFromMonth: '2026-04-01',
		coversThroughMonth: '2026-09-01',
	},
	taxDeductedOpening: {
		amount: '12000',
		coversFromMonth: '2026-04-01',
		coversThroughMonth: '2026-05-01',
	},
	professionalTaxOpening: null,
	otherIncomes: '0',
});

const configuredIncomeTax: StatutoryIncomeTaxEvidenceInput = {
	kind: 'configured',
	taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
	remainingSubPeriods: { state: 'explicit', amount: '6' },
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	dependsOnPaymentDays: false,
};

function statutoryEvidence(
	overrides: Partial<StatutoryPayrollEvidenceInput> = {}
): StatutoryPayrollEvidenceInput {
	return {
		employeeId: 42,
		companyKey: COMPANY_KEY,
		period: { startDate: '2026-10-01', endDate: '2026-10-31' },
		company: selectStatutoryCompanySettings([companyRecord], '2026-10-01'),
		employeeEligibility: selectStatutoryEmployeeEligibility(
			[eligibilityRecord],
			'2026-10-01'
		),
		openings: { state: 'read', records: [midyearOpening] },
		recordedSlips: { state: 'read', slips: midyearSlips },
		employment: {
			state: 'read',
			joiningDate: '2020-01-01',
			hireDate: null,
			exitDate: null,
			gender: 'Female',
		},
		incomeTax: configuredIncomeTax,
		...overrides,
	};
}

function compose(
	calculationOverrides: Partial<PayrollCalculationEvidenceInput> = {},
	statutoryOverrides: Partial<StatutoryPayrollEvidenceInput> = {},
	componentNames?: Readonly<Record<string, string>>
): PayrollPreviewResult {
	return composePayrollPreview({
		month: '2026-10',
		calculationInput: buildPayrollCalculationInput(
			calculationEvidence(calculationOverrides)
		),
		statutoryInputs: buildStatutoryPayrollInputs(
			statutoryEvidence(statutoryOverrides)
		),
		componentNames,
	});
}

function blockedBlockers(
	result: PayrollPreviewResult
): PayrollPreviewBlocker[] {
	if (result.kind !== 'blocked') throw new Error('expected a blocked preview');
	return [...result.blockers];
}

function blockerSummary(result: PayrollPreviewResult): Array<{
	stage: PayrollPreviewBlocker['stage'];
	code: string;
}> {
	return blockedBlockers(result).map(({ stage, code }) => ({ stage, code }));
}

describe('composePayrollPreview — ready monthly preview', () => {
	it('matches a direct pipeline calculation for equivalent inputs', () => {
		const calculationInput = buildPayrollCalculationInput(
			calculationEvidence()
		);
		const statutoryInputs = buildStatutoryPayrollInputs(statutoryEvidence());
		expect(calculationInput.kind).toBe('ready');
		expect(statutoryInputs.kind).toBe('ready');
		if (calculationInput.kind !== 'ready') return;
		if (statutoryInputs.kind !== 'ready') return;

		const componentNames = { TAXABLE: 'Basic' };
		const result = composePayrollPreview({
			month: '2026-10',
			calculationInput,
			statutoryInputs,
			componentNames,
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;

		const direct = calculatePayrollWithIndiaStatutory({
			structure: calculationInput.input,
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: statutoryInputs.inputs.company,
			employee: statutoryInputs.inputs.employee,
			incomeTax: statutoryInputs.inputs.incomeTax,
			componentNames,
		});
		expect(direct.kind).toBe('calculated');
		if (direct.kind !== 'calculated') return;

		expect(result.pipeline.slip.grossPay.toString()).toBe(
			direct.slip.grossPay.toString()
		);
		expect(result.pipeline.slip.netPay.toString()).toBe(
			direct.slip.netPay.toString()
		);
		expect(result.pipeline.provenance).toEqual(direct.provenance);
		// Captured midyear case: opening tax 62000, six periods left, TDS 23120.
		expect(result.pipeline.slip.grossPay.toString()).toBe('180000');
		expect(
			result.pipeline.slip.deductions
				.find(({ code }) => code === 'INCOME_TAX')
				?.amount.toString()
		).toBe('23120');

		expect(result.evidence.period).toEqual({
			startDate: '2026-10-01',
			endDate: '2026-10-31',
		});
		expect(result.evidence.componentNames).toEqual(componentNames);
		expect(result.evidence.calculationInput.agreement).toMatchObject({
			kind: 'reviewed',
			agreementId: 31,
			payBasis: 'monthly',
		});
		expect(result.evidence.calculationInput.settings).toEqual(leaveSettings);
		expect(result.evidence.calculationInput.submittedTimesheet.state).toBe(
			'missing'
		);
		expect(
			result.evidence.statutoryInputs.reconciliation.taxDeducted
		).toMatchObject({ status: 'explicit', amount: '62000' });
	});
});

describe('composePayrollPreview — stage-tagged blockers', () => {
	it('surfaces a blocked agreement at the calculation-inputs stage', () => {
		const result = compose({
			agreement: {
				kind: 'missing',
				message: 'No payroll agreement covers 2026-10-01.',
			},
		});

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toEqual([
			{ stage: 'calculation-inputs', code: 'agreement_missing' },
		]);
		const [blocker] = blockedBlockers(result);
		expect(blocker?.message).toContain('No payroll agreement covers');
	});

	it('surfaces a missing submitted Timesheet for hourly pay', () => {
		const result = compose({
			agreement: reviewedHourlyPriced,
			submittedTimesheet: { kind: 'missing' },
		});

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toEqual([
			{ stage: 'calculation-inputs', code: 'submitted_timesheet_missing' },
		]);
	});

	it('surfaces missing persisted settings at the calculation-inputs stage', () => {
		const result = compose({ settings: undefined });

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toContainEqual({
			stage: 'calculation-inputs',
			code: 'payroll_settings_missing',
		});
	});

	it('surfaces a statutory opening gap at the statutory-inputs stage', () => {
		const result = compose(
			{},
			{
				recordedSlips: {
					state: 'read',
					slips: midyearSlips.filter(({ month }) => month !== '2026-08'),
				},
			}
		);

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toContainEqual({
			stage: 'statutory-inputs',
			code: 'opening_gap',
		});
		expect(
			blockedBlockers(result).some(
				(blocker) =>
					blocker.stage === 'statutory-inputs' &&
					blocker.code === 'opening_gap' &&
					'figure' in blocker &&
					blocker.figure === 'taxDeducted'
			)
		).toBe(true);
	});

	it('surfaces a pipeline blocker distinctly from input-stage blockers', () => {
		const aprilOpening = openingRecord(11, {
			taxableEarningsOpening: null,
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		const result = composePayrollPreview({
			month: '2026-04',
			calculationInput: buildPayrollCalculationInput(
				calculationEvidence({ month: '2026-04' })
			),
			statutoryInputs: buildStatutoryPayrollInputs(
				statutoryEvidence({
					period: { startDate: '2026-04-01', endDate: '2026-04-30' },
					company: selectStatutoryCompanySettings(
						[companyRecord],
						'2026-04-01'
					),
					employeeEligibility: selectStatutoryEmployeeEligibility(
						[eligibilityRecord],
						'2026-04-01'
					),
					openings: { state: 'read', records: [aprilOpening] },
					recordedSlips: { state: 'read', slips: [] },
					incomeTax: {
						kind: 'configured',
						taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
						remainingSubPeriods: { state: 'explicit', amount: '12' },
						taxableEarningCodes: ['UNKNOWN_CODE'],
						tdsComponentCode: 'INCOME_TAX',
						tdsPrecision: 2,
					},
				})
			),
		});

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toContainEqual({
			stage: 'statutory-pipeline',
			code: 'income_tax_taxable_component_unknown',
		});
	});

	it('preserves blockers from every blocked stage together', () => {
		const result = compose(
			{
				agreement: {
					kind: 'missing',
					message: 'No payroll agreement covers 2026-10-01.',
				},
			},
			{
				recordedSlips: {
					state: 'read',
					slips: midyearSlips.filter(({ month }) => month !== '2026-08'),
				},
			}
		);

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toEqual(
			expect.arrayContaining([
				{ stage: 'calculation-inputs', code: 'agreement_missing' },
				{ stage: 'statutory-inputs', code: 'opening_gap' },
			])
		);
	});
});

describe('composePayrollPreview — explicit submitted zero', () => {
	it('keeps an hourly explicit submitted zero calculated', () => {
		const result = compose(
			{
				agreement: reviewedHourlyPriced,
				submittedTimesheet: submittedHours('0.000000000'),
			},
			{ incomeTax: { kind: 'none' } }
		);

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.pipeline.slip.grossPay.toString()).toBe('0');
		expect(result.evidence.calculationInput.submittedTimesheet).toMatchObject({
			state: 'submitted',
			payableHours: '0.000000000',
			submittedPayableHours: { state: 'submitted', hours: '0.000000000' },
		});
	});
});

function sqlText(query: unknown): string {
	if (typeof query === 'string') return query;
	if (Array.isArray(query)) return query.map(sqlText).join(' ');
	if (query && typeof query === 'object') {
		const compiled = (query as { sql?: unknown }).sql;
		if (typeof compiled === 'string') return compiled;
		const chunks = (query as { queryChunks?: unknown }).queryChunks;
		if (Array.isArray(chunks)) return chunks.map(sqlText).join(' ');
		const value = (query as { value?: unknown }).value;
		if (typeof value === 'string') return value;
		if (Array.isArray(value)) return value.map(sqlText).join(' ');
	}
	return '';
}

function recordedSql(): string {
	return mocks.execute.mock.calls.map(([query]) => sqlText(query)).join('\n');
}

const settingsRow = {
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
};

function queueDbReads(slips: readonly RecordedSlipEvidence[]): void {
	mocks.execute
		.mockResolvedValueOnce([
			[{ joining_date: '2020-01-01', hire_date: null, exit_date: null }],
		])
		.mockResolvedValueOnce([[]])
		.mockResolvedValueOnce([[]])
		.mockResolvedValueOnce([[settingsRow]])
		.mockResolvedValueOnce([
			[
				{
					joining_date: '2020-01-01',
					hire_date: null,
					exit_date: null,
					gender: 'Female',
				},
			],
		])
		.mockResolvedValueOnce([
			slips.map((row) => ({
				id: row.slipId,
				month: `${row.month}-01`,
				tds: row.taxDeducted,
				payment_status: row.paymentStatus,
			})),
		]);
}

function expectReadOnly(): void {
	const sql = recordedSql();
	expect(sql).toMatch(/\bSELECT\b/i);
	expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i);
	expect(sql).not.toMatch(/\bFOR\s+UPDATE\b/i);
	expect(mocks.beginTransaction).not.toHaveBeenCalled();
	expect(mocks.commit).not.toHaveBeenCalled();
	expect(mocks.rollback).not.toHaveBeenCalled();
}

describe('previewPayrollCalculation — DB service', () => {
	beforeEach(() => {
		for (const mock of Object.values(mocks)) mock.mockReset();
		mocks.resolvePayrollAgreement.mockResolvedValue(reviewedMonthlyTaxable);
		mocks.readSubmittedTimesheet.mockResolvedValue({ kind: 'missing' });
		mocks.readCompanyRecords.mockResolvedValue([companyRecord]);
		mocks.readEmployeeRecords.mockResolvedValue([eligibilityRecord]);
		mocks.readOpeningRecords.mockResolvedValue([midyearOpening]);
	});

	it('previews a ready monthly slip through the real readers with only SELECTs', async () => {
		queueDbReads(midyearSlips);

		const result = await previewPayrollCalculation(connection, {
			employeeId: 42,
			month: '2026-10',
			companyKey: COMPANY_KEY,
			incomeTax: configuredIncomeTax,
			componentNames: { TAXABLE: 'Basic' },
		});

		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(result.pipeline.slip.grossPay.toString()).toBe('180000');
		expect(
			result.pipeline.slip.deductions
				.find(({ code }) => code === 'INCOME_TAX')
				?.amount.toString()
		).toBe('23120');
		expect(result.pipeline.provenance.componentNames).toEqual({
			TAXABLE: 'Basic',
		});
		expect(result.evidence.period).toEqual({
			startDate: '2026-10-01',
			endDate: '2026-10-31',
		});
		expect(result.evidence.calculationInput.settings).toEqual(leaveSettings);
		expect(result.evidence.calculationInput.calculationSettings).toMatchObject({
			id: 4,
			version: 2,
		});
		expectReadOnly();
	});

	it('preserves calculation and statutory blockers together and writes nothing', async () => {
		mocks.resolvePayrollAgreement.mockResolvedValue({
			kind: 'missing',
			message: 'No payroll agreement covers 2026-10-01.',
		});
		queueDbReads(midyearSlips.filter(({ month }) => month !== '2026-08'));

		const result = await previewPayrollCalculation(connection, {
			employeeId: 42,
			month: '2026-10',
			companyKey: COMPANY_KEY,
			incomeTax: configuredIncomeTax,
		});

		expect(result.kind).toBe('blocked');
		expect(blockerSummary(result)).toEqual(
			expect.arrayContaining([
				{ stage: 'calculation-inputs', code: 'agreement_missing' },
				{ stage: 'statutory-inputs', code: 'opening_gap' },
			])
		);
		expect(
			blockedBlockers(result).some(
				({ stage }) => stage === 'statutory-pipeline'
			)
		).toBe(false);
		expectReadOnly();
	});
});
