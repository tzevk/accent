// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import PayrollCorrections from './PayrollCorrections';

const mocks = vi.hoisted(() => ({
	mockApiGet: vi.fn(),
	mockApiPost: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.mockApiGet,
	apiPost: mocks.mockApiPost,
}));

const SLIP = {
	id: 55,
	month: '2026-08-01',
	submitted_at: '2026-09-01 10:00:00',
	payment_status: 'paid',
	corrections: [
		{
			id: 12,
			payroll_slip_id: 55,
			employee_id: 7,
			employee_name: 'Asha Rao',
			employee_code: 'EMP007',
			source_month: '2026-08-01',
			component: 'basic',
			component_kind: 'earning',
			amount: '-500.00',
			reason: 'Recovery approved by finance',
			evidence: 'Approval 42',
			status: 'pending',
			destination_month: '2026-10-01',
			created_at: '2026-12-08 10:00:00',
			additional_salary: {
				id: 21,
				status: 'pending',
				settlement_state: 'finance_settlement',
				settlement_reason: 'former_employee',
				destination_month: '2026-10-01',
				component: 'basic',
				component_kind: 'earning',
				amount: '-500.00',
			},
		},
	],
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.mockApiPost.mockResolvedValue({
		success: true,
		duplicate: false,
		data: {
			correction: { id: 13 },
			additional_salary: { destination_month: '2026-11-01' },
		},
	});
});

afterEach(cleanup);

describe('PayrollCorrections — published slip and finance queue (#495)', () => {
	it('refuses the form on a draft slip and names the draft rule', () => {
		const { container, queryByRole } = render(
			<PayrollCorrections slip={{ id: 56, submitted_at: null }} />
		);

		expect(container.textContent).toContain('Corrections become available');
		expect(queryByRole('button', { name: 'Record correction' })).toBeNull();
	});

	it('refuses the form on a submitted but unpaid slip', () => {
		const { container, queryByRole } = render(
			<PayrollCorrections
				slip={{
					id: 57,
					submitted_at: '2026-09-01 10:00:00',
					payment_status: 'pending',
				}}
			/>
		);

		expect(container.textContent).toContain('reopened and redone');
		expect(queryByRole('button', { name: 'Record correction' })).toBeNull();
	});

	it('keeps a pre-#494 paid slip correctable without submitted_at', () => {
		const { queryByRole } = render(
			<PayrollCorrections slip={{ id: 58, payment_status: 'paid' }} />
		);

		expect(queryByRole('button', { name: 'Record correction' })).not.toBeNull();
	});

	it('shows recorded corrections and their finance-settlement state', () => {
		const { container } = render(<PayrollCorrections slip={SLIP} />);

		const text = container.textContent ?? '';
		expect(text).toContain('Recovery approved by finance');
		expect(text).toContain('Finance settlement');
		expect(text).toContain('Targets October 2026');
	});

	it('records the signed correction with the session API and one idempotency key', async () => {
		const onChanged = vi.fn();
		const { getByLabelText, getByRole, container } = render(
			<PayrollCorrections slip={SLIP} onChanged={onChanged} />
		);

		fireEvent.change(getByLabelText('Signed amount'), {
			target: { value: '-750.00' },
		});
		fireEvent.change(getByLabelText('Reason'), {
			target: { value: 'Overpaid allowance' },
		});
		fireEvent.change(getByLabelText('Evidence'), {
			target: { value: 'Approval 77' },
		});
		fireEvent.click(getByRole('button', { name: 'Record correction' }));

		await waitFor(() => expect(mocks.mockApiPost).toHaveBeenCalledTimes(1));
		const [url, body] = mocks.mockApiPost.mock.calls[0];
		expect(url).toBe('/api/payroll/corrections');
		expect(body).toMatchObject({
			slip_id: 55,
			amount: '-750.00',
			reason: 'Overpaid allowance',
			evidence: 'Approval 77',
		});
		expect(String(body.idempotency_key).length).toBeGreaterThanOrEqual(8);
		await waitFor(() =>
			expect(container.textContent).toContain(
				'Correction recorded for November 2026'
			)
		);
		expect(onChanged).toHaveBeenCalled();
	});
});
