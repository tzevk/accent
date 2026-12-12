// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import PayrollSlipDocument from './PayrollSlipDocument';

const BASE_SLIP = {
	id: 31,
	month: '2026-08-01',
	employee_id: 7,
	employee_name: 'Asha Rao',
	designation: 'Senior Engineer',
	department: 'Engineering',
	standard_working_days: '24.00',
	payable_days: '24.00',
	basic: '18000.00',
	da: '0.00',
	da_used: '0.00',
	hra: '6000.00',
	conveyance: '3000.00',
	call_allowance: '3000.00',
	other_allowances: '0.00',
	bonus: '0.00',
	incentive: '0.00',
	total_earnings: '31299.99',
	total_deductions: '0.00',
	net_pay: '31299.99',
	ctc_used: '26000.00',
	basis_hours: '208.00',
	logged_hours: '104.33',
	hourly_rate: '125.00',
	pl_total: 21,
	pl_used: 0,
	pl_balance: 21,
};

afterEach(cleanup);

describe('PayrollSlipDocument — recorded Pay Basis evidence', () => {
	it('prints the hourly wage and Payable Hours instead of the legacy CTC row', () => {
		const { container } = render(
			<PayrollSlipDocument
				slip={{
					...BASE_SLIP,
					pay_basis: 'hourly',
					agreed_hourly_wage: '300.00',
					payable_hours: '104.3333',
					timesheet_submission_id: 51,
					timesheet_submission_version: 2,
				}}
			/>
		);

		const text = container.textContent ?? '';
		expect(text).toContain('AGREED HOURLY WAGE');
		expect(text).toContain('PAYABLE HOURS');
		expect(text).toContain('104.3333');
		expect(text).toContain('v2');
		// The legacy CTC-derived arithmetic is not shown for a priced hourly slip.
		expect(text).not.toContain('BASIS HOURS');
		expect(text).not.toContain('HOURS LOGGED');
		expect(text).not.toContain('HOURLY RATE');
	});

	it('keeps the legacy CTC row for a slip with no recorded Pay Basis', () => {
		const { container } = render(
			<PayrollSlipDocument slip={{ ...BASE_SLIP, pay_basis: null }} />
		);

		const text = container.textContent ?? '';
		expect(text).toContain('CTC');
		expect(text).toContain('BASIS HOURS');
		expect(text).toContain('HOURS LOGGED');
		expect(text).not.toContain('PAYABLE HOURS');
	});

	it('prints recorded zero proration days instead of blank cells', () => {
		const { container } = render(
			<PayrollSlipDocument
				slip={{
					...BASE_SLIP,
					pay_basis: 'monthly',
					agreed_monthly_gross: '52000.00',
					month_working_days: '24.00',
					employment_working_days: '24.00',
					unpaid_leave_days: '0.00',
					paid_working_days: '24.00',
				}}
			/>
		);

		const text = container.textContent ?? '';
		expect(text).toMatch(/MONTH WORKING DAYS :24/);
		expect(text).toMatch(/PAID WORKING DAYS :24/);
		expect(text).toMatch(/EMPLOYMENT WORKING DAYS :24/);
		expect(text).toMatch(/UNPAID LEAVE DAYS :0(?:\D|$)/);
	});

	it('shows a genuine zero-wage hourly draft as zero, not blank', () => {
		const { container } = render(
			<PayrollSlipDocument
				slip={{
					...BASE_SLIP,
					pay_basis: 'hourly',
					agreed_hourly_wage: '300.00',
					payable_hours: '0.0000',
					total_earnings: '0.00',
					net_pay: '0.00',
				}}
			/>
		);

		expect(container.textContent).toMatch(/PAYABLE HOURS :0(?:\D|$)/);
	});
});

describe('PayrollSlipDocument — Additional Salary lines (#496)', () => {
	it('prints the original Employee, source month, and signed line above the totals', () => {
		const { container } = render(
			<PayrollSlipDocument
				slip={{
					...BASE_SLIP,
					additional_salaries: [
						{
							id: 77,
							employee_name: 'Asha Rao',
							source_month: '2026-05-01',
							component: 'basic',
							component_kind: 'earning',
							amount: '500.00',
						},
						{
							id: 78,
							employee_name: 'Asha Rao',
							source_month: '2026-06-01',
							component: 'pf_employee',
							component_kind: 'deduction',
							amount: '-100.00',
						},
					],
				}}
			/>
		);

		const text = container.textContent ?? '';
		expect(text).toContain('ADDITIONAL SALARY FROM PAYROLL CORRECTIONS');
		expect(text).toContain('Asha Rao');
		expect(text).toContain('May 2026');
		expect(text).toContain('June 2026');
		expect(text).toContain('Basic');
		expect(text).toContain('PF (employee)');
		expect(text).toContain('₹500.00');
		expect(text).toContain('-₹100.00');
	});
});
