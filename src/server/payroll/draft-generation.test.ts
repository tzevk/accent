import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { add, R, sub } from '@/lib/money';
import type { PayrollSettingsEvidence } from './calculation-inputs';
import {
	roundPayrollAmount,
	type PayrollCalculationResult,
	type PayrollComponentLine,
} from './component-calculation';
import {
	buildPayrollDraftPlan,
	DRAFT_SLIP_INSERT_COLUMNS,
	generatePayrollDraft,
	PayrollDraftGenerationError,
	type BuildPayrollDraftPlanInput,
	type DraftMappingBlocker,
} from './draft-generation';
import type {
	PayrollPreviewEvidence,
	PayrollPreviewResult,
} from './payroll-preview';
import {
	FRAPPE_PAYROLL_BASELINE_REVISIONS,
	PAYROLL_SLIP_PROVENANCE_VERSION,
	type StoredPayrollSlipProvenance,
} from './slip-provenance';

const mocks = vi.hoisted(() => ({
	preview: vi.fn(),
	record: vi.fn(),
	execute: vi.fn(),
}));

vi.mock('./payroll-preview', () => ({
	previewPayrollCalculation: mocks.preview,
}));
vi.mock('./slip-provenance', async (importOriginal) => {
	const original = await importOriginal<typeof import('./slip-provenance')>();
	return {
		...original,
		recordPayrollSlipProvenance: mocks.record,
	};
});

const connection = {
	execute: mocks.execute,
} as unknown as PoolConnection;

const settings: PayrollSettingsEvidence = {
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: false,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'commercial',
};

const SUBMISSION_ID = '22222222-2222-4222-8222-222222222222';
const REVISION = 'b'.repeat(64);

function calculationInput(
	overrides: Partial<PayrollPreviewEvidence['calculationInput']> = {}
): PayrollPreviewEvidence['calculationInput'] {
	return {
		employeeId: 42,
		month: '2026-06',
		periodStart: '2026-06-01',
		periodEnd: '2026-06-30',
		agreement: {
			kind: 'reviewed',
			agreementId: 31,
			agreementIds: [],
			version: 2,
			// A legacy source id exists in evidence; the draft must never write
			// it into the slip's source-qualified salary columns.
			legacyProfileId: 99,
			effectiveFrom: '2026-01-01',
			effectiveTo: null,
			payBasis: 'monthly',
			payStream: 'payroll',
			hourlyWage: null,
			hourlyWageComponentCode: null,
			reviewedBy: 7,
			reviewedAt: '2026-01-02 10:00:00',
		},
		submittedTimesheet: {
			state: 'missing',
			submittedPayableHours: { state: 'missing' },
			submissionId: null,
			revision: null,
			payableHours: null,
			submittedAtMs: null,
		},
		employment: {
			joiningDate: '2020-01-01',
			hireDate: null,
			exitDate: null,
			employmentStart: '2020-01-01',
			employmentStartSource: 'joining_date',
			actualStartDate: '2026-06-01',
			actualEndDate: '2026-06-30',
		},
		calendar: { fullDayHolidays: [], halfDayHolidays: [] },
		settings,
		calculationSettings: null,
		paymentDays: '21',
		totalWorkingDays: '22',
		leaveWithoutPayDays: '1',
		absentDays: null,
		componentPrecision: 2,
		...overrides,
	};
}

function line(
	code: string,
	amount: string,
	defaultAmount: string = amount,
	excludeFromTotal = false
): PayrollComponentLine {
	return {
		code,
		amount: R(amount),
		defaultAmount: R(defaultAmount),
		excludeFromTotal,
	};
}

type SlipOverrides = Partial<{
	earnings: PayrollComponentLine[];
	deductions: PayrollComponentLine[];
	employerContributions: PayrollComponentLine[];
	statisticalComponents: PayrollCalculationResult['statisticalComponents'];
	grossPay: string;
	totalDeductions: string;
	netPay: string;
	roundedNetPay: string;
	employerContributionTotal: string;
	periodCtc: string;
}>;

function calculatedSlip(
	overrides: SlipOverrides = {}
): PayrollCalculationResult {
	const earnings = overrides.earnings ?? [line('basic', '1000.00')];
	const deductions = overrides.deductions ?? [];
	const employerContributions = overrides.employerContributions ?? [];
	const grossPay = R(
		overrides.grossPay ??
			add(
				...earnings
					.filter((entry) => !entry.excludeFromTotal)
					.map((entry) => entry.amount)
			).toFixed()
	);
	const totalDeductions = R(
		overrides.totalDeductions ??
			add(
				...deductions
					.filter((entry) => !entry.excludeFromTotal)
					.map((entry) => entry.amount)
			).toFixed()
	);
	const netPay = R(
		overrides.netPay ?? sub(grossPay, totalDeductions).toFixed()
	);
	const employerContributionTotal = R(
		overrides.employerContributionTotal ??
			add(...employerContributions.map((entry) => entry.amount)).toFixed()
	);
	return {
		earnings,
		deductions,
		employerContributions,
		statisticalComponents: overrides.statisticalComponents ?? [],
		grossPay,
		totalDeductions,
		netPay,
		roundedNetPay: R(
			overrides.roundedNetPay ??
				roundPayrollAmount(netPay, 0, 'commercial').toFixed()
		),
		employerContributionTotal,
		periodCtc: R(
			overrides.periodCtc ??
				add(
					...earnings.map((entry) => entry.amount),
					employerContributionTotal
				).toFixed()
		),
	};
}

function buildPlan(
	slipOverrides: SlipOverrides = {},
	evidenceOverrides: Partial<PayrollPreviewEvidence['calculationInput']> = {}
) {
	const input: BuildPayrollDraftPlanInput = {
		employeeId: 42,
		month: '2026-06',
		companyKey: 'Draft Proof Co',
		recordedBy: 7,
		slip: calculatedSlip(slipOverrides),
		evidence: { calculationInput: calculationInput(evidenceOverrides) },
	};
	return buildPayrollDraftPlan(input);
}

function readyPlan(
	slipOverrides: SlipOverrides = {},
	evidenceOverrides: Partial<PayrollPreviewEvidence['calculationInput']> = {}
) {
	const result = buildPlan(slipOverrides, evidenceOverrides);
	if (result.kind !== 'ready') {
		throw new Error(
			`expected a ready draft plan, got blockers ${JSON.stringify(result.blockers)}`
		);
	}
	return result.plan;
}

function blockedCodes(
	result: ReturnType<typeof buildPayrollDraftPlan>
): DraftMappingBlocker[] {
	if (result.kind !== 'blocked') throw new Error('expected a blocked plan');
	return [...result.blockers];
}

describe('buildPayrollDraftPlan — known code mapping', () => {
	it('maps known earnings, deductions and employer codes onto slip columns and reconciles totals', () => {
		const plan = readyPlan({
			earnings: [
				line('basic', '50000.00'),
				line('da', '2000.00'),
				line('hra', '20000.00'),
				line('conveyance', '5000.00'),
				line('call_allowance', '1000.00'),
				line('other_allowances', '700.00'),
				line('bonus', '3000.00'),
				line('incentive', '1500.00'),
			],
			deductions: [
				line('pf', '6000.00'),
				line('esic', '750.00'),
				line('pt', '200.00'),
				line('mlwf', '25.00'),
				line('retention', '1000.00'),
				line('lwf', '50.00'),
				line('tds', '4000.00'),
				line('other_deductions', '300.00'),
			],
			employerContributions: [
				line('pf_employer', '7200.00'),
				line('esic_employer', '2500.00'),
				line('mlwf_employer', '75.00'),
				line('insurance', '1200.00'),
				line('gratuity', '2400.00'),
				line('pf_admin', '500.00'),
				line('edli', '500.00'),
			],
		});

		expect(plan.slipValues.month).toBe('2026-06-01');
		expect(plan.slipValues.employee_id).toBe(42);
		expect(plan.slipValues.basic).toBe('50000.00');
		// The DA mirror columns carry the same mapped DA amount.
		expect(plan.slipValues.da).toBe('2000.00');
		expect(plan.slipValues.da_used).toBe('2000.00');
		expect(plan.slipValues.hra).toBe('20000.00');
		expect(plan.slipValues.conveyance).toBe('5000.00');
		expect(plan.slipValues.call_allowance).toBe('1000.00');
		expect(plan.slipValues.other_allowances).toBe('700.00');
		expect(plan.slipValues.bonus).toBe('3000.00');
		expect(plan.slipValues.incentive).toBe('1500.00');
		expect(plan.slipValues.pf_employee).toBe('6000.00');
		expect(plan.slipValues.esic_employee).toBe('750.00');
		expect(plan.slipValues.pt).toBe('200.00');
		expect(plan.slipValues.mlwf).toBe('25.00');
		expect(plan.slipValues.retention).toBe('1000.00');
		expect(plan.slipValues.lwf).toBe('50.00');
		expect(plan.slipValues.tds).toBe('4000.00');
		expect(plan.slipValues.other_deductions).toBe('300.00');
		expect(plan.slipValues.pf_employer).toBe('7200.00');
		expect(plan.slipValues.esic_employer).toBe('2500.00');
		expect(plan.slipValues.mlwf_employer).toBe('75.00');
		expect(plan.slipValues.insurance).toBe('1200.00');
		expect(plan.slipValues.gratuity).toBe('2400.00');
		expect(plan.slipValues.pf_admin).toBe('500.00');
		expect(plan.slipValues.edli).toBe('500.00');
		expect(plan.slipValues.total_earnings).toBe('83200.00');
		expect(plan.slipValues.gross).toBe('83200.00');
		expect(plan.slipValues.total_deductions).toBe('12325.00');
		expect(plan.slipValues.net_pay).toBe('70875.00');
		expect(plan.slipValues.total_employer_contributions).toBe('14375.00');
		expect(plan.slipValues.employer_cost).toBe('97575.00');
		expect(plan.slipValues.payment_status).toBe('pending');
		// Source-qualified salary identity: the payroll agreement id (31), not
		// the legacy profile id (99) carried in the evidence.
		expect(plan.slipValues.salary_profile_id).toBe(31);
		expect(plan.slipValues.salary_profile_source).toBe('payroll_agreements');
		expect(plan.slipValues.salary_type).toBe('monthly');
		// Parameters align with the legacy insert column order.
		expect(plan.slipParams).toHaveLength(DRAFT_SLIP_INSERT_COLUMNS.length);
		const basicIndex = DRAFT_SLIP_INSERT_COLUMNS.indexOf('basic');
		expect(plan.slipParams[basicIndex]).toBe('50000.00');
		const sourceIndex = DRAFT_SLIP_INSERT_COLUMNS.indexOf(
			'salary_profile_source'
		);
		expect(plan.slipParams[sourceIndex]).toBe('payroll_agreements');

		// Provenance input preserves the true lines, totals and calculator.
		expect(plan.provenanceInput.calculator).toEqual({
			calculatorId: 'statutory-pipeline',
			calculatorVersion: PAYROLL_SLIP_PROVENANCE_VERSION,
			baseline: { ...FRAPPE_PAYROLL_BASELINE_REVISIONS },
		});
		expect(plan.provenanceInput.recordedBy).toBe(7);
		expect(plan.provenanceInput.settings).toEqual(settings);
		expect(plan.provenanceInput.paymentDays).toBe('21');
		expect(plan.provenanceInput.totalWorkingDays).toBe('22');
		expect(plan.provenanceInput.payBasis).toBe('monthly');
		expect(plan.provenanceInput.agreement).toEqual({
			agreementId: 31,
			agreementVersion: 2,
		});
		expect(plan.provenanceInput.submittedTimesheet).toEqual({
			state: 'missing',
		});
		expect(plan.provenanceInput.totals).toEqual({
			grossPay: '83200',
			totalDeductions: '12325',
			netPay: '70875',
			roundedNetPay: '70875',
			employerContributionTotal: '14375',
			periodCtc: '97575',
		});
		expect(
			plan.provenanceInput.components.earnings.map(({ code }) => code)
		).toEqual([
			'basic',
			'da',
			'hra',
			'conveyance',
			'call_allowance',
			'other_allowances',
			'bonus',
			'incentive',
		]);
		expect(plan.provenanceInput.components.earnings[0]).toMatchObject({
			code: 'basic',
			amount: '50000',
			precision: 2,
		});
	});

	it('records a contract-stream agreement as salary_type contract', () => {
		const base = calculationInput();
		const plan = readyPlan(
			{},
			{
				agreement: {
					...base.agreement,
					payStream: 'contract',
					payBasis: 'hourly',
					hourlyWage: '100.00',
					hourlyWageComponentCode: 'basic_wage',
				},
				submittedTimesheet: {
					state: 'submitted',
					submittedPayableHours: {
						state: 'submitted',
						hours: '10.000000000',
					},
					submissionId: SUBMISSION_ID,
					revision: REVISION,
					payableHours: '10.000000000',
					submittedAtMs: 1_700_000_000_000,
				},
			}
		);
		expect(plan.slipValues.salary_type).toBe('contract');
		expect(plan.slipValues.hourly_rate).toBe('100.00');
		expect(plan.slipValues.logged_hours).toBe('10.00');
	});
});

describe('buildPayrollDraftPlan — bucketing and statutory slug codes', () => {
	it('buckets unknown earnings/deductions deterministically and sums statutory aliases while provenance keeps true lines', () => {
		const plan = readyPlan({
			earnings: [
				line('basic', '10000.00'),
				line('special_allowance', '5000.00'),
				line('basic_wage', '1000.00'),
				line('other_allowances', '500.00'),
			],
			deductions: [
				line('Provident_Fund', '1000.00'),
				line('pf', '500.00'),
				line('Voluntary_Provident_Fund', '250.00'),
				line('Employee_State_Insurance', '375.00'),
				line('Professional_Tax', '200.00'),
				line('Labour_Welfare_Fund', '50.00'),
				line('INCOME_TAX', '2000.00'),
				line('recovery', '250.00'),
			],
			employerContributions: [
				line('Employer_Provident_Fund', '1200.00'),
				line('Employer_Pension_Scheme', '1000.00'),
				line('EPF_Admin_Charges', '450.00'),
				line('Employees_Deposit_Linked_Insurance', '450.00'),
				line('Employer_State_Insurance', '1875.00'),
			],
		});

		// Unknown earnings bucket into other_allowances; totals still reconcile.
		expect(plan.slipValues.other_allowances).toBe('6500.00');
		expect(plan.slipValues.total_earnings).toBe('16500.00');
		// Statutory PF/VPF aliases sum into pf_employee; unknown deductions
		// bucket into other_deductions.
		expect(plan.slipValues.pf_employee).toBe('1750.00');
		expect(plan.slipValues.esic_employee).toBe('375.00');
		expect(plan.slipValues.pt).toBe('200.00');
		expect(plan.slipValues.lwf).toBe('50.00');
		expect(plan.slipValues.tds).toBe('2000.00');
		expect(plan.slipValues.other_deductions).toBe('250.00');
		expect(plan.slipValues.total_deductions).toBe('4625.00');
		// Legacy pf_employer holds EPF + EPS combined; EDLI/admin stay separate.
		expect(plan.slipValues.pf_employer).toBe('2200.00');
		expect(plan.slipValues.pf_admin).toBe('450.00');
		expect(plan.slipValues.edli).toBe('450.00');
		expect(plan.slipValues.esic_employer).toBe('1875.00');
		expect(plan.slipValues.total_employer_contributions).toBe('4975.00');
		// The true component codes survive in provenance, unbucketed.
		expect(
			plan.provenanceInput.components.earnings.map(({ code }) => code)
		).toEqual(['basic', 'special_allowance', 'basic_wage', 'other_allowances']);
		expect(
			plan.provenanceInput.components.deductions.map(({ code }) => code)
		).toContain('Provident_Fund');
		expect(
			plan.provenanceInput.components.employerContributions.map(
				({ code }) => code
			)
		).toContain('Employer_Pension_Scheme');
	});
});

describe('buildPayrollDraftPlan — fail-closed blockers', () => {
	it('blocks an unknown employer-contribution code instead of dropping it', () => {
		const result = buildPlan({
			employerContributions: [line('pension_fund', '1000.00')],
		});
		expect(blockedCodes(result)).toEqual([
			expect.objectContaining({
				stage: 'draft-mapping',
				code: 'draft_mapping_employer_code_unmapped',
				componentCode: 'pension_fund',
			}),
		]);
	});

	it('blocks duplicate component codes within and across sections', () => {
		const within = buildPlan({
			earnings: [line('basic', '1000.00'), line('basic', '500.00')],
		});
		expect(blockedCodes(within)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_duplicate_code',
				componentCode: 'basic',
			}),
		]);

		const across = buildPlan({
			earnings: [line('basic', '1000.00')],
			deductions: [line('basic', '100.00')],
		});
		expect(blockedCodes(across)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_duplicate_code',
				componentCode: 'basic',
			}),
		]);
	});

	it('blocks a totals mismatch instead of writing a slip that does not add up', () => {
		const result = buildPlan({
			earnings: [line('basic', '1000.00')],
			// Tampered gross: mapped columns cannot reconcile to it.
			grossPay: '9999.00',
			netPay: '9999.00',
			roundedNetPay: '9999',
			periodCtc: '9999.00',
		});
		expect(blockedCodes(result)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_totals_mismatch',
				field: 'grossPay',
			}),
		]);
	});

	it('blocks a non-zero total-excluded earning that no column can hold', () => {
		const result = buildPlan({
			earnings: [
				line('basic', '1000.00'),
				line('reference_only', '500.00', '500.00', true),
			],
		});
		expect(blockedCodes(result)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_excluded_component_unrepresentable',
				componentCode: 'reference_only',
			}),
		]);
	});

	it('blocks an amount the two-decimal slip column cannot hold exactly', () => {
		const result = buildPlan({
			earnings: [line('basic', '10.123', '10.123')],
		});
		expect(blockedCodes(result)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_amount_precision',
				componentCode: 'basic',
			}),
		]);
	});
});

describe('buildPayrollDraftPlan — hourly submitted Payable Hours', () => {
	const hourlyAgreement = {
		...calculationInput().agreement,
		payBasis: 'hourly' as const,
		hourlyWage: '250.50',
		hourlyWageComponentCode: 'basic_wage',
	};

	it('blocks hourly pay with a missing submitted Timesheet before any insert plan exists', () => {
		const result = buildPlan({}, { agreement: hourlyAgreement });
		expect(blockedCodes(result)).toEqual([
			expect.objectContaining({
				code: 'draft_mapping_evidence_missing',
				field: 'submittedTimesheet',
			}),
		]);
	});

	it('keeps an explicit submitted zero valid and records it in provenance', () => {
		const plan = readyPlan(
			{ earnings: [line('basic_wage', '0.00')] },
			{
				agreement: hourlyAgreement,
				submittedTimesheet: {
					state: 'submitted',
					submittedPayableHours: {
						state: 'submitted',
						hours: '0.000000000',
					},
					submissionId: SUBMISSION_ID,
					revision: REVISION,
					payableHours: '0.000000000',
					submittedAtMs: 1_700_000_000_000,
				},
			}
		);
		expect(plan.provenanceInput.payBasis).toBe('hourly');
		expect(plan.provenanceInput.submittedTimesheet).toEqual({
			state: 'submitted',
			submissionId: SUBMISSION_ID,
			revision: REVISION,
			payableHours: '0.000000000',
		});
		expect(plan.slipValues.hourly_rate).toBe('250.50');
		expect(plan.slipValues.logged_hours).toBe('0.00');
		expect(plan.slipValues.total_earnings).toBe('0.00');
	});
});

const statutoryProvenanceSentinel = {
	period: { startDate: '2026-06-01', endDate: '2026-06-30' },
} as unknown as Extract<
	PayrollPreviewResult,
	{ kind: 'calculated' }
>['pipeline']['provenance'];

function calculatedPreview(
	slip: PayrollCalculationResult,
	calcInput: PayrollPreviewEvidence['calculationInput']
): PayrollPreviewResult {
	return {
		kind: 'calculated',
		pipeline: {
			kind: 'calculated',
			slip,
			statutory: {
				deductions: [],
				employerContributions: [],
				contributions: {},
				incomeTax: null,
			},
			provenance: statutoryProvenanceSentinel,
		} as unknown as Extract<
			PayrollPreviewResult,
			{ kind: 'calculated' }
		>['pipeline'],
		evidence: {
			period: { startDate: '2026-06-01', endDate: '2026-06-30' },
			calculationInput: calcInput,
			statutoryInputs: {},
			componentNames: {},
		} as unknown as PayrollPreviewEvidence,
	};
}

const storedProvenance = {
	id: 9001,
	slipId: 501,
	employeeId: 42,
} as unknown as StoredPayrollSlipProvenance;

describe('generatePayrollDraft — service', () => {
	beforeEach(() => {
		mocks.preview.mockReset();
		mocks.record.mockReset();
		mocks.execute.mockReset();
		mocks.execute.mockResolvedValue([{ insertId: 501 }]);
		mocks.record.mockResolvedValue(storedProvenance);
	});

	it('inserts one slip and records provenance on the same connection for a calculated preview', async () => {
		const slip = calculatedSlip({
			earnings: [
				line('basic', '50000.00'),
				line('special_allowance', '5000.00'),
			],
			deductions: [line('pf', '6000.00')],
			employerContributions: [line('pf_employer', '7200.00')],
		});
		mocks.preview.mockResolvedValue(
			calculatedPreview(slip, calculationInput())
		);

		const result = await generatePayrollDraft(connection, {
			employeeId: 42,
			month: '2026-06',
			companyKey: 'Draft Proof Co',
			incomeTax: { kind: 'none' },
			recordedBy: 7,
		});

		expect(result).toEqual({
			kind: 'created',
			slipId: 501,
			provenance: storedProvenance,
		});
		expect(mocks.preview).toHaveBeenCalledWith(connection, {
			employeeId: 42,
			month: '2026-06',
			companyKey: 'Draft Proof Co',
			incomeTax: { kind: 'none' },
			componentNames: undefined,
		});
		expect(mocks.execute).toHaveBeenCalledTimes(1);
		const [sql, params] = mocks.execute.mock.calls[0] as [string, unknown[]];
		expect(sql).toContain('INSERT INTO payroll_slips');
		expect(params).toHaveLength(DRAFT_SLIP_INSERT_COLUMNS.length);
		expect(params[DRAFT_SLIP_INSERT_COLUMNS.indexOf('other_allowances')]).toBe(
			'5000.00'
		);
		expect(mocks.record).toHaveBeenCalledTimes(1);
		const [recordConnection, recordInput] = mocks.record.mock.calls[0] as [
			unknown,
			Record<string, unknown> & {
				calculator: { calculatorId: string; calculatorVersion: number };
				totals: Record<string, string>;
				statutoryProvenance?: unknown;
			},
		];
		expect(recordConnection).toBe(connection);
		expect(recordInput.slipId).toBe(501);
		expect(recordInput.calculator.calculatorId).toBe('statutory-pipeline');
		expect(recordInput.calculator.calculatorVersion).toBe(
			PAYROLL_SLIP_PROVENANCE_VERSION
		);
		expect(recordInput.totals.grossPay).toBe('55000');
		expect(recordInput.statutoryProvenance).toBe(statutoryProvenanceSentinel);
	});

	it('returns preview blockers and writes nothing when the preview is blocked', async () => {
		mocks.preview.mockResolvedValue({
			kind: 'blocked',
			blockers: [
				{
					stage: 'calculation-inputs',
					code: 'agreement_missing',
					message: 'No payroll agreement covers 2026-06-01.',
				},
			],
			evidence: {},
		});

		const result = await generatePayrollDraft(connection, {
			employeeId: 42,
			month: '2026-06',
			companyKey: 'Draft Proof Co',
			incomeTax: { kind: 'none' },
		});

		expect(result.kind).toBe('blocked');
		if (result.kind === 'blocked') {
			expect(result.blockers).toEqual([
				expect.objectContaining({
					stage: 'calculation-inputs',
					code: 'agreement_missing',
				}),
			]);
		}
		expect(mocks.execute).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it('never reaches the insert when hourly submitted evidence is missing', async () => {
		const slip = calculatedSlip({
			earnings: [line('basic_wage', '1000.00')],
		});
		const calcInput = calculationInput({
			agreement: {
				...calculationInput().agreement,
				payBasis: 'hourly',
				hourlyWage: '100.00',
				hourlyWageComponentCode: 'basic_wage',
			},
		});
		mocks.preview.mockResolvedValue(calculatedPreview(slip, calcInput));

		const result = await generatePayrollDraft(connection, {
			employeeId: 42,
			month: '2026-06',
			companyKey: 'Draft Proof Co',
			incomeTax: { kind: 'none' },
		});

		expect(result.kind).toBe('blocked');
		if (result.kind === 'blocked') {
			expect(result.blockers).toEqual([
				expect.objectContaining({
					stage: 'draft-mapping',
					code: 'draft_mapping_evidence_missing',
					field: 'submittedTimesheet',
				}),
			]);
		}
		expect(mocks.execute).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it('fails closed with a named error on a duplicate slip month', async () => {
		const slip = calculatedSlip({});
		mocks.preview.mockResolvedValue(
			calculatedPreview(slip, calculationInput())
		);
		mocks.execute.mockRejectedValue(
			Object.assign(new Error('Duplicate entry'), {
				code: 'ER_DUP_ENTRY',
				errno: 1062,
			})
		);

		await expect(
			generatePayrollDraft(connection, {
				employeeId: 42,
				month: '2026-06',
				companyKey: 'Draft Proof Co',
				incomeTax: { kind: 'none' },
			})
		).rejects.toThrowError(PayrollDraftGenerationError);
		await expect(
			generatePayrollDraft(connection, {
				employeeId: 42,
				month: '2026-06',
				companyKey: 'Draft Proof Co',
				incomeTax: { kind: 'none' },
			})
		).rejects.toMatchObject({ code: 'duplicate_payroll_slip' });
		expect(mocks.record).not.toHaveBeenCalled();
	});
});
