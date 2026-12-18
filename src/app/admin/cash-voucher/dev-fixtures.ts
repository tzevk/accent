import type { VoucherFormData, VoucherLineItem } from './CashVoucherForm';

export type DevVoucherMode = 'demo' | 'worst' | 'empty' | 'one' | 'thousand';

export interface DevVoucherFixture {
	formData: VoucherFormData;
	lineItems: VoucherLineItem[];
}

export interface DevVoucherFixtureOptions {
	preparedBy?: string;
	today?: string;
}

const EMPTY_FORM_DATA: VoucherFormData = {
	voucher_number: '',
	voucher_date: '',
	paid_to: '',
	project_number: '',
	payment_mode: 'cash',
	total_amount: 0,
	amount_in_words: '',
	prepared_by: '',
	checked_by: '',
	approved_by: '',
	receiver_signature: '',
	description: '',
	notes: '',
};

function withRowNumbers(items: VoucherLineItem[]): VoucherLineItem[] {
	return items.map((item, index) => ({ ...item, sr_no: index + 1 }));
}

function totalOf(items: VoucherLineItem[]): number {
	const paise = items.reduce((sum, item) => {
		const rupees = Math.round(Number(item.amount_rs || 0) * 100);
		const fraction = Math.round(Number(item.amount_ps || 0));
		return sum + rupees + fraction;
	}, 0);
	return paise / 100;
}

function fixture(
	formData: Partial<VoucherFormData>,
	lineItems: VoucherLineItem[]
): DevVoucherFixture {
	const items = withRowNumbers(lineItems);
	return {
		formData: {
			...EMPTY_FORM_DATA,
			...formData,
			total_amount: totalOf(items),
		},
		lineItems: items,
	};
}

function buildDemoFixture(
	options: DevVoucherFixtureOptions
): DevVoucherFixture {
	const today = options.today ?? new Date().toISOString().slice(0, 10);
	return fixture(
		{
			voucher_number: 'C-12/001',
			voucher_date: today,
			paid_to: 'Ananya Reddy',
			project_number: '',
			payment_mode: 'cash',
			prepared_by: options.preparedBy || 'Admin User',
			checked_by: 'Harshada Vajranti',
			approved_by: 'Santosh Mestry',
			receiver_signature: '',
		},
		[
			{
				bill_date: today,
				bill_no: 'INV-2026-0001',
				account_head: 'Staff Welfare Expenses',
				amount_rs: '535',
				amount_ps: '00',
				description: 'Evening snacks for the accounts team',
			},
		]
	);
}

function buildWorstFixture(
	options: DevVoucherFixtureOptions
): DevVoucherFixture {
	const today = options.today ?? new Date().toISOString().slice(0, 10);
	return fixture(
		{
			voucher_number: 'CV-2026-27/MUM-WEST/CASH/CHEQUE/DEC/C-12/000001-01',
			voucher_date: '2026-12-31',
			paid_to: 'María José de la Cruz y Fernández-Montenegro de la Vega',
			project_number: 'PRJ-2026-ENTERPRISE-DATA-MIGRATION-ONBOARDING-MUM-001',
			payment_mode: 'cheque',
			prepared_by: 'Aleksandra Wiśniewska-Kowalczyk',
			checked_by: 'Christopher Alexander Montgomery III',
			approved_by: 'Konstantin Oberhauser-Wettstein',
			receiver_signature: 'Đặng Thị Ngọc Hân',
		},
		[
			{
				bill_date: '2026-12-01',
				bill_no: 'INV/2026-27/MUM-WEST/GST/0000123456',
				account_head:
					'Professional Fees — Enterprise Onboarding & Implementation (Domestic)',
				amount_rs: '12345678901',
				amount_ps: '00',
				description:
					'Professional fees for enterprise onboarding, data migration, payroll configuration and on-site training across three offices',
			},
			{
				bill_date: '2026-12-31',
				bill_no: 'SAP-5100123456-2026-27',
				account_head:
					'Employee Reimbursements — Domestic Travel, Lodging & Per Diem (Maharashtra)',
				amount_rs: '2345678901',
				amount_ps: '23',
				description: 'Benachrichtigungseinstellungen',
			},
			{
				bill_date: '2026-01-01',
				bill_no: 'HĐ-2026-27/00012345',
				account_head:
					'Software Subscriptions — Enterprise Productivity & Security Suite',
				amount_rs: '123456789',
				amount_ps: '00',
				description: '客户入职培训及数据迁移实施服务费用',
			},
			{
				bill_date: today,
				bill_no: 'J',
				account_head: 'Repairs & Maintenance',
				amount_rs: '1',
				amount_ps: '00',
				description: 'Đặng Thị Ngọc Hân — hoàn tiền chi phí đi lại',
			},
		]
	);
}

function buildOneFixture(options: DevVoucherFixtureOptions): DevVoucherFixture {
	const today = options.today ?? new Date().toISOString().slice(0, 10);
	return fixture(
		{
			voucher_number: 'C-12/002',
			voucher_date: today,
			paid_to: 'Jo',
			project_number: '',
			payment_mode: 'cash',
			prepared_by: options.preparedBy || 'Admin User',
			checked_by: 'Jo',
			approved_by: '',
			receiver_signature: '',
		},
		[
			{
				bill_date: today,
				bill_no: '1',
				account_head: 'Stationery',
				amount_rs: '1',
				amount_ps: '00',
				description: 'Notebook',
			},
		]
	);
}

function buildThousandFixture(
	options: DevVoucherFixtureOptions
): DevVoucherFixture {
	const today = options.today ?? new Date().toISOString().slice(0, 10);
	const lineItems: VoucherLineItem[] = Array.from(
		{ length: 1000 },
		(_, index) => ({
			bill_date: today,
			bill_no: `INV-${String(index + 1).padStart(5, '0')}`,
			account_head: 'Office Supplies',
			amount_rs: '100',
			amount_ps: '00',
			description: `Office supplies batch ${index + 1}`,
		})
	);
	return fixture(
		{
			voucher_number: 'C-12/999',
			voucher_date: today,
			paid_to: 'Ananya Reddy',
			project_number: '',
			payment_mode: 'cash',
			prepared_by: options.preparedBy || 'Admin User',
			checked_by: 'Harshada Vajranti',
			approved_by: 'Santosh Mestry',
			receiver_signature: '',
		},
		lineItems
	);
}

export function buildDevVoucherFixture(
	mode: DevVoucherMode,
	options: DevVoucherFixtureOptions = {}
): DevVoucherFixture {
	switch (mode) {
		case 'worst':
			return buildWorstFixture(options);
		case 'empty':
			return fixture({}, []);
		case 'one':
			return buildOneFixture(options);
		case 'thousand':
			return buildThousandFixture(options);
		case 'demo':
		default:
			return buildDemoFixture(options);
	}
}
