import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockLoadPayrollCutover: vi.fn(),
	mockFirstUnusedPayrollMonth: vi.fn(),
	mockLoadPayrollCutoverHistory: vi.fn(),
	mockReviewPayrollCutoverMonth: vi.fn(),
	mockSavePayrollCutover: vi.fn(),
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
vi.mock('@/lib/payroll-cutover', () => ({
	loadPayrollCutover: mocks.mockLoadPayrollCutover,
	firstUnusedPayrollMonth: mocks.mockFirstUnusedPayrollMonth,
	loadPayrollCutoverHistory: mocks.mockLoadPayrollCutoverHistory,
	reviewPayrollCutoverMonth: mocks.mockReviewPayrollCutoverMonth,
	savePayrollCutover: mocks.mockSavePayrollCutover,
	normalizePayrollCutoverMonth: (value: unknown) => {
		if (value === null || value === undefined) return null;
		const text = String(value).trim();
		if (!text) return null;
		const match = /^(\d{4})-(\d{2})(?:-01)?$/.exec(text);
		const monthNumber = Number(match?.[2]);
		if (!match || monthNumber < 1 || monthNumber > 12) {
			throw new RangeError(`Invalid payroll cutover month "${text}"`);
		}
		return `${match[1]}-${match[2]}-01`;
	},
	payrollMonthLabel: (month: string | null) =>
		month ? month.slice(0, 7) : '—',
}));

const { GET, PUT } = await import('@/app/api/payroll/cutover/route');

const grant = grantFor(mocks.mockEnsurePermission);

const allow = (userId = 9) => {
	mocks.mockEnsurePermission.mockResolvedValue({
		authorized: true,
		response: null,
		user: { id: userId },
	});
};

const CUTOVER = {
	configured: true,
	month: '2026-12-01',
	reviewed_by: 9,
	reviewed_at: '2026-12-08 10:00:00',
	reason: 'Board-approved start',
};

const jsonRequest = (method: string, body?: unknown) =>
	new Request('http://localhost/api/payroll/cutover', {
		method,
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

describe('payroll cutover API — read, review, and authorization', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: vi.fn(),
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn({ execute: vi.fn() })
		);
		mocks.mockLoadPayrollCutover.mockResolvedValue(CUTOVER);
		mocks.mockFirstUnusedPayrollMonth.mockResolvedValue('2027-01-01');
		mocks.mockLoadPayrollCutoverHistory.mockResolvedValue([]);
		mocks.mockReviewPayrollCutoverMonth.mockResolvedValue({
			month: '2026-12-01',
			ok: true,
			blockers: [],
			usage_after: null,
		});
	});

	it('denies a caller without payroll:read before touching the database', async () => {
		grant('employees:read');

		const res = await GET(jsonRequest('GET'));

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('returns the current boundary, next unused month, history, and a candidate review', async () => {
		grant('payroll:read');

		const res = await GET(
			new Request('http://localhost/api/payroll/cutover?month=2026-12')
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.cutover).toEqual(CUTOVER);
		expect(body.data.pricing).toEqual({
			rule: 'agreed',
			cutover_month: '2026-12-01',
			cutover_label: '2026-12',
		});
		expect(body.data.first_unused_month).toBe('2027-01-01');
		expect(body.data.review).toMatchObject({ ok: true });
		expect(mocks.mockReviewPayrollCutoverMonth).toHaveBeenCalledWith(
			expect.anything(),
			'2026-12-01'
		);
	});

	it('denies a caller without payroll:update before starting the write transaction', async () => {
		grant('payroll:read');

		const res = await PUT(
			jsonRequest('PUT', { month: '2026-12', reason: 'Start' })
		);

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('requires the month field instead of treating an empty body as a clear', async () => {
		allow();

		const res = await PUT(jsonRequest('PUT', { reason: 'Start' }));

		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/month is required/i);
		expect(mocks.mockSavePayrollCutover).not.toHaveBeenCalled();
	});

	it('rejects an invalid month before writing', async () => {
		allow();

		const res = await PUT(
			jsonRequest('PUT', { month: '2026-13', reason: 'Start' })
		);

		expect(res.status).toBe(400);
		expect(mocks.mockSavePayrollCutover).not.toHaveBeenCalled();
	});

	it('refuses a used month and returns the named blockers', async () => {
		allow();
		mocks.mockSavePayrollCutover.mockResolvedValue({
			ok: false,
			status: 409,
			code: 'payroll_cutover_refused',
			error: 'The payroll cutover month cannot be 2026-12',
			changed: false,
			settings: CUTOVER,
			review: {
				month: '2026-12-01',
				ok: false,
				blockers: [
					{
						code: 'payroll_cutover_month_used',
						message: '2026-12 already has a Payroll Run',
					},
				],
				usage_after: null,
			},
		});

		const res = await PUT(
			jsonRequest('PUT', { month: '2026-12', reason: 'Use it' })
		);

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('payroll_cutover_refused');
		expect(body.review.blockers[0].code).toBe('payroll_cutover_month_used');
		expect(mocks.mockSavePayrollCutover).toHaveBeenCalledWith(
			expect.anything(),
			{ month: '2026-12-01', reason: 'Use it', actorId: 9 }
		);
	});

	it('saves a supported boundary and reports the changed state', async () => {
		allow(9);
		mocks.mockSavePayrollCutover.mockResolvedValue({
			ok: true,
			status: 200,
			code: null,
			error: null,
			changed: true,
			settings: CUTOVER,
			review: {
				month: '2026-12-01',
				ok: true,
				blockers: [],
				usage_after: null,
			},
		});

		const res = await PUT(
			jsonRequest('PUT', {
				month: '2026-12',
				reason: 'Board-approved start',
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.changed).toBe(true);
		expect(body.data.cutover).toEqual(CUTOVER);
		expect(body.message).toContain('2026-12');
	});
});
