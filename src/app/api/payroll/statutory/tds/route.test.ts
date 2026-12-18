import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockRelease: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));

// Dynamic import after vi.mock registration, matching every payroll route
// suite: a static import would load the route before the mocks exist.
const { POST } = await import('@/app/api/payroll/statutory/tds/route');

const grant = grantFor(mocks.mockEnsurePermission);

const slipped = (rows: unknown[]) => [rows, undefined];

const SNAPSHOT = {
	version: 1,
	grossPay: 50000,
	taxableEarnings: 48000,
	taxDeducted: 1200,
	deductions: [
		{ name: 'Provident Fund', amount: 1800 },
		{ name: 'Income Tax', amount: 1200 },
	],
	incomeTaxEvidence: {
		deduction: 1200,
		taxableEarnings: 576000,
		annualTax: 14400,
		openingTaxableEarnings: 0,
		openingTaxDeducted: 0,
	},
};

const SLIP_ROW = {
	frappe_snapshot: SNAPSHOT,
	stored_month: '2025-04-01',
	payment_date: '2025-04-28',
	employee_code: 'ACC001',
	first_name: 'Asha',
	middle_name: null,
	last_name: 'Rao',
	pan: 'ABCDE1234F',
};

const BODY = {
	month: '2025-04',
	deductor: {
		name: 'Accent Example Pvt Ltd',
		tan: 'ABCD12345E',
		pan: 'AAKCA1234B',
		branch: 'MUMBAI',
		roadStreet: '1 MG Road',
		areaLocality: 'Fort',
		district: 'Mumbai',
		state: 'Maharashtra',
		postalCode: '400001',
		email: 'tds@example.com',
		contactNumber: '9820012345',
	},
	responsiblePerson: {
		name: 'Meera Shah',
		designation: 'Director',
		pan: 'PQRSX5678K',
	},
	challans: [
		{
			challanSerialNo: '1001',
			bsrCode: '1234567',
			challanDate: '2025-05-07',
			deductionMonth: '2025-04',
			tdsAmount: 1200,
			depositAmount: 1200,
		},
	],
	payeeDefaults: {
		optingNewRegime: true,
		employeeCategory: 'general',
		isPanOperative: true,
	},
};

const post = (body: unknown) =>
	new Request('http://localhost/api/payroll/statutory/tds', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});

describe('POST /api/payroll/statutory/tds', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: mocks.mockRelease,
		});
		mocks.mockExecute.mockResolvedValue([[], undefined]);
	});

	it('denies a caller without payroll:read before touching the database', async () => {
		grant('employees:read');

		const res = await POST(post(BODY));

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects invalid JSON and a missing month before the database', async () => {
		grant('payroll:read');

		const badJson = await POST(post('not-json'));
		expect(badJson.status).toBe(400);
		expect((await badJson.json()).code).toBe('invalid_input');

		const noMonth = await POST(post({ ...BODY, month: undefined }));
		expect(noMonth.status).toBe(400);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a quarter that does not contain the month', async () => {
		grant('payroll:read');

		const res = await POST(post({ ...BODY, quarter: 'Q2' }));

		expect(res.status).toBe(400);
		expect((await res.json()).code).toBe('invalid_input');
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('404s a quarter with no slips', async () => {
		grant('payroll:read');
		mocks.mockExecute.mockResolvedValueOnce(slipped([]));

		const res = await POST(post(BODY));

		expect(res.status).toBe(404);
		expect((await res.json()).code).toBe('tds_no_slips');
		expect(mocks.mockRelease).toHaveBeenCalled();
	});

	it('refuses a month whose run is still draft', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([SLIP_ROW]))
			.mockResolvedValueOnce(slipped([{ status: 'draft' }]));

		const res = await POST(post(BODY));

		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('tds_run_not_finalized');
	});

	it('assembles the REVIEW workbook from the finalized snapshot only', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([SLIP_ROW]))
			.mockResolvedValueOnce(slipped([{ status: 'paid' }]));

		const res = await POST(post(BODY));

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe(
			'application/json; charset=utf-8'
		);
		expect(res.headers.get('content-disposition')).toContain(
			'attachment; filename="REVIEW_TDS_Form24Q_FY2025-26_Q1.json"'
		);
		expect(res.headers.get('x-tds-review-only')).toBe('true');

		const workbook = (await res.json()) as {
			name: string;
			sheets: { name: string }[];
		};
		expect(workbook.name).toBe('form24q_workbook');
		expect(workbook.sheets.map((s) => s.name)).toEqual([
			'payer_sheet',
			'payee_sheet',
			'challan_sheet',
			'payment_sheet',
			'salary_detail_sheet',
		]);

		const slipSql = String(mocks.mockExecute.mock.calls[0]?.[0] ?? '');
		expect(slipSql).toContain('ps.frappe_snapshot');
		expect(slipSql).toContain('e.pan');
		expect(slipSql).toContain('ps.payment_date');
		for (const liveColumn of [
			'ps.gross',
			'ps.tds',
			'total_earnings',
			'total_deductions',
			'employee_salary_profile',
			'salary_structures',
		]) {
			expect(slipSql).not.toContain(liveColumn);
		}
		expect(mocks.mockRelease).toHaveBeenCalled();
	});

	it('surfaces an amount mismatch with the affected employee named', async () => {
		grant('payroll:read');
		const badRow = {
			...SLIP_ROW,
			frappe_snapshot: {
				...SNAPSHOT,
				deductions: [{ name: 'Income Tax', amount: 999 }],
			},
		};
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([badRow]))
			.mockResolvedValueOnce(slipped([{ status: 'finalized' }]));

		const res = await POST(post(BODY));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('tds_amount_mismatch');
		expect(body.details.employees[0].employeeCode).toBe('ACC001');
	});
});
