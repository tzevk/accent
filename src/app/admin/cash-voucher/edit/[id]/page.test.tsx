// @vitest-environment jsdom
import type * as ReactNamespace from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('react', async (importOriginal) => {
	const actual = await importOriginal<typeof ReactNamespace>();
	return {
		...actual,
		use: (value: unknown) =>
			value && typeof (value as Promise<unknown>).then === 'function'
				? { id: '75' }
				: actual.use(value as never),
	};
});
vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		user: { id: 1, full_name: 'Accent Admin', username: 'admin' },
		loading: false,
	}),
}));
vi.mock('@/components/Navbar', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({
	useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}));
vi.mock('../../cash-voucher.css', () => ({}));

import EditCashVoucherPage from './page';

const voucher = {
	id: 75,
	voucher_number: 'C-10/001',
	voucher_date: '2026-10-22',
	paid_to: 'VIJAY GOTHAL',
	project_number: null,
	payment_mode: 'cash',
	total_amount: '535.00',
	amount_in_words: 'Rs Five Hundred Thirty Five Only',
	prepared_by: 'Accent Admin',
	checked_by: 'Harshada Vajranti',
	approved_by_name: 'Santosh Mestry',
	receiver_signature: '',
	description: null,
	notes: null,
	line_items: JSON.stringify([
		{
			sr_no: 1,
			bill_date: '2026-10-14',
			bill_no: '',
			account_head: 'Staff Welfare Expenses',
			amount_rs: '535',
			amount_ps: '',
			description: 'Being cash paid for evening snacks for staff',
		},
	]),
};

function jsonResponse(payload: unknown) {
	return Promise.resolve({ json: () => Promise.resolve(payload) });
}

describe('EditCashVoucherPage', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('hydrates stored header and line items from the API', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) => {
				if (url === '/api/admin/cash-vouchers/75')
					return jsonResponse({ success: true, data: voucher });
				if (url === '/api/employee-master/list')
					return jsonResponse({
						success: true,
						data: [{ id: 1, full_name: 'VIJAY GOTHAL' }],
					});
				if (url === '/api/masters/account-heads')
					return jsonResponse({
						success: true,
						data: [
							{
								id: 4,
								account_head_name: 'Staff Welfare Expenses',
								is_active: 1,
							},
						],
					});
				if (url === '/api/masters/descriptions')
					return jsonResponse({
						success: true,
						data: [
							{
								id: 11,
								description_name:
									'Being cash paid for evening snacks for staff',
								is_active: 1,
							},
						],
					});
				return jsonResponse({ success: true, data: [] });
			})
		);

		render(<EditCashVoucherPage params={Promise.resolve({ id: '75' })} />);

		expect(await screen.findByLabelText('Voucher number')).toHaveValue(
			'C-10/001'
		);
		expect(screen.getByLabelText('Bill date for item 1')).toHaveValue(
			'2026-10-14'
		);
		expect(screen.getByLabelText('Rupees (Rs) for item 1')).toHaveValue(535);
		expect(
			screen.getByRole('button', { name: 'Item 1 account head' })
		).toHaveTextContent('Staff Welfare Expenses');
		expect(
			screen.getByRole('button', { name: 'Item 1 description' })
		).toHaveTextContent('Being cash paid for evening snacks for staff');
		expect(await screen.findByText('₹535.00')).toBeInTheDocument();
		expect(
			await screen.findByText('Rs Five Hundred Thirty Five Only')
		).toBeInTheDocument();
	});
});
