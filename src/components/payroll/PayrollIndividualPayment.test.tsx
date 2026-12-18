// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPut: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.apiGet,
	apiPut: mocks.apiPut,
}));

const { PayrollIndividualPayment } = await import('./PayrollIndividualPayment');

const SLIPS = [
	{
		id: 42,
		employee_id: 7,
		employee_name: 'Asha Rao',
		employee_code: 'EMP007',
		month: '2026-08-01',
		payment_status: 'pending',
		payment_date: null,
	},
	{
		id: 43,
		employee_id: 8,
		employee_name: 'Ravi Kumar',
		employee_code: 'EMP008',
		month: '2026-08-01',
		payment_status: 'paid',
		payment_date: '2026-09-01',
	},
	{
		// Deputation slip (#520): unpaid, but regular payment never offers it.
		id: 44,
		employee_id: 9,
		employee_name: 'Deepa Nair',
		employee_code: 'EMP009',
		month: '2026-08-01',
		payment_status: 'pending',
		payment_date: null,
		calculation_snapshot: {
			deputation: {
				deployment_id: 5,
				project_id: 9,
				report_id: 21,
				report_fingerprint: 'abc123',
				confirmed_hours: 40,
				work_month: '2026-08-01',
			},
		},
	},
];

beforeEach(() => {
	vi.resetAllMocks();
	mocks.apiGet.mockResolvedValue({ success: true, data: SLIPS });
});

describe('PayrollIndividualPayment — dated payment for one slip (#514)', () => {
	it('records a dated payment for the picked unpaid slip only', async () => {
		mocks.apiPut.mockResolvedValue({ success: true });
		const { promise, resolve: finishRefresh } = Promise.withResolvers<void>();
		const onRecorded = vi.fn(() => promise);
		render(
			<PayrollIndividualPayment month="2026-08-01" onRecorded={onRecorded} />
		);

		await screen.findByRole('option', { name: /Asha Rao/ });
		// The already-paid colleague is not offered for a second payment.
		expect(screen.queryByRole('option', { name: /Ravi Kumar/ })).toBeNull();
		// Neither is the unpaid deputation colleague (#520).
		expect(screen.queryByRole('option', { name: /Deepa Nair/ })).toBeNull();

		await userEvent.selectOptions(screen.getByLabelText('Employee'), '42');
		await userEvent.clear(screen.getByLabelText('Payment date'));
		await userEvent.type(screen.getByLabelText('Payment date'), '2026-09-05');
		await userEvent.click(
			screen.getByRole('button', { name: 'Record individual payment' })
		);

		await waitFor(() => expect(mocks.apiPut).toHaveBeenCalledTimes(1));
		expect(mocks.apiPut).toHaveBeenCalledWith('/api/payroll/slips', {
			id: 42,
			payment_status: 'paid',
			payment_date: '2026-09-05',
		});
		await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1));
		expect(screen.queryByText(/Recorded payment/)).toBeNull();
		expect(
			screen
				.getByRole('button', { name: 'Recording…' })
				.hasAttribute('disabled')
		).toBe(true);
		finishRefresh();
		expect(
			await screen.findByText(/Recorded payment for Asha Rao/i)
		).toBeTruthy();
	});

	it('says deputation slips await separate payment when no regular slip is payable (#520)', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: [SLIPS[2], SLIPS[1]],
		});
		render(<PayrollIndividualPayment month="2026-08-01" />);

		expect(
			await screen.findByText(/paid separately after client receipt/)
		).toBeTruthy();
		expect(screen.queryByLabelText('Employee')).toBeNull();
		expect(screen.queryByText(/All Payroll Slips.*are paid/)).toBeNull();
	});

	it('shows the server refusal and keeps the slip payable', async () => {
		mocks.apiPut.mockRejectedValue(new Error('Payroll Run is not finalized'));
		render(<PayrollIndividualPayment month="2026-08-01" />);

		await screen.findByRole('option', { name: /Asha Rao/ });
		await userEvent.selectOptions(screen.getByLabelText('Employee'), '42');
		await userEvent.click(
			screen.getByRole('button', { name: 'Record individual payment' })
		);

		expect(
			await screen.findByText(/Payroll Run is not finalized/)
		).toBeTruthy();
		expect(screen.getByLabelText('Employee')).toBeTruthy();
	});
});
