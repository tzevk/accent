// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PayrollCalculationSnapshot } from './PayrollCalculationSnapshot';

/**
 * The value in the visible dt/dd row for a snapshot term. Looking the term
 * up by its exact text and reading its dd keeps each assertion on the
 * amount HR sees in the section rows, distinct from the same values
 * repeated in the full JSON dump.
 */
function visibleValueForTerm(termLabel: string) {
	const row = screen.getByText(termLabel, { exact: true }).closest('div');
	expect(row).not.toBeNull();
	return row?.querySelector('dd')?.textContent;
}

describe('PayrollCalculationSnapshot — inspect the recorded calculation (#510)', () => {
	it('shows the version 1 terms, components and totals HR needs to reconcile', () => {
		render(
			<PayrollCalculationSnapshot
				employeeName="Asha Rao"
				snapshot={{
					version: 1,
					month: '2026-08-01',
					employee_id: 11,
					pay_basis: 'monthly',
					salary_profile: {
						id: 3,
						source: 'employee_salary_profile',
						effective_from: '2026-08-01',
						effective_to: null,
					},
					pay_terms: {
						pay_basis: 'monthly',
						monthly_earnings: '40000.00',
						hourly_wage: null,
						overtime_rate: '300.00',
					},
					totals: { gross: '40600.00', net_pay: '40000.00' },
				}}
			/>
		);

		expect(
			screen.getByRole('heading', {
				name: /^Calculation snapshot — Asha Rao$/,
			})
		).toBeTruthy();
		const summaryLine = screen.getByText(
			/Recorded calculation snapshot version 1/
		);
		expect(summaryLine.textContent).toContain('Pay basis: monthly');
		expect(visibleValueForTerm('pay_basis')).toBe('monthly');
		expect(visibleValueForTerm('monthly_earnings')).toBe('40000.00');
		expect(visibleValueForTerm('gross')).toBe('40600.00');
		expect(visibleValueForTerm('net_pay')).toBe('40000.00');
		// The full recorded snapshot stays inspectable, not just the summary.
		expect(screen.getByText(/"pay_basis": "monthly"/)).toBeTruthy();
	});

	it('parses a snapshot stored as a JSON string', () => {
		render(
			<PayrollCalculationSnapshot
				snapshot={JSON.stringify({
					version: 1,
					pay_basis: 'hourly',
					totals: { gross: '2200.00' },
				})}
			/>
		);

		expect(
			screen.getByRole('heading', { name: /^Calculation snapshot$/ })
		).toBeTruthy();
		// Exact text matches only the visible pay-basis value, not the
		// JSON dump that also contains "hourly".
		expect(screen.getByText('hourly', { exact: true })).toBeTruthy();
		expect(visibleValueForTerm('gross')).toBe('2200.00');
		expect(screen.getByText(/"pay_basis": "hourly"/)).toBeTruthy();
	});

	it('shows each traced payroll adjustment with its original slip and reason (#515)', () => {
		render(
			<PayrollCalculationSnapshot
				employeeName="Asha Rao"
				snapshot={{
					version: 1,
					pay_basis: 'monthly',
					adjustments: [
						{
							code: 'payroll_adjustment',
							label: 'Payroll adjustment',
							amount: -500,
							adjustment_id: 41,
							original_slip_id: 99,
							target_month: '2026-08-01',
							reason: 'Loan recovered twice',
							created_by: 5,
						},
					],
					totals: { gross: '39500.00', adjustment_amount: -500 },
				}}
			/>
		);

		expect(screen.getByText(/Payroll adjustments/)).toBeTruthy();
		// The reason also appears in the full JSON dump below, so the visible
		// adjustment line is proven by presence, not uniqueness.
		expect(
			screen.getAllByText(/Loan recovered twice/).length
		).toBeGreaterThan(0);
		expect(screen.getByText(/Original slip #99/)).toBeTruthy();
		expect(visibleValueForTerm('adjustment_amount')).toBe('-500');
	});

	it('flags a Payroll Slip with no snapshot as an older draft', () => {
		render(<PayrollCalculationSnapshot snapshot={null} />);

		expect(
			screen.getByRole('heading', { name: /^Calculation snapshot$/ })
		).toBeTruthy();
		expect(
			screen.getByText(
				/No calculation snapshot is recorded for this Payroll Slip\./
			)
		).toBeTruthy();
		expect(
			screen.getByText(
				/It is an older draft: regenerate it explicitly before finalizing\./
			)
		).toBeTruthy();
	});

	it('flags a snapshot from an older version instead of presenting it as current', () => {
		render(
			<PayrollCalculationSnapshot snapshot={{ version: 0, pay_basis: 'monthly' }} />
		);

		expect(
			screen.getByRole('heading', { name: /^Calculation snapshot$/ })
		).toBeTruthy();
		expect(
			screen.getByText(
				/calculated with snapshot version 0, not the current version 1\./
			)
		).toBeTruthy();
	});
});
