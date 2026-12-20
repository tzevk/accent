// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PayrollSlipDocument from './PayrollSlipDocument';

/**
 * The printable slip must reconcile with the dashboard, both PDFs and the
 * Excel sheet (#513): February reads at its stored PT ₹200 (never re-priced
 * to ₹300), the overtime amount the snapshot recorded (not the persisted
 * overtime rate), loan/advance/other recoveries split from the snapshot,
 * the signed adjustment inside gross, and employer contributions/cost.
 */
const FEBRUARY_SLIP = {
	id: 5,
	month: '2026-02-01',
	employee_name: 'Asha Rao',
	designation: 'Engineer',
	department: 'Engineering',
	joining_date: '2024-04-01',
	standard_working_days: 26,
	payable_days: 26,
	pl_total: 21,
	pl_used: 0,
	pl_balance: 21,
	lop_days: '0.0',
	payment_mode: 'NEFT',
	basic: 30000,
	da: 0,
	basic_plus_da_source: 30000,
	hra: '10000.00',
	conveyance: '5000.00',
	call_allowance: '5000.00',
	other_allowances: '0.00',
	paid_holiday: '0.00',
	bonus: '0.00',
	incentive: '0.00',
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
			},
		],
		totals: { adjustment_amount: 750 },
	},
};

/** Text of the table row carrying this exact component label. */
function rowTextFor(label: string) {
	const cell = screen.getByText(label, { exact: true });
	const row = cell.closest('tr');
	expect(row).not.toBeNull();
	return row?.textContent ?? '';
}

describe('PayrollSlipDocument — recorded amounts reconcile (#513)', () => {
	it('shows the stored February PT and stored net verbatim', () => {
		render(<PayrollSlipDocument slip={FEBRUARY_SLIP} />);

		expect(rowTextFor('PROFESSIONAL TAX')).toContain('200');
		expect(rowTextFor('NET SALARY PAYABLE')).toContain('46150.00');
		expect(rowTextFor('GROSS EARNING')).toContain('52750.00');
		expect(rowTextFor('TOTAL DEDUCTION')).toContain('6600.00');
	});

	it('shows the recorded overtime amount and the signed adjustment line', () => {
		render(<PayrollSlipDocument slip={FEBRUARY_SLIP} />);

		expect(rowTextFor('OT AMOUNT')).toContain('2000');
		expect(rowTextFor('ADJUSTMENTS')).toContain('750');
	});

	it('splits loan, advance and other deductions from the recorded recoveries', () => {
		render(<PayrollSlipDocument slip={FEBRUARY_SLIP} />);

		expect(rowTextFor('LOAN')).toContain('1000');
		expect(rowTextFor('ADVANCE')).toContain('500');
		expect(rowTextFor('OTHER DEDUCTIONS')).toContain('175');
	});

	it('prints the recorded absent days for a partial-month slip, not unpaid days outside employment', () => {
		render(
			<PayrollSlipDocument
				slip={{
					...FEBRUARY_SLIP,
					standard_working_days: 25,
					payable_days: 12,
					days_absent: 0,
				}}
			/>
		);

		const row = screen.getByText(/ABSENT DAYS/).closest('tr');
		expect(row?.textContent).toContain('0.0');
		expect(row?.textContent).not.toContain('13.0');
	});

	it('shows employer contribution and employer cost from the stored columns', () => {
		render(<PayrollSlipDocument slip={FEBRUARY_SLIP} />);

		expect(rowTextFor('EMPLOYER CONTRIBUTION')).toContain('4012');
		expect(rowTextFor('EMPLOYER COST')).toContain('56762');
	});

	it('shows the rounded TDS entry with the unrounded calculation beside it', () => {
		render(
			<PayrollSlipDocument
				slip={{
					...FEBRUARY_SLIP,
					tds: '10000.00',
					calculation_snapshot: {
						...FEBRUARY_SLIP.calculation_snapshot,
						income_tax: {
							tds: 10000,
							tds_unrounded: 10249.27,
							tds_base: 129024.6,
							tds_rounding: 'nearest_100',
							tds_percentage: 7.75,
						},
					},
				}}
			/>
		);

		const row = rowTextFor('TAX DEDUCTED AT SOURCE');
		expect(row).toContain('10000.00');
		expect(row).toContain('calc 10249.27');
	});
});
