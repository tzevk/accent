import { describe, expect, it } from 'vitest';

import { prepareFrappeIncomeTax } from './frappe-history';
import {
	buildDraftAdjustmentContext,
	computeDraftFingerprint,
	parseFrappeSlipSnapshot,
	repriceWithOverrideFromSnapshot,
	type FrappeDraftSlipRow,
} from './frappe-draft-adjustment';
import { priceFrappePayroll, type FrappePricingInput } from './frappe-price';

type Priced = ReturnType<typeof priceFrappePayroll>;

const calendar = {
	totalWorkingDays: 26,
	paymentDays: 26,
	partialEmployment: false,
	unpaidDays: 0,
	endDate: '2026-02-28',
};

const plainInput: FrappePricingInput = {
	employeeId: 7,
	month: '2026-02-01',
	periodEnd: '2026-02-28',
	employmentStart: '2026-01-01',
	employmentEnd: null,
	profileId: 27,
	terms: {
		basis: 'monthly',
		components: [
			{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 30_000 },
			{ name: 'HRA', abbreviation: 'H', type: 'earning', amount: 10_000 },
			{
				name: 'Loan Recovery',
				abbreviation: 'LR',
				type: 'deduction',
				amount: 1_000,
			},
			{
				name: 'Advance',
				abbreviation: 'ADV',
				type: 'deduction',
				amount: 2_000,
			},
		],
	},
	timesheet: null,
	calendar,
	india: null,
	incomeTax: null,
};

const indiaInput: FrappePricingInput = {
	...plainInput,
	terms: {
		basis: 'monthly',
		components: [
			{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 15_000 },
			{ name: 'HRA', abbreviation: 'H', type: 'earning', amount: 10_000 },
			{
				name: 'Loan Recovery',
				abbreviation: 'LR',
				type: 'deduction',
				amount: 1_000,
			},
		],
	},
	india: {
		enableEsic: true,
		enableProfessionalTax: true,
		employmentState: 'Maharashtra',
		gender: 'Female',
	},
};

function slipRowOf(
	priced: Priced,
	overrides: Record<string, unknown> = {}
): FrappeDraftSlipRow {
	return {
		id: 55,
		employee_id: 7,
		month: '2026-02-01',
		payment_status: 'pending',
		frappe_snapshot: priced.frappe_snapshot,
		frappe_submitted_at: null,
		salary_profile_id: 27,
		gross: priced.gross,
		ctc_used: priced.ctc_used,
		basis_hours: priced.basis_hours,
		hourly_rate: priced.hourly_rate,
		logged_hours: priced.logged_hours,
		da_used: priced.da_used,
		da: priced.da,
		basic: priced.basic,
		hra: priced.hra,
		conveyance: priced.conveyance,
		call_allowance: priced.call_allowance,
		other_allowances: priced.other_allowances,
		bonus: priced.bonus,
		incentive: priced.incentive,
		ot_rate: priced.ot_rate,
		total_earnings: priced.total_earnings,
		pf_employee: priced.pf_employee,
		esic_employee: priced.esic_employee,
		pt: priced.pt,
		mlwf: priced.mlwf,
		retention: priced.retention,
		lwf: priced.lwf,
		tds: priced.tds,
		other_deductions: priced.other_deductions,
		total_deductions: priced.total_deductions,
		net_pay: priced.net_pay,
		pf_employer: priced.pf_employer,
		esic_employer: priced.esic_employer,
		mlwf_employer: priced.mlwf_employer,
		insurance: priced.insurance,
		gratuity: priced.gratuity,
		pf_admin: priced.pf_admin,
		edli: priced.edli,
		total_employer_contributions: priced.total_employer_contributions,
		employer_cost: priced.employer_cost,
		full_month_gross: priced.full_month.gross,
		standard_working_days: priced.attendance.standard_working_days,
		days_present: priced.attendance.days_present,
		days_absent: priced.attendance.days_absent,
		days_leave: priced.attendance.days_leave,
		payable_days: priced.attendance.payable_days,
		lop_days: priced.attendance.lop_days,
		overtime_hours: priced.attendance.overtime_hours,
		...overrides,
	};
}

const overrideOf = (
	componentType: 'earning' | 'deduction',
	name: string,
	abbreviation: string,
	amount: number
) => ({ componentType, name, abbreviation, amount });

const seamInput = (
	priced: Priced,
	override: ReturnType<typeof overrideOf>
) => ({
	snapshot: parseFrappeSlipSnapshot(priced.frappe_snapshot),
	slip: slipRowOf(priced),
	override,
	reason: 'Reviewed against the loan statement',
	actorId: 99,
	now: new Date('2026-12-15T10:00:00.000Z'),
});

describe('frozen-input draft repricing', () => {
	it('reprices a plain earning edit from the stored rows and appends the adjustment', () => {
		const priced = priceFrappePayroll(plainInput);
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('earning', 'Basic', 'B', 31_000))
		);
		expect(repriced.figures).toMatchObject({
			gross: 41_000,
			basic: 31_000,
			hra: 10_000,
			total_deductions: 3_000,
			net_pay: 38_000,
		});
		const snapshot = repriced.snapshot as {
			earnings: { name: string; amount: number }[];
			adjustments: Record<string, unknown>[];
		};
		expect(snapshot.earnings.find((row) => row.name === 'Basic')?.amount).toBe(
			31_000
		);
		expect(snapshot.adjustments).toEqual([
			{
				action: 'adjust_component',
				component_type: 'earning',
				component_name: 'Basic',
				component_abbreviation: 'B',
				previous_amount: 30_000,
				new_amount: 31_000,
				reason: 'Reviewed against the loan statement',
				adjusted_by: 99,
				adjusted_at: '2026-12-15T10:00:00.000Z',
			},
		]);
	});

	it('reprices a non-statutory deduction on an India slip without touching statutory or tax evidence', () => {
		const priced = priceFrappePayroll(indiaInput);
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('deduction', 'Loan Recovery', 'LR', 1_500))
		);
		expect(repriced.figures).toMatchObject({
			gross: priced.gross,
			pf_employee: priced.pf_employee,
			esic_employee: priced.esic_employee,
			pt: priced.pt,
			tds: priced.tds,
			total_deductions: priced.total_deductions + 500,
			net_pay: priced.net_pay - 500,
		});
		const snapshot = repriced.snapshot as {
			statutoryEvidence: unknown;
			incomeTaxEvidence: unknown;
		};
		expect(snapshot.statutoryEvidence).toEqual(
			priced.frappe_snapshot.statutoryEvidence
		);
		expect(snapshot.incomeTaxEvidence).toEqual(
			priced.frappe_snapshot.incomeTaxEvidence
		);
	});

	it('keeps loan and advance inside other_deductions, matching the priced definition', () => {
		const priced = priceFrappePayroll(plainInput);
		expect(priced.other_deductions).toBe(3_000);
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('deduction', 'Loan Recovery', 'LR', 1_500))
		);
		expect(repriced.figures.other_deductions).toBe(3_500);
		expect(repriced.figures.net_pay).toBe(priced.net_pay - 500);
	});

	it('reprices an earning edit through India calculations from frozen inputs', () => {
		const priced = priceFrappePayroll(indiaInput);
		expect(priced.esic_employee).toBe(112.5);
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('earning', 'Basic', 'B', 16_000))
		);
		expect(repriced.figures).toMatchObject({
			gross: 26_000,
			basic: 16_000,
			esic_employee: 120,
			esic_employer: 520,
			pt: 300,
			net_pay: priced.net_pay + 692.5,
		});
	});

	it('reprices an earning edit through income tax identically to direct pricing', () => {
		const incomeTax = prepareFrappeIncomeTax(
			{
				slab: { slabs: [{ fromAmount: 0, percent: 10 }] },
				opening: {
					throughMonth: '2026-01',
					taxableEarnings: 80_000,
					taxDeducted: 7_000,
				},
			},
			[],
			'2026-02-01',
			'2025-01-01',
			null
		);
		const priced = priceFrappePayroll({ ...plainInput, incomeTax });
		expect(priced.frappe_snapshot.incomeTaxEvidence).not.toBeNull();
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('earning', 'Basic', 'B', 31_000))
		);
		const direct = priceFrappePayroll(
			{ ...plainInput, incomeTax },
			{
				overrides: [
					{
						componentType: 'earning',
						name: 'Basic',
						abbreviation: 'B',
						amount: 31_000,
					},
				],
			}
		);
		expect(repriced.figures).toMatchObject({
			gross: direct.gross,
			tds: direct.tds,
			net_pay: direct.net_pay,
		});
		expect(direct.tds).toBeGreaterThan(0);
		const snapshot = repriced.snapshot as {
			pricingInput?: Record<string, unknown>;
			adjustments?: Record<string, unknown>[];
		};
		expect(snapshot.pricingInput).toEqual(priced.frappe_snapshot.pricingInput);
		expect(
			snapshot.pricingInput && 'adjustments' in snapshot.pricingInput
		).toBe(false);
		expect(snapshot.adjustments).toHaveLength(1);
	});

	it('reprices an earning edit beside a statutory structure row from the frozen terms', () => {
		const priced = priceFrappePayroll({
			...plainInput,
			terms: {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 30_000 },
					{
						name: 'Provident Fund',
						abbreviation: 'PF',
						type: 'deduction',
						amount: 3_600,
					},
				],
			},
		});
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('earning', 'Basic', 'B', 31_000))
		);
		expect(repriced.figures).toMatchObject({
			gross: 31_000,
			pf_employee: 3_600,
			net_pay: 27_400,
		});
	});
});

describe('component identity and eligibility', () => {
	it('refuses a statutory deduction line', () => {
		const priced = priceFrappePayroll(indiaInput);
		expect(() =>
			repriceWithOverrideFromSnapshot(
				seamInput(
					priced,
					overrideOf('deduction', 'Employee State Insurance', '', 100)
				)
			)
		).toThrow(
			expect.objectContaining({ code: 'statutory_component_not_editable' })
		);
	});

	it('refuses correction-sourced, statistical and excluded lines', () => {
		const priced = priceFrappePayroll(plainInput);
		const withRows = (row: Record<string, unknown>) =>
			parseFrappeSlipSnapshot({
				...priced.frappe_snapshot,
				earnings: [
					...priced.frappe_snapshot.earnings.map((entry) => ({ ...entry })),
					{
						name: 'Arrears',
						abbreviation: 'ARR',
						amount: 500,
						defaultAmount: 0,
						excludeFromTotal: false,
						taxable: true,
						...row,
					},
				],
			});
		const attempt = (snapshot: ReturnType<typeof withRows>) =>
			repriceWithOverrideFromSnapshot({
				snapshot,
				slip: slipRowOf(priced),
				override: overrideOf('earning', 'Arrears', 'ARR', 600),
				reason: 'test',
				actorId: 99,
				now: new Date(),
			});
		expect(() => attempt(withRows({ additionalSalary: '9' }))).toThrow(
			expect.objectContaining({ code: 'correction_component_not_editable' })
		);
		expect(() => attempt(withRows({ statistical: true }))).toThrow(
			expect.objectContaining({ code: 'statistical_component_not_editable' })
		);
		expect(() => attempt(withRows({ excludeFromTotal: true }))).toThrow(
			expect.objectContaining({ code: 'excluded_component_not_editable' })
		);
	});

	it('refuses missing and ambiguous identities', () => {
		const priced = priceFrappePayroll(plainInput);
		expect(() =>
			repriceWithOverrideFromSnapshot(
				seamInput(priced, overrideOf('earning', 'Missing', 'M', 1))
			)
		).toThrow(
			expect.objectContaining({ status: 404, code: 'component_not_found' })
		);
		const duplicated = parseFrappeSlipSnapshot({
			...priced.frappe_snapshot,
			earnings: [
				...priced.frappe_snapshot.earnings.map((entry) => ({ ...entry })),
				{
					name: 'Basic',
					abbreviation: 'B',
					amount: 1,
					defaultAmount: 1,
					excludeFromTotal: false,
					taxable: true,
				},
			],
		});
		expect(() =>
			repriceWithOverrideFromSnapshot({
				snapshot: duplicated,
				slip: slipRowOf(priced),
				override: overrideOf('earning', 'Basic', 'B', 2),
				reason: 'test',
				actorId: 99,
				now: new Date(),
			})
		).toThrow(
			expect.objectContaining({ status: 409, code: 'component_ambiguous' })
		);
	});

	it('refuses an unsupported snapshot', () => {
		expect(() => parseFrappeSlipSnapshot({ version: 2, earnings: [] })).toThrow(
			expect.objectContaining({ code: 'snapshot_invalid' })
		);
		expect(() => parseFrappeSlipSnapshot('not json')).toThrow(
			expect.objectContaining({ code: 'snapshot_invalid' })
		);
	});
});

describe('frozen-input availability', () => {
	it('keeps Maharashtra LWF figures identical when a deduction is repriced', () => {
		const priced = priceFrappePayroll({
			...indiaInput,
			month: '2026-06-01',
			periodEnd: '2026-06-30',
			terms: {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 15_000 },
					{
						name: 'Loan Recovery',
						abbreviation: 'LR',
						type: 'deduction',
						amount: 1_000,
					},
				],
			},
			india: { enableLwf: true, employmentState: 'Maharashtra' },
		});
		const repriced = repriceWithOverrideFromSnapshot(
			seamInput(priced, overrideOf('deduction', 'Loan Recovery', 'LR', 1_500))
		);
		expect(repriced.figures.mlwf).toBe(priced.mlwf);
		expect(repriced.figures.mlwf_employer).toBe(priced.mlwf_employer);
		expect(repriced.figures.net_pay).toBe(priced.net_pay - 500);
	});

	it('refuses every edit when the snapshot carries no frozen pricing inputs', () => {
		const priced = priceFrappePayroll(plainInput);
		const { pricingInput: _dropped, ...legacy } = priced.frappe_snapshot;
		const snapshot = parseFrappeSlipSnapshot(legacy);
		for (const override of [
			overrideOf('earning', 'Basic', 'B', 31_000),
			overrideOf('deduction', 'Loan Recovery', 'LR', 1_500),
		]) {
			expect(() =>
				repriceWithOverrideFromSnapshot({
					snapshot,
					slip: slipRowOf(priced),
					override,
					reason: 'test',
					actorId: 99,
					now: new Date(),
				})
			).toThrow(expect.objectContaining({ code: 'pricing_input_unavailable' }));
		}
	});
});

describe('fingerprint and read context', () => {
	it('is stable for the same draft and changes with figures or payment state', () => {
		const priced = priceFrappePayroll(plainInput);
		const row = slipRowOf(priced);
		const snapshot = parseFrappeSlipSnapshot(priced.frappe_snapshot);
		const fingerprint = computeDraftFingerprint(row, snapshot);
		expect(computeDraftFingerprint(row, snapshot)).toBe(fingerprint);
		expect(
			computeDraftFingerprint({ ...row, net_pay: priced.net_pay + 1 }, snapshot)
		).not.toBe(fingerprint);
		expect(
			computeDraftFingerprint({ ...row, payment_status: 'paid' }, snapshot)
		).not.toBe(fingerprint);
	});

	it('marks lines editable with named refusals and blocks submitted/paid/legacy slips', () => {
		const priced = priceFrappePayroll(indiaInput);
		const context = buildDraftAdjustmentContext(slipRowOf(priced));
		expect(context.fingerprint).not.toBeNull();
		expect(context.blockers).toEqual([]);
		expect(context.earning_edit_refusal_code).toBeNull();
		const byName = new Map(
			context.components.map((entry) => [entry.component_name, entry])
		);
		expect(byName.get('Loan Recovery')).toMatchObject({
			editable: true,
			refusal_code: null,
		});
		expect(byName.get('Basic')).toMatchObject({
			editable: true,
			refusal_code: null,
		});
		expect(byName.get('Employee State Insurance')).toMatchObject({
			editable: false,
			refusal_code: 'statutory_component_not_editable',
		});

		const submitted = buildDraftAdjustmentContext(
			slipRowOf(priced, { frappe_submitted_at: '2026-12-15 10:00:00' })
		);
		expect(submitted.blockers).toEqual(['slip_submitted']);
		expect(
			submitted.components.find(
				(entry) => entry.component_name === 'Loan Recovery'
			)
		).toMatchObject({ editable: false, refusal_code: 'slip_submitted' });
		expect(
			buildDraftAdjustmentContext(slipRowOf(priced, { payment_status: 'paid' }))
				.blockers
		).toEqual(['slip_paid']);
		const legacy = buildDraftAdjustmentContext(
			slipRowOf(priced, { frappe_snapshot: null })
		);
		expect(legacy.blockers).toEqual(['not_frappe_priced']);
		expect(legacy.fingerprint).toBeNull();
		expect(legacy.components).toEqual([]);
	});
});
