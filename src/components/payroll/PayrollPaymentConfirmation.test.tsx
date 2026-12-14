// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { PayrollPaymentConfirmation } from './PayrollPaymentConfirmation';

it('requires acknowledgement of the whole batch even after one individual payment', async () => {
	const user = userEvent.setup();
	const onConfirm = vi.fn();
	const onCancel = vi.fn();
	const props = {
		summary: {
			headcount: 3,
			paid_slips: 1,
			unpaid_net_pay: 68800,
			regular_payment: {
				headcount: 3,
				paid_slips: 1,
				unpaid_net_pay: 68800,
				outstanding: [
					{ id: 2, name: 'Ravi Kumar', employee_code: 'EMP012' },
					{ id: 3, name: null, employee_code: null },
				],
			},
		},
		month: 'April 2044',
		paymentDate: '2044-04-30',
		busy: false,
		onConfirm,
		onCancel,
	};
	const { rerender } = render(<PayrollPaymentConfirmation {...props} />);
	expect(screen.getByText(/2 unpaid slips/)).toBeTruthy();
	expect(screen.getByText(/68,800/)).toBeTruthy();
	// The batch names exactly the regular slips it will pay.
	expect(screen.getByText(/Ravi Kumar \(EMP012\)/)).toBeTruthy();
	expect(screen.getByText(/Slip #3/)).toBeTruthy();
	expect(
		screen.getByText(
			/Already paid: 1. Payment dates and references stay unchanged/
		)
	).toBeTruthy();
	const confirm = () => screen.getByRole('button', { name: 'Mark month paid' });
	await user.click(confirm());
	expect(onConfirm).not.toHaveBeenCalled();
	await user.click(screen.getByRole('checkbox', { name: /2 remaining slips/ }));
	await user.keyboard('{Escape}');
	expect(onCancel).toHaveBeenCalledOnce();
	rerender(<PayrollPaymentConfirmation key="reopened" {...props} />);
	expect(confirm().hasAttribute('disabled')).toBe(true);
	await user.click(screen.getByRole('checkbox'));
	await user.click(confirm());
	expect(onConfirm).toHaveBeenCalledOnce();
});

it('quotes regular payment only and keeps deputation slips out of the batch (#520)', async () => {
	const onConfirm = vi.fn();
	const onCancel = vi.fn();
	render(
		<PayrollPaymentConfirmation
			summary={{
				headcount: 4,
				paid_slips: 1,
				unpaid_net_pay: 999999,
				regular_payment: {
					headcount: 2,
					paid_slips: 1,
					unpaid_net_pay: 500,
					outstanding: [{ id: 2, name: 'Ravi Kumar', employee_code: 'EMP012' }],
				},
			}}
			month="August 2026"
			paymentDate="2026-09-05"
			busy={false}
			onConfirm={onConfirm}
			onCancel={onCancel}
		/>
	);

	expect(screen.getByText(/1 unpaid slip/)).toBeTruthy();
	expect(screen.getByText(/500/)).toBeTruthy();
	expect(screen.queryByText(/999,999/)).toBeNull();
	expect(screen.getByText(/Ravi Kumar \(EMP012\)/)).toBeTruthy();
	expect(screen.getByText(/paid separately after client receipt/)).toBeTruthy();
	expect(screen.getByText(/Already paid: 1\./)).toBeTruthy();
});
