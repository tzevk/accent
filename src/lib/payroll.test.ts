import { describe, expect, it } from 'vitest';
import { recordedSlipComponents, slipAbsentDaysLabel } from './payroll';

/**
 * One recorded Payroll Slip, read through every output (dashboard, employee
 * view, individual and bulk PDFs, Excel). February is read exactly like any
 * other month (#513): the stored PT ₹200 stands — no reader re-prices it to
 * a flat ₹300 — and deductions/net are the stored ₹6,600 / ₹46,150.
 *
 * Stored money: earnings ₹52,750 (components below, overtime ₹2,000 from the
 * snapshot and the ₹750 signed adjustment included), deductions ₹6,600 at
 * the stored PT, net ₹46,150.
 */
const FEBRUARY_SLIP = {
	id: 5,
	month: '2026-02-01',
	employee_id: 41,
	basic: '30000.00',
	da: '0.00',
	da_used: '0.00',
	hra: '10000.00',
	conveyance: '5000.00',
	call_allowance: '5000.00',
	other_allowances: '0.00',
	bonus: '0.00',
	incentive: '0.00',
	// New slips persist the overtime RATE here; the amount lives in the snapshot.
	ot_rate: '250.00',
	total_earnings: '52750.00',
	gross: '52750.00',
	pf_employee: '3600.00',
	esic_employee: '0.00',
	pt: '200.00',
	mlwf: '25.00',
	lwf: '0.00',
	tds: '1000.00',
	retention: '0.00',
	// Loan ₹1,000 + advance ₹500 + other ₹175, as the stored column holds them.
	other_deductions: '1675.00',
	total_deductions: '6600.00',
	net_pay: '46150.00',
	adjustment_amount: '750.00',
	pf_employer: '1800.00',
	esic_employer: '375.00',
	mlwf_employer: '25.00',
	insurance: '100.00',
	gratuity: '1442.00',
	pf_admin: '180.00',
	edli: '90.00',
	total_employer_contributions: '4012.00',
	employer_cost: '56762.00',
	calculation_snapshot: {
		version: 1,
		earnings: { overtime_amount: 2000 },
		deductions: { loan_recovery: 1000, advance_deduction: 500 },
		recoveries: [
			{ code: 'loan_recovery', label: 'Loan recovery', amount: 1000 },
			{ code: 'advance_deduction', label: 'Advance deduction', amount: 500 },
			{ code: 'other_deductions', label: 'Other deductions', amount: 175 },
		],
		adjustments: [
			{
				code: 'payroll_adjustment',
				label: 'Arrears correction',
				amount: 750,
				adjustment_id: 9,
				original_slip_id: 3,
				target_month: '2026-02-01',
				reason: 'Missed arrears',
				created_by: 2,
			},
		],
		totals: { adjustment_amount: 750 },
		employer_contributions: {
			pf_employer: 1800,
			esic_employer: 375,
			mlwf_employer: 25,
			insurance: 100,
			gratuity: 1442,
			pf_admin: 180,
			edli: 90,
			total_employer_contributions: 4012,
		},
	},
};

interface ComponentRows {
	earnings: Array<{ code: string; amount: number }>;
	deductions: Array<{ code: string; amount: number }>;
}

const amountOf = (components: ComponentRows, code: string) =>
	components.earnings
		.concat(components.deductions)
		.find((row) => row.code === code)?.amount;

describe('slipAbsentDaysLabel — printed absent days follow the recorded slip', () => {
	it('uses the recorded days_absent instead of treating unpaid partial-month days as absences', () => {
		expect(
			slipAbsentDaysLabel({
				standard_working_days: 25,
				payable_days: 12,
				days_absent: 0,
			})
		).toBe('0.0');
		expect(
			slipAbsentDaysLabel({
				standard_working_days: 25,
				payable_days: 20,
				days_absent: '5.0',
			})
		).toBe('5.0');
	});

	it('keeps the legacy difference when an older slip has no recorded days_absent', () => {
		expect(
			slipAbsentDaysLabel({
				standard_working_days: 26,
				payable_days: 24.5,
			})
		).toBe('1.5');
	});
});

describe('recordedSlipComponents — February reads stored amounts verbatim (#513)', () => {
	it('keeps a February slip whose stored PT is not ₹300 at its stored PT, deductions and net', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);

		expect(components.pt).toBe(200);
		expect(amountOf(components, 'pt')).toBe(200);
		expect(components.gross).toBe(52750);
		expect(components.deductionsTotal).toBe(6600);
		expect(components.net).toBe(46150);
	});

	it('reads the identical stored figures outside February', () => {
		const components = recordedSlipComponents({
			...FEBRUARY_SLIP,
			month: '2026-08-01',
		});

		expect(components.pt).toBe(200);
		expect(components.deductionsTotal).toBe(6600);
		expect(components.net).toBe(46150);
	});

	it('keeps a stored February PT of ₹300 because it is stored, not because February', () => {
		const components = recordedSlipComponents({
			...FEBRUARY_SLIP,
			pt: '300.00',
			total_deductions: '6700.00',
			net_pay: '46050.00',
		});

		expect(components.pt).toBe(300);
		expect(components.deductionsTotal).toBe(6700);
		expect(components.net).toBe(46050);
	});
});

describe('recordedSlipComponents — stored components without repricing (#513)', () => {
	it('splits loan, advance and other deductions from the snapshot recoveries, inside the stored total', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);

		expect(components.loanRecovery).toBe(1000);
		expect(components.advanceDeduction).toBe(500);
		expect(components.otherDeductions).toBe(175);
		expect(amountOf(components, 'loan_recovery')).toBe(1000);
		expect(amountOf(components, 'advance_deduction')).toBe(500);
		expect(amountOf(components, 'other_deductions')).toBe(175);
		expect(amountOf(components, 'tds')).toBe(1000);
	});

	it('reads the overtime AMOUNT the snapshot recorded, never the persisted overtime rate', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);

		expect(components.overtimeAmount).toBe(2000);
		expect(amountOf(components, 'overtime')).toBe(2000);
	});

	it('shows the signed adjustment once, from the durable column, already inside gross', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);

		expect(components.adjustmentAmount).toBe(750);
		expect(amountOf(components, 'adjustments')).toBe(750);
		expect(components.adjustments).toEqual([
			expect.objectContaining({
				code: 'payroll_adjustment',
				label: 'Arrears correction',
				amount: 750,
				adjustment_id: 9,
			}),
		]);
		// The earnings components reconcile to the stored gross with the
		// adjustment counted once — it is not added on top of the total.
		const earningsSum = components.earnings.reduce(
			(sum, row) => sum + row.amount,
			0
		);
		expect(earningsSum).toBe(components.gross);
	});

	it('falls back to the snapshot adjustments when the column predates #515', () => {
		const { adjustment_amount, ...legacyRow } = FEBRUARY_SLIP;
		const components = recordedSlipComponents({
			...legacyRow,
			calculation_snapshot: {
				...FEBRUARY_SLIP.calculation_snapshot,
				adjustments: [
					{ code: 'correction', label: 'Correction', amount: -250 },
				],
				totals: {},
			},
		});

		expect(components.adjustmentAmount).toBe(-250);
	});

	it('reads employer contributions and employer cost as stored', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);

		expect(components.totalEmployerContributions).toBe(4012);
		expect(components.employerCost).toBe(56762);
		expect(components.employer.pf_employer).toBe(1800);
		expect(components.employer.gratuity).toBe(1442);
	});

	it('derives employer cost from gross plus contributions only when the stored cost is absent', () => {
		const { employer_cost, ...row } = FEBRUARY_SLIP;
		const components = recordedSlipComponents(row);

		expect(components.employerCost).toBe(56762);
	});
});

describe('recordedSlipComponents — basis earnings lines (#509/#513)', () => {
	it('shows hourly regular pay as its own line so earnings sum to gross', () => {
		const components = recordedSlipComponents({
			...FEBRUARY_SLIP,
			basic: '0.00',
			hra: '0.00',
			conveyance: '0.00',
			call_allowance: '0.00',
			total_earnings: '39000.00',
			gross: '39000.00',
			adjustment_amount: '0.00',
			calculation_snapshot: {
				version: 1,
				pay_basis: 'hourly',
				earnings: { hourly_regular_amount: 38400, overtime_amount: 600 },
				deductions: { loan_recovery: 0, advance_deduction: 0 },
				adjustments: [],
				totals: { adjustment_amount: 0 },
			},
		});
		expect(components.earnings).toContainEqual({
			code: 'hourly_regular',
			label: 'HOURLY REGULAR PAY',
			amount: 38400,
		});
		const earningsSum = components.earnings.reduce(
			(sum, row) => sum + row.amount,
			0
		);
		expect(earningsSum).toBe(components.gross);
	});

	it('shows single-component monthly earnings as its own line so earnings sum to gross', () => {
		const components = recordedSlipComponents({
			...FEBRUARY_SLIP,
			basic: '0.00',
			hra: '0.00',
			conveyance: '0.00',
			call_allowance: '0.00',
			total_earnings: '31500.00',
			gross: '31500.00',
			adjustment_amount: '0.00',
			calculation_snapshot: {
				version: 1,
				pay_basis: 'monthly',
				monthly_preview: {
					components: [{ code: 'monthly_earnings', label: 'Monthly earnings' }],
				},
				earnings: { monthly_earnings_prorated: 31500, overtime_amount: 0 },
				deductions: { loan_recovery: 0, advance_deduction: 0 },
				adjustments: [],
				totals: { adjustment_amount: 0 },
			},
		});
		expect(components.earnings).toContainEqual({
			code: 'monthly_earnings',
			label: 'MONTHLY EARNINGS',
			amount: 31500,
		});
		const earningsSum = components.earnings.reduce(
			(sum, row) => sum + row.amount,
			0
		);
		expect(earningsSum).toBe(components.gross);
	});

	it('does not add a basis line when monthly components already price the heads', () => {
		const components = recordedSlipComponents(FEBRUARY_SLIP);
		expect(components.earnings.map((row) => row.code)).not.toContain(
			'monthly_earnings'
		);
		expect(components.earnings.map((row) => row.code)).not.toContain(
			'hourly_regular'
		);
	});
});

describe('recordedSlipComponents — legacy slips without a snapshot (#513)', () => {
	const LEGACY_SLIP = {
		...FEBRUARY_SLIP,
		month: '2026-08-01',
		ot_rate: '600.00',
		loan: '1000.00',
		advance: '500.00',
		calculation_snapshot: null,
		adjustment_amount: undefined,
	};

	it('reads the legacy OT amount column and the loan/advance fields older readers supplied', () => {
		const components = recordedSlipComponents(LEGACY_SLIP);

		expect(components.overtimeAmount).toBe(600);
		expect(components.loanRecovery).toBe(1000);
		expect(components.advanceDeduction).toBe(500);
		// The stored other_deductions column held loan + advance + other, so the
		// remainder is the other ₹175 — the three lines sum back to the column.
		expect(components.otherDeductions).toBe(175);
		expect(components.adjustmentAmount).toBe(0);
	});

	it('takes loan and advance from the recorded salary context when the slip carries neither', () => {
		const components = recordedSlipComponents({
			...LEGACY_SLIP,
			loan: undefined,
			advance: undefined,
			other_deductions: '500.00',
			salary_context: {
				agreement_source: 'employee_salary_profile',
				profile: {
					loan_active: 1,
					loan_amount_per_month: '500.00',
					advance_active: 0,
					advance_amount: '0.00',
				},
			},
		});

		expect(components.loanRecovery).toBe(500);
		expect(components.advanceDeduction).toBe(0);
		expect(components.otherDeductions).toBe(0);
	});

	it('accepts a JSON-string snapshot, the shape a raw mysql2 row can carry', () => {
		const components = recordedSlipComponents({
			...FEBRUARY_SLIP,
			calculation_snapshot: JSON.stringify(FEBRUARY_SLIP.calculation_snapshot),
		});

		expect(components.overtimeAmount).toBe(2000);
		expect(components.loanRecovery).toBe(1000);
	});
});
