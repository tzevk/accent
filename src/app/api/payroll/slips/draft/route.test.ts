import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockReadDetail: vi.fn(),
	mockEdit: vi.fn(),
	mockRecalculate: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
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
vi.mock('@/lib/payroll-draft-review', () => ({
	readDraftSlipDetail: mocks.mockReadDetail,
	editDraftSlip: mocks.mockEdit,
	recalculateDraftSlip: mocks.mockRecalculate,
}));

const { GET, POST } = await import('@/app/api/payroll/slips/draft/route');

const grant = grantFor(mocks.mockEnsurePermission);

const detailRequest = (id?: string) =>
	new Request(
		`http://localhost/api/payroll/slips/draft${id ? `?id=${id}` : ''}`
	);

const postRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/slips/draft', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const signIn = () => {
	mocks.mockEnsurePermission.mockResolvedValue({
		authorized: true,
		user: { id: 9 },
	});
};

const DETAIL = {
	slip: { id: 55, month: '2026-08-01', employee_id: 7 },
	pay_basis: 'monthly',
	payable_hours: null,
	recorded_work: null,
	lines: [],
	totals: { total_earnings: 88000, net_pay: 86000 },
	draft: true,
	editable: true,
	stale: false,
	stale_reasons: [],
};

describe('draft Payroll Slip review API (issue #493)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: vi.fn(),
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(async (fn) => fn({}));
		signIn();
	});

	it('denies a detail read without payroll:read', async () => {
		grant('employees:read');

		const res = await GET(detailRequest('55'));

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('requires a numeric slip id and returns a missing slip as 404', async () => {
		grant('payroll:read');
		expect((await GET(detailRequest())).status).toBe(400);
		expect((await GET(detailRequest('abc'))).status).toBe(400);

		mocks.mockReadDetail.mockResolvedValue(null);
		expect((await GET(detailRequest('55'))).status).toBe(404);
		expect(mocks.mockReadDetail).toHaveBeenCalledWith(
			expect.anything(),
			55
		);
	});

	it('returns the draft detail with provenance and stale state', async () => {
		grant('payroll:read');
		mocks.mockReadDetail.mockResolvedValue(DETAIL);

		const res = await GET(detailRequest('55'));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toMatchObject({
			pay_basis: 'monthly',
			editable: true,
			stale: false,
		});
	});

	it('denies an edit or recalculation without payroll:update', async () => {
		grant('payroll:read');

		const edit = await POST(
			postRequest({
				id: 55,
				action: 'edit',
				component: 'bonus',
				amount: '100',
				reason: 'Approved',
			})
		);

		expect(edit.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('requires a supported action and a reason before touching the database', async () => {
		grant('payroll:update');

		expect(
			(await POST(postRequest({ id: 55, action: 'delete', reason: 'x' }))).status
		).toBe(400);
		expect(
			(await POST(postRequest({ id: 55, action: 'edit', component: 'bonus' })))
				.status
		).toBe(400);
		expect(
			(
				await POST(
					postRequest({
						id: 55,
						action: 'edit',
						component: 'bonus',
						amount: '100',
						reason: '   ',
					})
				)
			).status
		).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('passes the session performer — never a body field — into a line edit', async () => {
		grant('payroll:update');
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: { id: 9 },
		});
		mocks.mockEdit.mockResolvedValue({
			ok: true,
			slip: { id: 55, bonus: '100.00' },
			before: { amount: 0 },
			after: { amount: 100 },
		});

		const res = await POST(
			postRequest({
				id: 55,
				action: 'edit',
				component: 'bonus',
				amount: '100',
				reason: '  Approved bonus  ',
				performedBy: 999,
			})
		);

		expect(res.status).toBe(200);
		expect(mocks.mockEdit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				slipId: 55,
				component: 'bonus',
				amount: '100',
				reason: 'Approved bonus',
				performedBy: 9,
			})
		);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(expect.any(Function), {
			isolation: 'READ COMMITTED',
		});
	});

	it('maps a stale draft refusal with its reasons', async () => {
		grant('payroll:update');
		mocks.mockEdit.mockResolvedValue({
			ok: false,
			status: 409,
			code: 'payroll_slip_stale',
			error: 'Recalculate first',
			stale_reasons: [{ code: 'timesheet_resubmitted', label: 'Moved' }],
		});

		const res = await POST(
			postRequest({
				id: 55,
				action: 'edit',
				component: 'bonus',
				amount: '100',
				reason: 'Approved',
			})
		);

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body).toMatchObject({
			success: false,
			code: 'payroll_slip_stale',
			stale_reasons: [{ code: 'timesheet_resubmitted' }],
		});
	});

	it('recalculates through the same audited path', async () => {
		grant('payroll:update');
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: { id: 9 },
		});
		mocks.mockRecalculate.mockResolvedValue({
			ok: true,
			slip: { id: 55, total_earnings: '88000.00' },
			before: { total_earnings: 87000 },
			after: { total_earnings: 88000 },
		});

		const res = await POST(
			postRequest({
				id: 55,
				action: 'recalculate',
				reason: 'Current agreement corrected',
			})
		);

		expect(res.status).toBe(200);
		expect(mocks.mockRecalculate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				slipId: 55,
				reason: 'Current agreement corrected',
				performedBy: 9,
			})
		);
	});
});
