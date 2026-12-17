// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import CashVoucherForm, {
	normalizeStoredLineItems,
	type VoucherFormData,
	type VoucherLineItem,
} from './CashVoucherForm';

vi.mock('./cash-voucher.css', () => ({}));

const formData: VoucherFormData = {
	voucher_number: 'C-10/001',
	voucher_date: '2026-10-22',
	paid_to: 'VIJAY GOTHAL',
	project_number: '',
	payment_mode: 'cash',
	total_amount: 535,
	amount_in_words: 'Five Hundred Thirty Five Rupees Only',
	prepared_by: 'Accent Admin',
	checked_by: 'Harshada Vajranti',
	approved_by: 'Santosh Mestry',
	receiver_signature: '',
};

function renderForm(
	lineItems: VoucherLineItem[],
	options: {
		employees?: { value: string; label: string }[];
		accountHeads?: { value: string; label: string }[];
		descriptions?: { value: string; label: string }[];
	} = {}
) {
	return render(
		<CashVoucherForm
			mode="edit"
			formData={formData}
			setFormData={vi.fn()}
			lineItems={lineItems}
			setLineItems={vi.fn()}
			employeeOptions={options.employees ?? []}
			projectOptions={[]}
			accountHeadOptions={options.accountHeads ?? []}
			descriptionOptions={options.descriptions ?? []}
			saving={false}
			onSubmit={vi.fn()}
			onCancel={vi.fn()}
		/>
	);
}

describe('normalizeStoredLineItems', () => {
	it('parses stored JSON text and array responses', () => {
		const stored = [
			{
				sr_no: 1,
				bill_date: '2026-10-14',
				bill_no: '',
				account_head: 'Staff Welfare Expenses',
				amount_rs: '535',
				amount_ps: '',
				description: 'Being cash paid for evening snacks for staff',
			},
		];
		expect(normalizeStoredLineItems(stored)).toEqual(stored);
		expect(normalizeStoredLineItems(JSON.stringify(stored))).toEqual(stored);
	});

	it('returns no rows for missing or invalid stored data', () => {
		expect(normalizeStoredLineItems(null)).toEqual([]);
		expect(normalizeStoredLineItems(undefined)).toEqual([]);
		expect(normalizeStoredLineItems('not json')).toEqual([]);
	});
});

describe('CashVoucherForm', () => {
	it('shows stored line items and keeps inactive master values visible', () => {
		renderForm(
			normalizeStoredLineItems([
				{
					sr_no: 1,
					bill_date: '2026-10-14',
					bill_no: 'B-17',
					account_head: 'Staff Welfare Expenses',
					amount_rs: '535',
					amount_ps: '25',
					description: 'Being cash paid for evening snacks for staff',
				},
			])
		);

		expect(screen.getByLabelText('Bill date for item 1')).toHaveValue(
			'2026-10-14'
		);
		expect(screen.getByLabelText('Bill no. for item 1')).toHaveValue('B-17');
		expect(screen.getByLabelText('Rupees (Rs) for item 1')).toHaveValue(535);
		expect(screen.getByLabelText('Paise (Ps) for item 1')).toHaveValue(25);
		expect(
			screen.getByRole('button', { name: 'Item 1 account head' })
		).toHaveTextContent('Staff Welfare Expenses');
		expect(
			screen.getByRole('button', { name: 'Item 1 description' })
		).toHaveTextContent('Being cash paid for evening snacks for staff');
		expect(screen.getByRole('button', { name: 'Paid to' })).toHaveTextContent(
			'VIJAY GOTHAL'
		);
	});

	it('shows placeholders so empty cells read as editable fields', () => {
		renderForm([
			{
				sr_no: 1,
				bill_date: '',
				bill_no: '',
				account_head: '',
				amount_rs: '',
				amount_ps: '',
				description: '',
			},
		]);

		expect(screen.getByLabelText('Bill no. for item 1')).toHaveAttribute(
			'placeholder',
			'Bill no.'
		);
		expect(screen.getByLabelText('Rupees (Rs) for item 1')).toHaveAttribute(
			'placeholder',
			'0'
		);
		expect(screen.getByLabelText('Paise (Ps) for item 1')).toHaveAttribute(
			'placeholder',
			'00'
		);
	});
});
