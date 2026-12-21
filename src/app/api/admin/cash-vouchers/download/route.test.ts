// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	dbConnect: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.ensurePermission,
	RESOURCES: { CASH_VOUCHER: 'cash_voucher' },
	PERMISSIONS: { READ: 'read' },
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.dbConnect,
}));

import { GET } from './route';

const voucherRows = [
	{
		id: 1,
		voucher_number: 'C-12/001',
		voucher_date: '2026-12-21',
		paid_to: 'Ananya Reddy',
		payment_mode: 'cash',
		total_amount: '600',
		amount_in_words: 'Stored words',
		line_items: '[]',
	},
	{
		id: 2,
		voucher_number: 'C-12/002',
		voucher_date: '2026-12-21',
		paid_to: 'Bala',
		payment_mode: 'cheque',
		total_amount: '250.50',
		amount_in_words: '',
		line_items: JSON.stringify([
			{
				sr_no: 1,
				bill_no: 'B-2',
				amount_rs: '250',
				amount_ps: '50',
				description: 'Taxi',
			},
		]),
	},
];

const optionRows = [
	{
		id: 2,
		voucher_number: 'C-12/002',
		voucher_date: '2026-12-21',
		paid_to: 'Bala',
	},
	{
		id: 3,
		voucher_number: 'C-12/003',
		voucher_date: '2026-12-20',
		paid_to: 'Chetan',
	},
];

function mockDb(vouchers = voucherRows, options = optionRows) {
	const execute = vi.fn(async (sql: string, params?: unknown[]) => {
		if (sql.includes('WHERE id IN')) {
			const ids = (params ?? []).map(String);
			return [vouchers.filter((row) => ids.includes(String(row.id)))];
		}
		if (sql.includes('SELECT id, voucher_number')) {
			const excluded = String((params ?? [])[0]);
			return [options.filter((row) => String(row.id) !== excluded)];
		}
		return [[]];
	});
	const release = vi.fn();
	mocks.dbConnect.mockResolvedValue({ execute, release });
	return { execute, release };
}

const call = (query: string) =>
	GET(
		new Request(`http://localhost/api/admin/cash-vouchers/download?${query}`)
	);

describe('GET /api/admin/cash-vouchers/download', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.ensurePermission.mockResolvedValue({ authorized: true });
	});

	it('requires an id and does not query the database without one', async () => {
		const response = await call('');
		expect(response.status).toBe(400);
		expect(await response.text()).toContain('Voucher ID is required');
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});

	it('rejects the same voucher in both halves before querying', async () => {
		const response = await call('id=1&secondId=1');
		expect(response.status).toBe(400);
		expect(await response.text()).toContain(
			'Second voucher must be different from the first'
		);
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});

	it('renders a different second voucher and marks it in the picker', async () => {
		const { release } = mockDb();
		const response = await call('id=1&secondId=2');
		expect(response.status).toBe(200);
		const html = await response.text();
		const document = new DOMParser().parseFromString(html, 'text/html');
		const sheets = document.querySelectorAll('.sheet');
		expect(sheets).toHaveLength(2);
		expect(sheets[0].textContent).toContain('C-12/001');
		expect(sheets[0].textContent).toContain('Rs Six Hundred Only');
		expect(sheets[1].textContent).toContain('C-12/002');
		expect(sheets[1].textContent).toContain('Taxi');
		expect(sheets[1].textContent).toContain(
			'Rs Two Hundred Fifty and Fifty Paise Only'
		);
		const select = document.getElementById('add-voucher');
		expect(
			select?.querySelector('option[selected]')?.getAttribute('value')
		).toBe('2');
		expect(select?.textContent).toContain('C-12/003');
		expect(release).toHaveBeenCalled();
	});

	it('returns 404 when the requested second voucher is missing', async () => {
		const { release } = mockDb(voucherRows.slice(0, 1));
		const response = await call('id=1&secondId=2');
		expect(response.status).toBe(404);
		expect(await response.text()).toContain('Second voucher not found');
		expect(release).toHaveBeenCalled();
	});

	it('returns the permission response without touching the database', async () => {
		const denied = new Response('Denied', { status: 403 });
		mocks.ensurePermission.mockResolvedValue({
			authorized: false,
			response: denied,
		});
		const response = await call('id=1');
		expect(response).toBe(denied);
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});
});
