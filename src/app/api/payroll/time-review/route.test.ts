import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	withTransaction: vi.fn(async (fn: (db: unknown) => unknown) =>
		fn({ query: vi.fn() })
	),
	loadPayrollTime: vi.fn(),
	confirmPayrollTime: vi.fn(),
	clearPayrollTime: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withTransaction: mocks.withTransaction,
	query: vi.fn(async () => [[], []]),
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.ensurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));
vi.mock('@/server/payroll-time', () => {
	class PayrollTimeError extends Error {
		status: number;
		code: string;
		constructor(status: number, code: string, message: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	}
	return {
		loadPayrollTime: mocks.loadPayrollTime,
		confirmPayrollTime: mocks.confirmPayrollTime,
		clearPayrollTime: mocks.clearPayrollTime,
		PayrollTimeError,
	};
});
vi.mock('@/app/reports/timesheet-report/data-source', () => ({
	monthBounds: (month: string) => {
		if (!/^\d{4}-\d{2}$/.test(month)) return null;
		const [year, monthNumber] = month.split('-').map(Number);
		if (!year || monthNumber < 1 || monthNumber > 12) return null;
		const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
		return {
			start: `${month}-01`,
			end: `${month}-${String(last).padStart(2, '0')}`,
		};
	},
}));

// Imported after mock hoisting so the route sees the mocked gate and loader.
const { GET, POST } = await import('@/app/api/payroll/time-review/route');
const { PayrollTimeError } = await import('@/server/payroll-time');

const grant = grantFor(mocks.ensurePermission);

function grantUpdateAs(userId = 7) {
	mocks.ensurePermission.mockImplementation(
		async (_request: Request, resource: string, permission: string) =>
			`${resource}:${permission}` === 'payroll:update'
				? { authorized: true, response: null, user: { id: userId } }
				: NextResponse.json(
						{ success: false, error: 'Forbidden: missing permission' },
						{ status: 403 }
					)
	);
}

const review = {
	month: '2026-03',
	ready: false,
	employee: { id: 9, employee_id: 'EMP009', name: 'Asha Rao' },
	days: [],
	blockers: [{ date: '2026-03-02', code: 'missing_time', message: 'missing' }],
	totals: { payable_minutes: null },
};

function postRequest(body: unknown) {
	return new Request('http://localhost/api/payroll/time-review', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

describe('payroll time-review route', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.withTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn({ query: vi.fn() })
		);
		mocks.loadPayrollTime.mockResolvedValue(review);
		mocks.confirmPayrollTime.mockResolvedValue({ ...review, ready: true });
		mocks.clearPayrollTime.mockResolvedValue(review);
	});

	it('denies GET without payroll:read', async () => {
		grant('employees:read');
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/time-review?employee_id=9&month=2026-03'
			)
		);
		expect(res.status).toBe(403);
		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
	});

	it('returns the classified review for payroll:read', async () => {
		grant('payroll:read');
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/time-review?employee_id=9&month=2026-03-01'
			)
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data.month).toBe('2026-03');
		expect(mocks.loadPayrollTime).toHaveBeenCalledWith(9, '2026-03');
	});

	it('rejects an invalid month before loading', async () => {
		grant('payroll:read');
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/time-review?employee_id=9&month=2026-13'
			)
		);
		expect(res.status).toBe(400);
		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
	});

	it('maps loader not-found errors to their status and code', async () => {
		grant('payroll:read');
		mocks.loadPayrollTime.mockRejectedValue(
			new PayrollTimeError(404, 'employee_not_found', 'Employee not found')
		);
		const res = await GET(
			new Request(
				'http://localhost/api/payroll/time-review?employee_id=9&month=2026-03'
			)
		);
		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body.code).toBe('employee_not_found');
	});

	it('denies POST without payroll:update even with payroll:read', async () => {
		grant('payroll:read');
		const res = await POST(
			postRequest({ employee_id: 9, month: '2026-03', outcome: 'zero' })
		);
		expect(res.status).toBe(403);
		expect(mocks.confirmPayrollTime).not.toHaveBeenCalled();
	});

	it('confirms one day as the authenticated actor', async () => {
		grantUpdateAs(7);
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-03',
				outcome: 'zero',
				date: '2026-03-02',
				note: 'No work recorded',
			})
		);
		expect(res.status).toBe(200);
		expect(mocks.confirmPayrollTime).toHaveBeenCalledTimes(1);
		const input = mocks.confirmPayrollTime.mock.calls[0][1];
		expect(input).toMatchObject({
			employeeId: 9,
			month: '2026-03',
			actorUserId: 7,
			outcome: 'zero',
			date: '2026-03-02',
			note: 'No work recorded',
		});
	});

	it('rejects a date outside the month', async () => {
		grantUpdateAs();
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-03',
				outcome: 'zero',
				date: '2026-04-01',
			})
		);
		expect(res.status).toBe(400);
		expect(mocks.confirmPayrollTime).not.toHaveBeenCalled();
	});

	it('rejects an unknown outcome', async () => {
		grantUpdateAs();
		const res = await POST(
			postRequest({ employee_id: 9, month: '2026-03', outcome: 'approve' })
		);
		expect(res.status).toBe(400);
		expect(mocks.confirmPayrollTime).not.toHaveBeenCalled();
	});

	it('clears a single confirmation instead of confirming', async () => {
		grantUpdateAs();
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-03',
				clear: true,
				date: '2026-03-02',
			})
		);
		expect(res.status).toBe(200);
		expect(mocks.clearPayrollTime).toHaveBeenCalledTimes(1);
		expect(mocks.confirmPayrollTime).not.toHaveBeenCalled();
	});

	it('surfaces day_not_confirmable refusals from the loader', async () => {
		grantUpdateAs();
		mocks.confirmPayrollTime.mockRejectedValue(
			new PayrollTimeError(
				422,
				'day_not_confirmable',
				'2026-03-02 cannot be confirmed as zero time in its current state'
			)
		);
		const res = await POST(
			postRequest({
				employee_id: 9,
				month: '2026-03',
				outcome: 'zero',
				date: '2026-03-02',
			})
		);
		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.code).toBe('day_not_confirmable');
	});
});
