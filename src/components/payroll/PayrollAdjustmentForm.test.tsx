// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.apiGet,
	apiPost: mocks.apiPost,
}));

const { PayrollAdjustmentForm } =
	await import('./PayrollAdjustmentForm');

const PAID_SLIP = {
	id: 99,
	employee_id: 7,
	employee_name: 'Asha Rao',
	employee_code: 'EMP007',
	month: '2026-07-01',
	net_pay: '40000.00',
	payment_status: 'paid',
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.apiGet.mockImplementation(async (url: string) => {
		if (url === '/api/payroll/slips') {
			return { success: true, data: [PAID_SLIP] };
		}
		if (url === '/api/payroll/adjustments') {
			return { success: true, data: [] };
		}
		return { success: true, data: [] };
	});
});

describe('PayrollAdjustmentForm — signed correction from a paid slip (#515)', () => {
	it('posts a negative traced adjustment with one idempotency key and surfaces an unavailable destination', async () => {
		mocks.apiPost.mockResolvedValue({
			success: true,
			data: {
				id: 41,
				original_slip_id: 99,
				employee_id: 7,
				target_month: '2026-08-01',
				amount: -500,
				reason: 'Loan recovered twice',
				destination: {
					status: 'unavailable',
					code: 'employee_departed',
					message: 'Asha Rao left before August 2026, so no later Payroll Slip can carry this adjustment.',
				},
			},
		});
		render(<PayrollAdjustmentForm targetMonth="2026-08-01" />);

		// The paid-slip picker is populated from the paid listing.
		await screen.findByRole('option', { name: /Asha Rao/ });
		await userEvent.selectOptions(
			screen.getByLabelText('Original paid Payroll Slip'),
			'99'
		);
		await userEvent.clear(screen.getByLabelText('Adjustment amount'));
		await userEvent.type(
			screen.getByLabelText('Adjustment amount'),
			'-500'
		);
		await userEvent.type(
			screen.getByLabelText('Reason'),
			'Loan recovered twice'
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Record payroll adjustment' })
		);

		await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1));
		const [url, body] = mocks.apiPost.mock.calls[0];
		expect(url).toBe('/api/payroll/adjustments');
		expect(body).toMatchObject({
			original_slip_id: 99,
			target_month: '2026-08-01',
			amount: -500,
			reason: 'Loan recovered twice',
		});
		expect(body.idempotency_key).toEqual(expect.any(String));
		expect(body.idempotency_key.length).toBeGreaterThan(0);

		// Recorded but with no eligible destination: HR sees the reason
		// instead of the correction vanishing.
		expect(
			await screen.findByText(/no later Payroll Slip can carry this adjustment/)
		).toBeTruthy();
	});

	it('keeps the same idempotency key when a failed submission is retried', async () => {
		mocks.apiPost
			.mockRejectedValueOnce(new Error('Network down'))
			.mockResolvedValueOnce({
				success: true,
				data: {
					id: 42,
					amount: 250,
					destination: { status: 'available', code: null, message: null },
				},
			});
		render(<PayrollAdjustmentForm targetMonth="2026-08-01" />);

		await screen.findByRole('option', { name: /Asha Rao/ });
		await userEvent.selectOptions(
			screen.getByLabelText('Original paid Payroll Slip'),
			'99'
		);
		await userEvent.clear(screen.getByLabelText('Adjustment amount'));
		await userEvent.type(screen.getByLabelText('Adjustment amount'), '250');
		await userEvent.type(
			screen.getByLabelText('Reason'),
			'July overtime missed'
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Record payroll adjustment' })
		);
		expect(await screen.findByText(/Network down/)).toBeTruthy();

		await userEvent.click(
			screen.getByRole('button', { name: 'Record payroll adjustment' })
		);
		await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(2));
		const firstKey = mocks.apiPost.mock.calls[0][1].idempotency_key;
		const secondKey = mocks.apiPost.mock.calls[1][1].idempotency_key;
		expect(secondKey).toBe(firstKey);
	});

	it('lists recorded adjustments, naming those without an eligible destination', async () => {
		mocks.apiGet.mockImplementation(async (url: string) => {
			if (url === '/api/payroll/slips') {
				return { success: true, data: [PAID_SLIP] };
			}
			return {
				success: true,
				data: [
					{
						id: 41,
						employee_name: 'Asha Rao',
						employee_code: 'EMP007',
						original_month: '2026-07-01',
						target_month: '2026-08-01',
						amount: -500,
						reason: 'Loan recovered twice',
						applied_slip_id: null,
						destination: {
							status: 'unavailable',
							code: 'employee_departed',
							message: 'Asha Rao left before August 2026.',
						},
					},
				],
			};
		});
		render(<PayrollAdjustmentForm targetMonth="2026-08-01" />);

		expect(
			await screen.findByText(/Loan recovered twice/)
		).toBeTruthy();
		expect(
			screen.getByText(/left before August 2026/)
		).toBeTruthy();
	});
});
