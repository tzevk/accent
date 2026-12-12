import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	selectStatutoryCompanySettings,
	selectStatutoryEmployeeEligibility,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibilityRecord,
	type StatutoryOpeningRecord,
	type StatutoryOpenings,
} from '@/lib/statutory-payroll-evidence';
import { INDIA_NEW_TAX_REGIME_2025_2026 } from './india-income-tax';
import type {
	PayrollComponent,
	PayrollCalculationInput,
} from './component-calculation';
import { calculatePayrollWithIndiaStatutory } from './statutory-pipeline';
import {
	buildStatutoryPayrollInputs,
	readStatutoryPayrollInputs,
	type RecordedSlipEvidence,
	type StatutoryPayrollEvidenceInput,
	type StatutoryPayrollInputsResult,
} from './statutory-inputs';

const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	readCompanyRecords: vi.fn(),
	readEmployeeRecords: vi.fn(),
	readOpeningRecords: vi.fn(),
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
} as unknown as PoolConnection;

const COMPANY_KEY = 'Accent Techno Solutions Pvt Ltd';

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

/** An authoritative slip carrying frozen provenance figures. */
function provenanceSlip(
	slipId: number,
	month: string,
	taxDeducted: string | null,
	figures: Readonly<{
		currentTaxableEarnings?: string | null;
		grossPay?: string | null;
		professionalTax?: string | null;
	}> = {},
	overrides: Partial<RecordedSlipEvidence> = {}
): RecordedSlipEvidence {
	return {
		slipId,
		month,
		taxDeducted,
		paymentStatus: 'paid',
		runStatus: 'finalized',
		provenance: {
			employeeId: 42,
			month,
			company: COMPANY_KEY,
			currentTaxableEarnings: figures.currentTaxableEarnings ?? null,
			grossPay: figures.grossPay ?? null,
			professionalTax: figures.professionalTax ?? null,
		},
		...overrides,
	};
}

// Apr–Sep 2026 slips: tax deducted 12000 for Apr–May is in the opening;
// Jun–Sep slips carry 14000 + 12000 + 12000 + 12000 = 50000. Total 62000.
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

function evidenceInput(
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
		incomeTax: {
			kind: 'configured',
			taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
			remainingSubPeriods: { state: 'explicit', amount: '6' },
			taxableEarningCodes: ['TAXABLE'],
			tdsComponentCode: 'INCOME_TAX',
			tdsPrecision: 2,
			dependsOnPaymentDays: false,
		},
		...overrides,
	};
}

function blockerCodes(
	result: ReturnType<typeof buildStatutoryPayrollInputs>
): string[] {
	return result.kind === 'blocked'
		? result.reasons.map(({ code }) => code)
		: [];
}

describe('buildStatutoryPayrollInputs — midyear reconciliation', () => {
	it('reconciles reviewed openings with recorded slip tax into pipeline inputs', () => {
		const result = buildStatutoryPayrollInputs(evidenceInput());

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.inputs.company).toEqual(companyRecord.settings);
		expect(result.inputs.employee).toMatchObject({
			epfApplicable: false,
			employmentState: 'Karnataka',
			gender: 'Female',
			joiningDate: '2020-01-01',
		});
		expect(result.inputs.incomeTax.kind).toBe('configured');
		if (result.inputs.incomeTax.kind !== 'configured') return;
		// Taxable opening is the reviewed Apr–Sep total; slips supply none.
		expect(result.inputs.incomeTax.openingTaxableEarnings).toEqual({
			state: 'explicit',
			amount: '960000',
		});
		// Tax deducted dedupes: opening Apr–May 12000 + slips Jun–Sep 50000.
		expect(result.inputs.incomeTax.openingTaxDeducted).toEqual({
			state: 'explicit',
			amount: '62000',
		});
		expect(result.inputs.incomeTax.otherIncomes).toEqual({
			state: 'explicit',
			amount: '0',
		});
		expect(result.evidence.reconciliation.taxableEarnings).toMatchObject({
			status: 'explicit',
			sourceRecordIds: [9],
		});
		expect(result.evidence.reconciliation.taxDeducted).toMatchObject({
			status: 'explicit',
			sourceRecordIds: [9],
			slipIds: [101, 102, 103, 104],
		});
	});

	it('feeds the statutory pipeline to the captured midyear TDS of 23120', () => {
		const built = buildStatutoryPayrollInputs(evidenceInput());
		expect(built.kind).toBe('ready');
		if (built.kind !== 'ready') return;

		const fixed = (code: string, amount: string): PayrollComponent => ({
			code,
			amount: { kind: 'fixed', value: amount },
			dependsOnPaymentDays: true,
			excludeFromTotal: false,
			statistical: false,
			removeIfZero: false,
			roundToInteger: false,
			precision: 2,
		});
		const structure: PayrollCalculationInput = {
			pay: { kind: 'monthly' },
			paymentDays: '31',
			totalWorkingDays: '31',
			rounding: 'commercial',
			components: { earnings: [fixed('TAXABLE', '180000')] },
		};
		const result = calculatePayrollWithIndiaStatutory({
			structure,
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: built.inputs.company,
			employee: built.inputs.employee,
			incomeTax: built.inputs.incomeTax,
		});
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(
			result.slip.deductions
				.find(({ code }) => code === 'INCOME_TAX')
				?.amount.toString()
		).toBe('23120');
	});

	it('blocks on an unobserved tax month instead of assuming zero', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				recordedSlips: {
					state: 'read',
					slips: midyearSlips.filter(({ month }) => month !== '2026-08'),
				},
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const gap = result.reasons.find(({ code }) => code === 'opening_gap');
		expect(gap).toMatchObject({ figure: 'taxDeducted', months: ['2026-08'] });
		expect(result.evidence.reconciliation.taxableEarnings.status).toBe(
			'explicit'
		);
		expect(result.evidence.reconciliation.taxDeducted.status).toBe('blocked');
	});

	it('blocks taxable earnings for slip months no opening covers', () => {
		const partialOpening = openingRecord(9, {
			...midyearOpening.openings,
			taxableEarningsOpening: {
				amount: '320000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-05-01',
			},
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [partialOpening] },
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const gap = result.reasons.find(
			({ code, figure }) =>
				code === 'opening_gap' && figure === 'taxableEarnings'
		);
		expect(gap?.months).toEqual(['2026-06', '2026-07', '2026-08', '2026-09']);
	});

	it('blocks a tax opening that overlaps a recorded slip month', () => {
		const overlapping = openingRecord(9, {
			...midyearOpening.openings,
			taxDeductedOpening: {
				amount: '26000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-07-01',
			},
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [overlapping] },
			})
		);

		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain(
			'tax_opening_overlaps_recorded_slip'
		);
	});

	it('blocks overlapping opening fragments for the same figure', () => {
		const second = openingRecord(10, {
			taxableEarningsOpening: {
				amount: '100',
				coversFromMonth: '2026-09-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: null,
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [midyearOpening, second] },
			})
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const overlap = result.reasons.find(
			({ code }) => code === 'opening_overlap'
		);
		expect(overlap).toMatchObject({
			figure: 'taxableEarnings',
			recordIds: [9, 10],
			month: '2026-09',
		});
	});

	it('blocks coverage outside the reconciliation window instead of clipping it', () => {
		const wide = openingRecord(9, {
			...midyearOpening.openings,
			taxableEarningsOpening: {
				amount: '960000',
				coversFromMonth: '2026-03-01',
				coversThroughMonth: '2026-09-01',
			},
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({ openings: { state: 'read', records: [wide] } })
		);

		expect(result.kind).toBe('blocked');
		if (result.kind !== 'blocked') return;
		const outside = result.reasons.find(
			({ code }) => code === 'opening_coverage_outside_window'
		);
		expect(outside).toMatchObject({
			figure: 'taxableEarnings',
			recordId: 9,
			months: ['2026-03'],
		});
	});

	it('blocks a recorded slip with no usable tax amount for its month', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				recordedSlips: {
					state: 'read',
					slips: [
						...midyearSlips.slice(0, 2),
						slip(103, '2026-08', null),
						midyearSlips[3]!,
					],
				},
			})
		);

		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('recorded_slip_tax_unavailable');
	});

	it('treats a recorded slip tax zero as observed evidence', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				recordedSlips: {
					state: 'read',
					slips: [
						slip(101, '2026-06', '0'),
						slip(102, '2026-07', '0'),
						slip(103, '2026-08', '0'),
						slip(104, '2026-09', '0'),
					],
				},
			})
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.evidence.reconciliation.taxDeducted.amount).toBe('12000');
	});

	it('never counts draft-run or unpaid slips as tax deducted', () => {
		// Legacy fixture defaults (paid, no run status) are the grandfathered
		// no-run reading and still count — see the midyear tests above.
		for (const variant of [
			midyearSlips.map((row) =>
				row.month === '2026-06' ? { ...row, runStatus: 'draft' } : row
			),
			midyearSlips.map((row) =>
				row.month === '2026-06' ? { ...row, paymentStatus: 'pending' } : row
			),
		]) {
			const result = buildStatutoryPayrollInputs(
				evidenceInput({
					recordedSlips: { state: 'read', slips: variant },
				})
			);
			expect(result.kind).toBe('blocked');
			expect(blockerCodes(result)).not.toContain(
				'recorded_slip_tax_unavailable'
			);
			if (result.kind !== 'blocked') continue;
			const gap = result.reasons.find(
				({ code, figure }) => code === 'opening_gap' && figure === 'taxDeducted'
			);
			expect(gap?.months).toEqual(['2026-06']);
		}

		// A reviewed opening may cover the draft month instead: the draft
		// slip neither counts nor blocks overlap.
		const openingJune = openingRecord(9, {
			...midyearOpening.openings,
			taxDeductedOpening: {
				amount: '26000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-06-01',
			},
		});
		const ready = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [openingJune] },
				recordedSlips: {
					state: 'read',
					slips: midyearSlips.map((row) =>
						row.month === '2026-06' ? { ...row, runStatus: 'draft' } : row
					),
				},
			})
		);
		expect(ready.kind).toBe('ready');
		if (ready.kind !== 'ready') return;
		expect(ready.evidence.reconciliation.taxDeducted).toMatchObject({
			amount: '62000',
			slipIds: [102, 103, 104],
		});
	});
});

describe('frozen provenance slips supply later openings', () => {
	// Apr–Sep 2026 authoritative slips, each freezing 160000 of current
	// taxable earnings (960000 for the half-year) and stored tax totalling
	// the captured midyear 62000.
	const provenanceSlips: RecordedSlipEvidence[] = [
		provenanceSlip(201, '2026-04', '6000', {
			currentTaxableEarnings: '160000',
		}),
		provenanceSlip(202, '2026-05', '6000', {
			currentTaxableEarnings: '160000',
		}),
		provenanceSlip(203, '2026-06', '14000', {
			currentTaxableEarnings: '160000',
		}),
		provenanceSlip(204, '2026-07', '12000', {
			currentTaxableEarnings: '160000',
		}),
		provenanceSlip(205, '2026-08', '12000', {
			currentTaxableEarnings: '160000',
		}),
		provenanceSlip(206, '2026-09', '12000', {
			currentTaxableEarnings: '160000',
		}),
	];
	const otherIncomesOnly = openingRecord(9, {
		taxableEarningsOpening: null,
		taxDeductedOpening: null,
		professionalTaxOpening: null,
		otherIncomes: '0',
	});

	it('reuses frozen taxable earnings with no taxable opening record', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [otherIncomesOnly] },
				recordedSlips: { state: 'read', slips: provenanceSlips },
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.inputs.incomeTax.kind).toBe('configured');
		if (result.inputs.incomeTax.kind !== 'configured') return;
		expect(result.inputs.incomeTax.openingTaxableEarnings).toEqual({
			state: 'explicit',
			amount: '960000',
		});
		expect(result.inputs.incomeTax.openingTaxDeducted).toEqual({
			state: 'explicit',
			amount: '62000',
		});
		expect(result.evidence.reconciliation.taxableEarnings).toMatchObject({
			status: 'explicit',
			amount: '960000',
			sourceRecordIds: [],
			slipIds: [201, 202, 203, 204, 205, 206],
		});
	});

	it('feeds the pipeline to the captured midyear TDS of 23120 from provenance', () => {
		const built = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [otherIncomesOnly] },
				recordedSlips: { state: 'read', slips: provenanceSlips },
			})
		);
		expect(built.kind).toBe('ready');
		if (built.kind !== 'ready') return;

		const fixed = (code: string, amount: string): PayrollComponent => ({
			code,
			amount: { kind: 'fixed', value: amount },
			dependsOnPaymentDays: true,
			excludeFromTotal: false,
			statistical: false,
			removeIfZero: false,
			roundToInteger: false,
			precision: 2,
		});
		const result = calculatePayrollWithIndiaStatutory({
			structure: {
				pay: { kind: 'monthly' },
				paymentDays: '31',
				totalWorkingDays: '31',
				rounding: 'commercial',
				components: { earnings: [fixed('TAXABLE', '180000')] },
			},
			period: { startDate: '2026-10-01', endDate: '2026-10-31' },
			company: built.inputs.company,
			employee: built.inputs.employee,
			incomeTax: built.inputs.incomeTax,
		});
		expect(result.kind).toBe('calculated');
		if (result.kind !== 'calculated') return;
		expect(
			result.slip.deductions
				.find(({ code }) => code === 'INCOME_TAX')
				?.amount.toString()
		).toBe('23120');
	});

	it('still requires reviewed openings for legacy, draft-run, and unpaid slips', () => {
		const legacy = provenanceSlips.map(({ slipId, month, taxDeducted }) =>
			slip(slipId, month, taxDeducted)
		);
		const draftRun = provenanceSlips.map((row) => ({
			...row,
			runStatus: 'draft',
		}));
		const unpaid = provenanceSlips.map((row) => ({
			...row,
			paymentStatus: 'pending',
		}));
		for (const slips of [legacy, draftRun, unpaid]) {
			const result = buildStatutoryPayrollInputs(
				evidenceInput({
					openings: { state: 'read', records: [otherIncomesOnly] },
					recordedSlips: { state: 'read', slips },
				})
			);
			expect(result.kind).toBe('blocked');
			if (result.kind !== 'blocked') continue;
			const gap = result.reasons.find(
				({ code, figure }) =>
					code === 'opening_gap' && figure === 'taxableEarnings'
			);
			expect(gap?.months).toEqual([
				'2026-04',
				'2026-05',
				'2026-06',
				'2026-07',
				'2026-08',
				'2026-09',
			]);
		}
	});

	it('pre-field provenance without frozen company falls back to reviewed openings', () => {
		const preField = provenanceSlips.map((row) => ({
			...row,
			provenance: row.provenance
				? { ...row.provenance, company: null }
				: row.provenance,
		}));

		const blocked = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [otherIncomesOnly] },
				recordedSlips: { state: 'read', slips: preField },
			})
		);
		expect(blocked.kind).toBe('blocked');
		expect(blockerCodes(blocked)).not.toContain(
			'recorded_slip_provenance_mismatch'
		);
		if (blocked.kind !== 'blocked') return;
		const gap = blocked.reasons.find(
			({ code, figure }) =>
				code === 'opening_gap' && figure === 'taxableEarnings'
		);
		expect(gap?.months).toEqual([
			'2026-04',
			'2026-05',
			'2026-06',
			'2026-07',
			'2026-08',
			'2026-09',
		]);

		const opening = openingRecord(9, {
			taxableEarningsOpening: {
				amount: '960000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		const ready = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [opening] },
				recordedSlips: { state: 'read', slips: preField },
			})
		);
		expect(ready.kind).toBe('ready');
		if (ready.kind !== 'ready') return;
		expect(ready.evidence.reconciliation.taxableEarnings).toMatchObject({
			amount: '960000',
			sourceRecordIds: [9],
			slipIds: [],
		});
	});

	it('complements openings, blocks overlaps, and rejects identity mismatches', () => {
		const complementary = openingRecord(9, {
			taxableEarningsOpening: {
				amount: '320000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-05-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		const laterSlips = provenanceSlips.slice(2);
		const ready = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [complementary] },
				recordedSlips: {
					state: 'read',
					slips: [
						slip(201, '2026-04', '6000'),
						slip(202, '2026-05', '6000'),
						...laterSlips,
					],
				},
			})
		);
		expect(ready.kind).toBe('ready');
		if (ready.kind !== 'ready') return;
		expect(ready.evidence.reconciliation.taxableEarnings).toMatchObject({
			amount: '960000',
			sourceRecordIds: [9],
			slipIds: [203, 204, 205, 206],
		});

		const overlapping = openingRecord(9, {
			...complementary.openings,
			taxableEarningsOpening: {
				amount: '480000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-06-01',
			},
		});
		expectBlockerCodes(
			buildStatutoryPayrollInputs(
				evidenceInput({
					openings: { state: 'read', records: [overlapping] },
					recordedSlips: {
						state: 'read',
						slips: [
							slip(201, '2026-04', '6000'),
							slip(202, '2026-05', '6000'),
							...laterSlips,
						],
					},
				})
			),
			'opening_overlaps_recorded_slip'
		);

		const wrongEmployee = provenanceSlips.map((row) =>
			row.slipId === 206
				? provenanceSlip(
						206,
						'2026-09',
						'12000',
						{
							currentTaxableEarnings: '160000',
						},
						{
							provenance: {
								employeeId: 99,
								month: '2026-09',
								company: COMPANY_KEY,
								currentTaxableEarnings: '160000',
								grossPay: null,
								professionalTax: null,
							},
						}
					)
				: row
		);
		expectBlockerCodes(
			buildStatutoryPayrollInputs(
				evidenceInput({
					openings: { state: 'read', records: [otherIncomesOnly] },
					recordedSlips: { state: 'read', slips: wrongEmployee },
				})
			),
			'recorded_slip_provenance_mismatch'
		);

		const wrongCompany = provenanceSlips.map((row) =>
			row.slipId === 206
				? {
						...row,
						provenance: row.provenance
							? { ...row.provenance, company: 'Other Company Pvt Ltd' }
							: row.provenance,
					}
				: row
		);
		expectBlockerCodes(
			buildStatutoryPayrollInputs(
				evidenceInput({
					openings: { state: 'read', records: [otherIncomesOnly] },
					recordedSlips: { state: 'read', slips: wrongCompany },
				})
			),
			'recorded_slip_provenance_mismatch'
		);
	});

	function expectBlockerCodes(
		result: StatutoryPayrollInputsResult,
		code: string
	) {
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain(code);
	}

	it('supplies periodic PT prior from frozen gross and tax lines', () => {
		const keralaRecord = {
			...eligibilityRecord,
			eligibility: {
				...eligibilityRecord.eligibility!,
				employmentState: 'Kerala',
			},
		};
		const ptCompany = selectStatutoryCompanySettings(
			[
				{
					...companyRecord,
					settings: {
						...companyRecord.settings!,
						professionalTaxEnabled: true,
					},
				},
			],
			'2026-12-01'
		);
		const december = (slips: RecordedSlipEvidence[]) =>
			evidenceInput({
				period: { startDate: '2026-12-01', endDate: '2026-12-31' },
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[keralaRecord],
					'2026-12-01'
				),
				openings: { state: 'read', records: [otherIncomesOnly] },
				recordedSlips: { state: 'read', slips },
				incomeTax: { kind: 'none' },
			});

		const ready = buildStatutoryPayrollInputs(
			december([
				provenanceSlip(301, '2026-10', '12000', {
					grossPay: '180000',
					professionalTax: '200',
				}),
				provenanceSlip(302, '2026-11', '12000', {
					grossPay: '180000',
					professionalTax: '200',
				}),
			])
		);
		expect(ready.kind).toBe('ready');
		if (ready.kind !== 'ready') return;
		expect(ready.inputs.employee.priorPeriodProfessionalTax).toEqual({
			gross: '360000',
			professionalTax: '400',
		});
		expect(ready.evidence.reconciliation.professionalTax).toMatchObject({
			amount: '400',
			grossAmount: '360000',
			slipIds: [301, 302],
		});

		// A missing frozen gross covers nothing: November gaps, never zero.
		const missingGross = buildStatutoryPayrollInputs(
			december([
				provenanceSlip(301, '2026-10', '12000', {
					grossPay: '180000',
					professionalTax: '200',
				}),
				provenanceSlip(302, '2026-11', '12000', {
					professionalTax: '200',
				}),
			])
		);
		expect(missingGross.kind).toBe('blocked');
		if (missingGross.kind !== 'blocked') return;
		const gap = missingGross.reasons.find(
			({ code, figure }) =>
				code === 'opening_gap' && figure === 'professionalTax'
		);
		expect(gap?.months).toEqual(['2026-11']);
	});

	it('clamps the PT window to employment start and zeroes an absent PT line only on stored agreement', () => {
		const keralaRecord = {
			...eligibilityRecord,
			eligibility: {
				...eligibilityRecord.eligibility!,
				employmentState: 'Kerala',
			},
		};
		const ptCompany = selectStatutoryCompanySettings(
			[
				{
					...companyRecord,
					settings: {
						...companyRecord.settings!,
						professionalTaxEnabled: true,
					},
				},
			],
			'2026-12-01'
		);
		const december = (slips: RecordedSlipEvidence[], joiningDate?: string) =>
			evidenceInput({
				period: { startDate: '2026-12-01', endDate: '2026-12-31' },
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[keralaRecord],
					'2026-12-01'
				),
				openings: { state: 'read', records: [otherIncomesOnly] },
				recordedSlips: { state: 'read', slips },
				incomeTax: { kind: 'none' },
				...(joiningDate
					? {
							employment: {
								state: 'read' as const,
								joiningDate,
								hireDate: null,
								exitDate: null,
								gender: 'Female',
							},
						}
					: {}),
			});

		// Joined 15 Nov: October is pre-employment and never gaps.
		const clamped = buildStatutoryPayrollInputs(
			december(
				[
					provenanceSlip(302, '2026-11', '12000', {
						grossPay: '180000',
						professionalTax: '200',
					}),
				],
				'2026-11-15'
			)
		);
		expect(clamped.kind).toBe('ready');
		if (clamped.kind !== 'ready') return;
		expect(clamped.inputs.employee.priorPeriodProfessionalTax).toEqual({
			gross: '180000',
			professionalTax: '200',
		});

		// Absent PT line (the pinned pipeline emits none at zero) counts as
		// zero only when the stored PT column agrees.
		const absentZero = buildStatutoryPayrollInputs(
			december([
				provenanceSlip(301, '2026-10', '12000', {
					grossPay: '180000',
					professionalTax: '200',
				}),
				provenanceSlip(
					302,
					'2026-11',
					'12000',
					{ grossPay: '180000' },
					{ storedProfessionalTax: '0' }
				),
			])
		);
		expect(absentZero.kind).toBe('ready');
		if (absentZero.kind !== 'ready') return;
		expect(absentZero.inputs.employee.priorPeriodProfessionalTax).toEqual({
			gross: '360000',
			professionalTax: '200',
		});

		const absentDisagrees = buildStatutoryPayrollInputs(
			december([
				provenanceSlip(301, '2026-10', '12000', {
					grossPay: '180000',
					professionalTax: '200',
				}),
				provenanceSlip(
					302,
					'2026-11',
					'12000',
					{ grossPay: '180000' },
					{ storedProfessionalTax: '200' }
				),
			])
		);
		expect(absentDisagrees.kind).toBe('blocked');
		if (absentDisagrees.kind !== 'blocked') return;
		const gap = absentDisagrees.reasons.find(
			({ code, figure }) =>
				code === 'opening_gap' && figure === 'professionalTax'
		);
		expect(gap?.months).toEqual(['2026-11']);
	});
});

describe('buildStatutoryPayrollInputs — fiscal-year boundary', () => {
	it('is ready in April with explicit zero openings and reviewed other incomes', () => {
		const aprilOpening = openingRecord(11, {
			taxableEarningsOpening: null,
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				period: { startDate: '2026-04-01', endDate: '2026-04-30' },
				company: selectStatutoryCompanySettings([companyRecord], '2026-04-01'),
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[eligibilityRecord],
					'2026-04-01'
				),
				openings: { state: 'read', records: [aprilOpening] },
				recordedSlips: { state: 'read', slips: [] },
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.evidence.windowMonths).toEqual([]);
		expect(result.evidence.reconciliation.taxableEarnings).toMatchObject({
			status: 'explicit',
			amount: '0',
		});
		expect(result.evidence.reconciliation.taxDeducted.amount).toBe('0');
	});

	it('starts the window at a mid-fiscal-year joining date', () => {
		const joiningOpening = openingRecord(12, {
			taxableEarningsOpening: {
				amount: '720000',
				coversFromMonth: '2026-06-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: {
				amount: '12000',
				coversFromMonth: '2026-06-01',
				coversThroughMonth: '2026-06-01',
			},
			professionalTaxOpening: null,
			otherIncomes: '5000',
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [joiningOpening] },
				recordedSlips: {
					state: 'read',
					slips: [
						slip(102, '2026-07', '12000'),
						slip(103, '2026-08', '12000'),
						slip(104, '2026-09', '12000'),
					],
				},
				employment: {
					state: 'read',
					joiningDate: '2026-06-15',
					hireDate: '2020-01-01',
					exitDate: null,
					gender: null,
				},
			})
		);

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.evidence.windowMonths).toEqual([
			'2026-06',
			'2026-07',
			'2026-08',
			'2026-09',
		]);
		expect(result.evidence.employment).toMatchObject({
			employmentStart: '2026-06-15',
			employmentStartSource: 'joining_date',
		});
	});

	it('never falls back from an invalid joining date to hire_date', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				employment: {
					state: 'read',
					joiningDate: '2026-02-30',
					hireDate: '2020-01-01',
					exitDate: null,
					gender: null,
				},
			})
		);
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('employment_dates_invalid');
	});
});

describe('buildStatutoryPayrollInputs — eligibility and tax evidence blockers', () => {
	it('blocks each non-reviewed company resolution distinctly', () => {
		const cases: Array<[StatutoryPayrollEvidenceInput['company'], string]> = [
			[{ kind: 'missing', message: 'none' }, 'company_settings_missing'],
			[
				{ kind: 'unreviewed', recordId: 3, message: 'review' },
				'company_settings_unreviewed',
			],
			[
				{ kind: 'ambiguous', recordIds: [3, 4], message: 'two' },
				'company_settings_ambiguous',
			],
			[
				{ kind: 'unavailable', message: 'read failed' },
				'company_settings_unavailable',
			],
		];
		for (const [company, code] of cases) {
			const result = buildStatutoryPayrollInputs(evidenceInput({ company }));
			expect(result.kind).toBe('blocked');
			expect(blockerCodes(result)).toContain(code);
		}
	});

	it('blocks missing other-incomes evidence and ambiguous assertions', () => {
		const noOther = openingRecord(9, {
			...midyearOpening.openings,
			otherIncomes: null,
		});
		const missing = buildStatutoryPayrollInputs(
			evidenceInput({ openings: { state: 'read', records: [noOther] } })
		);
		expect(blockerCodes(missing)).toContain('other_incomes_missing');

		const second = openingRecord(10, {
			taxableEarningsOpening: null,
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '1000',
		});
		const ambiguous = buildStatutoryPayrollInputs(
			evidenceInput({
				openings: { state: 'read', records: [midyearOpening, second] },
			})
		);
		expect(blockerCodes(ambiguous)).toContain('other_incomes_ambiguous');
	});

	it('blocks a slab effective after the period start without inventing a selection', () => {
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				incomeTax: {
					kind: 'configured',
					taxSlab: {
						...INDIA_NEW_TAX_REGIME_2025_2026,
						effectiveFrom: '2026-11-01',
					},
					remainingSubPeriods: { state: 'explicit', amount: '6' },
					taxableEarningCodes: ['TAXABLE'],
					tdsComponentCode: 'INCOME_TAX',
					tdsPrecision: 2,
				},
			})
		);
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('income_tax_slab_not_yet_effective');
	});

	it('needs no openings when income tax is none and Professional Tax is monthly', () => {
		const monthlyCompany = selectStatutoryCompanySettings(
			[
				{
					...companyRecord,
					settings: {
						...companyRecord.settings!,
						professionalTaxEnabled: true,
					},
				},
			],
			'2026-10-01'
		);
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				company: monthlyCompany,
				openings: { state: 'unavailable' },
				recordedSlips: { state: 'unavailable' },
				incomeTax: { kind: 'none' },
			})
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.inputs.incomeTax).toEqual({ kind: 'none' });
		expect(result.inputs.employee.priorPeriodProfessionalTax).toBeUndefined();
	});
});

describe('buildStatutoryPayrollInputs — periodic Professional Tax', () => {
	const keralaEligibility = {
		...eligibilityRecord,
		eligibility: {
			...eligibilityRecord.eligibility!,
			employmentState: 'Kerala',
		},
	};
	const ptCompany = selectStatutoryCompanySettings(
		[
			{
				...companyRecord,
				settings: { ...companyRecord.settings!, professionalTaxEnabled: true },
			},
		],
		'2026-10-01'
	);

	it('supplies an explicit zero PT prior at the start of a new half-year', () => {
		// October opens the Oct–Mar Kerala half-year, so there are no prior
		// PT months to observe; the prior is an explicit zero, not a gap.
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[keralaEligibility],
					'2026-10-01'
				),
			})
		);
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.inputs.employee.priorPeriodProfessionalTax).toEqual({
			gross: '0',
			professionalTax: '0',
		});
		expect(result.evidence.reconciliation.professionalTax).toMatchObject({
			status: 'explicit',
			amount: '0',
			coveredMonths: [],
		});
	});

	it('blocks last half-year PT fragments as outside the current PT window', () => {
		const withPt = openingRecord(9, {
			...midyearOpening.openings,
			professionalTaxOpening: {
				grossAmount: '900000',
				professionalTaxAmount: '4500',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-09-01',
			},
		});
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[keralaEligibility],
					'2026-10-01'
				),
				openings: { state: 'read', records: [withPt] },
			})
		);
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('opening_coverage_outside_window');
	});

	it('requires reviewed PT fragments covering the months already elapsed in the half-year', () => {
		const decOpening = openingRecord(9, {
			taxableEarningsOpening: {
				amount: '1280000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-11-01',
			},
			taxDeductedOpening: {
				amount: '12000',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-05-01',
			},
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		const decSlips = [
			...midyearSlips,
			slip(105, '2026-10', '12000'),
			slip(106, '2026-11', '12000'),
		];
		const december = (
			openings: StatutoryOpeningRecord[]
		): StatutoryPayrollEvidenceInput =>
			evidenceInput({
				period: { startDate: '2026-12-01', endDate: '2026-12-31' },
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[keralaEligibility],
					'2026-12-01'
				),
				openings: { state: 'read', records: openings },
				recordedSlips: { state: 'read', slips: decSlips },
			});

		const blocked = buildStatutoryPayrollInputs(december([decOpening]));
		expect(blocked.kind).toBe('blocked');
		if (blocked.kind !== 'blocked') return;
		const gap = blocked.reasons.find(
			({ code, figure }) =>
				code === 'opening_gap' && figure === 'professionalTax'
		);
		expect(gap?.months).toEqual(['2026-10', '2026-11']);

		const withPt = openingRecord(9, {
			...decOpening.openings,
			professionalTaxOpening: {
				grossAmount: '360000',
				professionalTaxAmount: '1000',
				coversFromMonth: '2026-10-01',
				coversThroughMonth: '2026-11-01',
			},
		});
		const result = buildStatutoryPayrollInputs(december([withPt]));
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.inputs.employee.priorPeriodProfessionalTax).toEqual({
			gross: '360000',
			professionalTax: '1000',
		});
	});

	it('blocks an enabled Professional Tax with no reviewed employment state', () => {
		const noState = {
			...keralaEligibility,
			eligibility: {
				...keralaEligibility.eligibility!,
				employmentState: null,
			},
		};
		const result = buildStatutoryPayrollInputs(
			evidenceInput({
				company: ptCompany,
				employeeEligibility: selectStatutoryEmployeeEligibility(
					[noState],
					'2026-10-01'
				),
			})
		);
		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('professional_tax_state_missing');
	});
});

describe('readStatutoryPayrollInputs — Accent evidence reader', () => {
	beforeEach(() => {
		mocks.execute.mockReset();
		mocks.readCompanyRecords.mockReset();
		mocks.readEmployeeRecords.mockReset();
		mocks.readOpeningRecords.mockReset();
		mocks.readCompanyRecords.mockResolvedValue([companyRecord]);
		mocks.readEmployeeRecords.mockResolvedValue([eligibilityRecord]);
		mocks.readOpeningRecords.mockResolvedValue([midyearOpening]);
	});

	it('reads employment and recorded slips on the caller connection and reconciles', async () => {
		mocks.execute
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
				midyearSlips.map((row) => ({
					id: row.slipId,
					month: `${row.month}-01`,
					tds: row.taxDeducted,
					payment_status: row.paymentStatus,
				})),
			]);

		const result = await readStatutoryPayrollInputs(connection, {
			employeeId: 42,
			companyKey: COMPANY_KEY,
			month: '2026-10',
			incomeTax: {
				kind: 'configured',
				taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
				remainingSubPeriods: { state: 'explicit', amount: '6' },
				taxableEarningCodes: ['TAXABLE'],
				tdsComponentCode: 'INCOME_TAX',
				tdsPrecision: 2,
				dependsOnPaymentDays: false,
			},
		});

		expect(mocks.readCompanyRecords).toHaveBeenCalledWith(
			connection,
			COMPANY_KEY
		);
		expect(mocks.readOpeningRecords).toHaveBeenCalledWith(connection, {
			employeeId: 42,
			fiscalYearStart: '2026-04-01',
		});
		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		expect(result.evidence.reconciliation.taxDeducted).toMatchObject({
			amount: '62000',
			slipIds: [101, 102, 103, 104],
		});
	});

	it('reads frozen provenance figures from authoritative slips', async () => {
		mocks.readOpeningRecords.mockResolvedValue([
			openingRecord(9, {
				taxableEarningsOpening: null,
				taxDeductedOpening: null,
				professionalTaxOpening: null,
				otherIncomes: '0',
			}),
		]);
		const payload = JSON.stringify({
			companyKey: COMPANY_KEY,
			totals: { grossPay: '180000' },
			components: {
				deductions: [{ code: 'Professional_Tax', amount: '200' }],
			},
			statutoryProvenance: {
				grossPay: '180000',
				incomeTax: {
					status: 'calculated',
					currentTaxableEarnings: '160000',
				},
			},
		});
		const rows = [
			{ id: 201, month: '2026-04-01', tds: '6000' },
			{ id: 202, month: '2026-05-01', tds: '6000' },
			{ id: 203, month: '2026-06-01', tds: '14000' },
			{ id: 204, month: '2026-07-01', tds: '12000' },
			{ id: 205, month: '2026-08-01', tds: '12000' },
			{ id: 206, month: '2026-09-01', tds: '12000' },
		];
		mocks.execute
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
				rows.map((row) => ({
					...row,
					payment_status: 'paid',
					run_status: 'finalized',
					provenance_employee_id: 42,
					provenance_month: row.month,
					provenance_payload: payload,
				})),
			]);

		const result = await readStatutoryPayrollInputs(connection, {
			employeeId: 42,
			companyKey: COMPANY_KEY,
			month: '2026-10',
			incomeTax: {
				kind: 'configured',
				taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
				remainingSubPeriods: { state: 'explicit', amount: '6' },
				taxableEarningCodes: ['TAXABLE'],
				tdsComponentCode: 'INCOME_TAX',
				tdsPrecision: 2,
				dependsOnPaymentDays: false,
			},
		});

		expect(result.kind).toBe('ready');
		if (result.kind !== 'ready') return;
		if (result.inputs.incomeTax.kind !== 'configured') return;
		expect(result.inputs.incomeTax.openingTaxableEarnings).toEqual({
			state: 'explicit',
			amount: '960000',
		});
		expect(result.evidence.reconciliation.taxableEarnings).toMatchObject({
			amount: '960000',
			slipIds: [201, 202, 203, 204, 205, 206],
		});
		expect(result.evidence.recordedSlips.used[0]?.provenance).toMatchObject({
			company: COMPANY_KEY,
			currentTaxableEarnings: '160000',
			grossPay: '180000',
			professionalTax: '200',
		});
	});

	it('records a failed slip read as unavailable, never as zero tax', async () => {
		mocks.execute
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
			.mockRejectedValueOnce(new Error('connection lost'));

		const result = await readStatutoryPayrollInputs(connection, {
			employeeId: 42,
			companyKey: COMPANY_KEY,
			month: '2026-10',
			incomeTax: {
				kind: 'configured',
				taxSlab: INDIA_NEW_TAX_REGIME_2025_2026,
				remainingSubPeriods: { state: 'explicit', amount: '6' },
				taxableEarningCodes: ['TAXABLE'],
				tdsComponentCode: 'INCOME_TAX',
				tdsPrecision: 2,
			},
		});

		expect(result.kind).toBe('blocked');
		expect(blockerCodes(result)).toContain('recorded_slips_unavailable');
		expect(result.evidence.recordedSlips.state).toBe('unavailable');
	});

	it('anchors dated selection at a joining date inside the period', async () => {
		mocks.readEmployeeRecords.mockResolvedValue([
			{
				...eligibilityRecord,
				id: 6,
				effectiveFrom: '2026-10-15',
			},
		]);
		mocks.execute
			.mockResolvedValueOnce([
				[
					{
						joining_date: '2026-10-15',
						hire_date: null,
						exit_date: null,
						gender: null,
					},
				],
			])
			.mockResolvedValueOnce([[]]);

		const result = await readStatutoryPayrollInputs(connection, {
			employeeId: 42,
			companyKey: COMPANY_KEY,
			month: '2026-10',
			incomeTax: { kind: 'none' },
		});

		// The 2026-10-15 eligibility covers the joining-date anchor, so the
		// only blockers left are none: company + eligibility resolve.
		expect(result.kind).toBe('ready');
	});
});
