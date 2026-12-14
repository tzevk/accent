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
		summary: { headcount: 3, paid_slips: 1, unpaid_net_pay: 68800 },
		month: 'April 2044',
		paymentDate: '2044-04-30',
		busy: false,
		onConfirm,
		onCancel,
	};
	const { rerender } = render(<PayrollPaymentConfirmation {...props} />);
	expect(screen.getByText(/2 unpaid slips/)).toBeTruthy();
	expect(screen.getByText(/68,800/)).toBeTruthy();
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
