import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockList: vi.fn(),
	mockRecord: vi.fn(),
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
vi.mock('@/server/payroll-corrections/store', () => ({
	listPayrollCorrections: mocks.mockList,
	recordPayrollCorrection: mocks.mockRecord,
}));

const { GET, POST } = await import('@/app/api/payroll/corrections/route');

const grant = grantFor(mocks.mockEnsurePermission);

const getRequest = (query = '') =>
	new Request(`http://localhost/api/payroll/corrections${query}`);

const postRequest = (body: unknown, headers: Record<string, string> = {}) =>
	new Request('http://localhost/api/payroll/corrections', {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});

const CORRECTION = {
	id: 12,
	payroll_slip_id: 55,
	employee_id: 7,
	employee_name: 'Asha Rao',
	employee_code: 'EMP007',
	source_month: '2026-08-01',
	component: 'basic',
	component_kind: 'earning',
	amount: '-500.00',
	currency: 'INR',
	reason: 'Recovery approved by finance',
	evidence: 'Approval 42',
	status: 'pending',
	destination_month: '2026-10-01',
	created_by: 9,
	created_at: '2026-12-08 10:00:00',
	applied_at: null,
	cancelled_at: null,
	cancelled_reason: null,
	additional_salary: {
		id: 21,
		status: 'pending',
		settlement_state: 'finance_settlement',
		settlement_reason: 'former_employee',
		destination_month: '2026-10-01',
		component: 'basic',
		component_kind: 'earning',
		amount: '-500.00',
		currency: 'INR',
		reserved_slip_id: null,
		applied_slip_id: null,
		created_at: '2026-12-08 10:00:00',
		applied_at: null,
		cancelled_at: null,
	},
};

const BODY = {
	slip_id: 55,
	component: 'basic',
	amount: '-500',
	reason: '  Recovery approved by finance  ',
	evidence: 'Approval 42',
	idempotency_key: 'correction-key-123',
};

describe('Payroll Correction API (issue #495)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: vi.fn(),
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(async (fn) => fn({}));
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: { id: 9 },
		});
	});

	it('denies the finance list without payroll:read', async () => {
		grant('employees:read');

		const res = await GET(getRequest());

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('lists pending corrections with the finance-settlement count', async () => {
		grant('payroll:read');
		mocks.mockList.mockResolvedValue([CORRECTION]);

		const res = await GET(getRequest('?status=pending'));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toHaveLength(1);
		expect(body.meta).toEqual({ count: 1, finance_settlement: 1 });
		expect(mocks.mockList).toHaveBeenCalledWith(expect.anything(), {
			status: 'pending',
			destinationMonth: null,
		});
	});

	it('refuses an unknown list status before opening the database', async () => {
		grant('payroll:read');

		const res = await GET(getRequest('?status=bogus'));

		expect(res.status).toBe(400);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('denies recording without payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(postRequest(BODY));

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('records with the session performer, trailing reason trimmed, and an idempotency key', async () => {
		mocks.mockRecord.mockResolvedValue({
			ok: true,
			correction: CORRECTION,
			additional_salary: CORRECTION.additional_salary,
			duplicate: false,
		});

		const res = await POST(postRequest({ ...BODY, performedBy: 999 }));

		expect(res.status).toBe(201);
		expect(mocks.mockRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				slipId: 55,
				component: 'basic',
				amount: '-500',
				reason: '  Recovery approved by finance  ',
				evidence: 'Approval 42',
				idempotencyKey: 'correction-key-123',
				performedBy: 9,
			})
		);
		const body = await res.json();
		expect(body.duplicate).toBe(false);
		expect(body.data.additional_salary.destination_month).toBe('2026-10-01');
	});

	it('accepts the idempotency key from the Idempotency-Key header', async () => {
		mocks.mockRecord.mockResolvedValue({
			ok: true,
			correction: CORRECTION,
			additional_salary: CORRECTION.additional_salary,
			duplicate: true,
		});

		const { idempotency_key: _ignored, ...withoutKey } = BODY;
		const res = await POST(
			postRequest(withoutKey, { 'idempotency-key': 'header-key-1234' })
		);

		expect(res.status).toBe(200);
		expect(mocks.mockRecord).toHaveBeenCalledWith(
			expect.objectContaining({ idempotencyKey: 'header-key-1234' })
		);
		const body = await res.json();
		expect(body.duplicate).toBe(true);
	});

	it('maps a draft-slip refusal to 409 with its code', async () => {
		mocks.mockRecord.mockResolvedValue({
			ok: false,
			problem: 'slip_not_published',
			detail:
				'A Payroll Correction can only be recorded against a published slip.',
			status: 409,
		});

		const res = await POST(postRequest(BODY));

		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			success: false,
			code: 'slip_not_published',
		});
	});

	it('returns a not-found source slip as 404', async () => {
		mocks.mockRecord.mockResolvedValue({
			ok: false,
			problem: 'slip_not_found',
			detail: 'Payroll Slip not found',
			status: 404,
		});

		const res = await POST(postRequest(BODY));

		expect(res.status).toBe(404);
	});
});
