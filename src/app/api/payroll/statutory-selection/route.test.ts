import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { PayrollStatutorySelectionError } from '@/server/payroll/statutory-selection';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockListPayrollStatutorySelections: vi.fn(),
	mockRecordPayrollStatutorySelection: vi.fn(),
	mockGetPermissionsFor: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: {
		READ: 'read',
		CREATE: 'create',
		UPDATE: 'update',
		DELETE: 'delete',
	},
}));
vi.mock('@/utils/permissions', () => ({
	getPermissionsFor: mocks.mockGetPermissionsFor,
}));
// Keep the real command schema and error class; fake only the IO functions.
vi.mock('@/server/payroll/statutory-selection', async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import('@/server/payroll/statutory-selection')
		>();
	return {
		...actual,
		listPayrollStatutorySelections: mocks.mockListPayrollStatutorySelections,
		recordPayrollStatutorySelection: mocks.mockRecordPayrollStatutorySelection,
	};
});

const { GET, POST } =
	await import('@/app/api/payroll/statutory-selection/route');

const connection = { execute: vi.fn() };

const RECORDED = {
	id: 11,
	version: 1,
	companyKey: 'Accent Techno Solutions Pvt Ltd',
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	payrollPeriodStartDate: '2026-04-01',
	payrollPeriodEndDate: '2027-03-31',
	taxSlabName: 'New Tax Regime: 2025-2026',
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	tdsDependsOnPaymentDays: false,
	componentNames: { TAXABLE: 'Taxable Salary' },
	reviewedBy: 9,
};

const STORED = {
	...RECORDED,
	taxSlabName: RECORDED.taxSlabName as unknown,
	taxableEarningCodes: RECORDED.taxableEarningCodes as unknown,
	tdsComponentCode: RECORDED.tdsComponentCode as unknown,
	tdsPrecision: RECORDED.tdsPrecision as unknown,
	tdsDependsOnPaymentDays: RECORDED.tdsDependsOnPaymentDays as unknown,
	componentNames: RECORDED.componentNames as unknown,
	reviewedBy: 9,
	reviewedAt: '2026-04-02 10:00:00',
};

const validBody = {
	companyKey: '  Accent Techno Solutions Pvt Ltd  ',
	taxSlabName: 'New Tax Regime: 2025-2026',
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	payrollPeriodStartDate: '2026-04-01',
	payrollPeriodEndDate: '2027-03-31',
	taxableEarningCodes: ['TAXABLE'],
	tdsComponentCode: 'INCOME_TAX',
	tdsPrecision: 2,
	tdsDependsOnPaymentDays: false,
	componentNames: { TAXABLE: 'Taxable Salary' },
	target: null,
};

const request = (method?: string, body?: unknown, query = '') =>
	new Request(`http://localhost/api/payroll/statutory-selection${query}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

describe('payroll statutory selection route (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn(connection)
		);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
		mocks.mockGetPermissionsFor.mockReturnValue(['read', 'update']);
		mocks.mockListPayrollStatutorySelections.mockResolvedValue([STORED]);
		mocks.mockRecordPayrollStatutorySelection.mockResolvedValue(RECORDED);
	});

	it('lists stored selections for payroll:read, reports update availability, and offers pinned slabs', async () => {
		const response = await GET(request());

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockListPayrollStatutorySelections).toHaveBeenCalledWith(
			connection,
			null
		);
		const body = await response.json();
		expect(body.success).toBe(true);
		expect(body.data.selections).toEqual([STORED]);
		expect(body.data.canUpdate).toBe(true);
		expect(body.data.taxSlabNames).toContain('New Tax Regime: 2025-2026');
		expect(body.data.taxSlabNames).toContain('Old Tax Regime: 2019');
	});

	it('filters the list by an explicitly supplied company_key', async () => {
		const response = await GET(
			request(undefined, undefined, '?company_key=%20Accent%20')
		);

		expect(response.status).toBe(200);
		expect(mocks.mockListPayrollStatutorySelections).toHaveBeenCalledWith(
			connection,
			'Accent'
		);
	});

	it('reports canUpdate false for a reader without payroll:update', async () => {
		mocks.mockGetPermissionsFor.mockReturnValue(['read']);

		const response = await GET(request());

		expect(response.status).toBe(200);
		expect((await response.json()).data.canUpdate).toBe(false);
	});

	it('denies a reader without payroll:read and never opens the database', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await GET(request());

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('maps a domain refusal from the list reader', async () => {
		mocks.mockListPayrollStatutorySelections.mockRejectedValue(
			new PayrollStatutorySelectionError(
				500,
				'payroll_statutory_selection_invalid',
				'Stored statutory selection #3 has invalid effective dates.'
			)
		);

		const response = await GET(request());

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Stored statutory selection #3 has invalid effective dates.',
			code: 'payroll_statutory_selection_invalid',
		});
	});

	it('records a selection for payroll:update with the session actor inside a transaction', async () => {
		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'update'
		);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{ isolation: 'READ COMMITTED' }
		);
		expect(mocks.mockRecordPayrollStatutorySelection).toHaveBeenCalledWith(
			connection,
			{ ...validBody, companyKey: 'Accent Techno Solutions Pvt Ltd' },
			9
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: RECORDED,
		});
	});

	it('denies a writer without payroll:update', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockRecordPayrollStatutorySelection).not.toHaveBeenCalled();
	});

	it('refuses a write when the session has no performer identity', async () => {
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: null,
		});

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(401);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockRecordPayrollStatutorySelection).not.toHaveBeenCalled();
	});

	it('rejects missing payroll period dates and stray client fields before the transaction', async () => {
		const {
			payrollPeriodStartDate: _s,
			payrollPeriodEndDate: _e,
			...withoutPeriod
		} = validBody;
		expect((await POST(request('POST', withoutPeriod))).status).toBe(400);
		expect(
			(
				await POST(
					request('POST', {
						...validBody,
						payrollPeriodEndDate: '2026-03-31',
					})
				)
			).status
		).toBe(400);
		expect(
			(await POST(request('POST', { ...validBody, reviewedBy: 999 }))).status
		).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockRecordPayrollStatutorySelection).not.toHaveBeenCalled();
	});

	it('maps a domain refusal to its own status, code, and message', async () => {
		mocks.mockRecordPayrollStatutorySelection.mockRejectedValue(
			new PayrollStatutorySelectionError(
				409,
				'payroll_statutory_selection_overlap',
				'These dates overlap recorded statutory selections (#3). Choose an unused period.'
			)
		);

		const response = await POST(request('POST', validBody));

		expect(response.status).toBe(409);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error:
				'These dates overlap recorded statutory selections (#3). Choose an unused period.',
			code: 'payroll_statutory_selection_overlap',
		});
	});

	it('returns a generic 500 for unexpected failures', async () => {
		mocks.mockListPayrollStatutorySelections.mockRejectedValue(
			new Error('connection exploded')
		);

		const response = await GET(request());

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Payroll statutory selections are unavailable. Try again.',
		});
	});
});
