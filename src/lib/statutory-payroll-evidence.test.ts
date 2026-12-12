import { describe, expect, it } from 'vitest';
import {
	selectStatutoryCompanySettings,
	selectStatutoryEmployeeEligibility,
	statutoryCompanySettingsSchema,
	statutoryEmployeeEligibilitySchema,
	statutoryOpeningsSchema,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibilityRecord,
} from './statutory-payroll-evidence';

const companyRecord = (
	overrides: Partial<StatutoryCompanySettingsRecord> = {}
): StatutoryCompanySettingsRecord => ({
	id: 3,
	companyKey: 'Accent Techno Solutions Pvt Ltd',
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	settings: {
		epfEnabled: true,
		esicEnabled: true,
		professionalTaxEnabled: true,
		lwfEnabled: false,
		multiCompanyEnabled: false,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 2,
	...overrides,
});

const employeeRecord = (
	overrides: Partial<StatutoryEmployeeEligibilityRecord> = {}
): StatutoryEmployeeEligibilityRecord => ({
	id: 5,
	employeeId: 42,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	eligibility: {
		epfApplicable: true,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		lwfExempted: false,
		employmentState: 'Karnataka',
		vpf: null,
	},
	reviewedBy: 7,
	reviewedAt: '2026-04-02 10:00:00',
	version: 1,
	...overrides,
});

describe('statutory evidence schemas', () => {
	it('requires the per-company row statement when multi-company is enabled', () => {
		const base = {
			epfEnabled: true,
			esicEnabled: true,
			professionalTaxEnabled: true,
			lwfEnabled: false,
			multiCompanyEnabled: true,
		};
		expect(statutoryCompanySettingsSchema.safeParse(base).success).toBe(false);
		expect(
			statutoryCompanySettingsSchema.safeParse({
				...base,
				companyConfigured: false,
			}).success
		).toBe(true);
	});

	it('accepts an explicit zero opening and rejects reversed coverage', () => {
		const explicitZero = statutoryOpeningsSchema.parse({
			taxableEarningsOpening: {
				amount: '0',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0',
		});
		expect(explicitZero.taxableEarningsOpening?.amount).toBe('0');

		expect(
			statutoryOpeningsSchema.safeParse({
				taxableEarningsOpening: {
					amount: '100',
					coversFromMonth: '2026-09-01',
					coversThroughMonth: '2026-04-01',
				},
				taxDeductedOpening: null,
				professionalTaxOpening: null,
				otherIncomes: null,
			}).success
		).toBe(false);
	});

	it('rejects negative, three-decimal, and mid-month opening amounts', () => {
		for (const amount of ['-100', '100.123', '1,000', '']) {
			expect(statutoryAmountRejected(amount)).toBe(true);
		}
		expect(
			statutoryOpeningsSchema.safeParse({
				taxableEarningsOpening: {
					amount: '100',
					coversFromMonth: '2026-04-15',
					coversThroughMonth: '2026-09-01',
				},
				taxDeductedOpening: null,
				professionalTaxOpening: null,
				otherIncomes: null,
			}).success
		).toBe(false);
	});

	it('requires a recorded employment state or an explicit null', () => {
		const base = {
			epfApplicable: true,
			contributeOnActualPfWage: false,
			isPersonWithDisability: false,
			lwfExempted: false,
			vpf: null,
		};
		expect(
			statutoryEmployeeEligibilitySchema.safeParse({
				...base,
				employmentState: '',
			}).success
		).toBe(false);
		expect(
			statutoryEmployeeEligibilitySchema.parse({
				...base,
				employmentState: null,
			}).employmentState
		).toBeNull();
	});
});

function statutoryAmountRejected(amount: string): boolean {
	return (
		statutoryOpeningsSchema.safeParse({
			taxableEarningsOpening: {
				amount,
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: null,
		}).success === false
	);
}

describe('dated selection', () => {
	it('selects the one reviewed company record covering the date', () => {
		const result = selectStatutoryCompanySettings(
			[companyRecord()],
			'2026-10-01'
		);
		expect(result.kind).toBe('reviewed');
		if (result.kind !== 'reviewed') return;
		expect(result.record).toMatchObject({ id: 3, version: 2, reviewedBy: 7 });
	});

	it('reports missing, unreviewed, and ambiguous covers distinctly', () => {
		expect(selectStatutoryCompanySettings([], '2026-10-01').kind).toBe(
			'missing'
		);
		expect(
			selectStatutoryCompanySettings(
				[companyRecord({ settings: null, reviewedBy: null, reviewedAt: null })],
				'2026-10-01'
			)
		).toMatchObject({ kind: 'unreviewed', recordId: 3 });
		expect(
			selectStatutoryCompanySettings(
				[companyRecord(), companyRecord({ id: 4 })],
				'2026-10-01'
			)
		).toMatchObject({ kind: 'ambiguous', recordIds: [3, 4] });
	});

	it('never lets a later record fill an earlier gap', () => {
		const result = selectStatutoryCompanySettings(
			[companyRecord({ effectiveFrom: '2026-11-01' })],
			'2026-10-01'
		);
		expect(result.kind).toBe('missing');
	});

	it('selects employee eligibility with the same rules', () => {
		expect(
			selectStatutoryEmployeeEligibility([employeeRecord()], '2026-10-01').kind
		).toBe('reviewed');
		expect(
			selectStatutoryEmployeeEligibility(
				[
					employeeRecord({
						eligibility: null,
						reviewedBy: null,
						reviewedAt: null,
					}),
				],
				'2026-10-01'
			)
		).toMatchObject({ kind: 'unreviewed', recordId: 5 });
		expect(selectStatutoryEmployeeEligibility([], '2026-10-01').kind).toBe(
			'missing'
		);
	});
});
