import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	loadOvertimePreview: vi.fn(),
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
		loadOvertimePreview: mocks.loadOvertimePreview,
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
const { GET } = await import('@/app/api/payroll/overtime-preview/route');
const { PayrollTimeError } = await import('@/server/payroll-time');

const grant = grantFor(mocks.ensurePermission);

const preview = {
	month: '2026-03',
	employee: { id: 9, employee_id: 'EMP009', name: 'Asha Rao' },
	pay_basis: 'monthly',
	split_minutes_per_day: 480,
	ready: true,
	time_ready: true,
	days: [
		{
			date: '2026-03-02',
			source: 'project',
			minutes: 600,
			regular_minutes: 480,
			overtime_minutes: 120,
			needs_review: false,
			overtime_amount: 600,
		},
	],
	totals: {
		payable_minutes: 600,
		regular_minutes: 480,
		overtime_minutes: 120,
		payable_hours: 10,
		regular_hours: 8,
		overtime_hours: 2,
		regular_amount: null,
		overtime_amount: 600,
		total_amount: null,
	},
	blockers: [],
};

function getRequest(query: string) {
	return new Request(`http://localhost/api/payroll/overtime-preview?${query}`);
}

describe('payroll overtime-preview route', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.loadOvertimePreview.mockResolvedValue(preview);
	});

	it('denies GET without payroll:read', async () => {
		grant('employees:read');
		const res = await GET(getRequest('employee_id=9&month=2026-03'));
		expect(res.status).toBe(403);
		expect(mocks.loadOvertimePreview).not.toHaveBeenCalled();
	});

	it('returns the overtime preview for payroll:read', async () => {
		grant('payroll:read');
		const res = await GET(getRequest('employee_id=9&month=2026-03'));
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data.totals.overtime_amount).toBe(600);
		expect(body.data.split_minutes_per_day).toBe(480);
		expect(mocks.loadOvertimePreview).toHaveBeenCalledWith(9, '2026-03');
	});

	it('accepts a YYYY-MM-01 month and normalizes it', async () => {
		grant('payroll:read');
		const res = await GET(getRequest('employee_id=9&month=2026-03-01'));
		expect(res.status).toBe(200);
		expect(mocks.loadOvertimePreview).toHaveBeenCalledWith(9, '2026-03');
	});

	it('rejects a missing or non-integer employee_id before loading', async () => {
		grant('payroll:read');
		for (const query of [
			'month=2026-03',
			'employee_id=abc&month=2026-03',
			'employee_id=0&month=2026-03',
		]) {
			const res = await GET(getRequest(query));
			expect(res.status).toBe(400);
		}
		expect(mocks.loadOvertimePreview).not.toHaveBeenCalled();
	});

	it('rejects an invalid month before loading', async () => {
		grant('payroll:read');
		const res = await GET(getRequest('employee_id=9&month=2026-13'));
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.code).toBe('invalid_month');
		expect(mocks.loadOvertimePreview).not.toHaveBeenCalled();
	});

	it('maps loader not-found errors to their status and code', async () => {
		grant('payroll:read');
		mocks.loadOvertimePreview.mockRejectedValue(
			new PayrollTimeError(404, 'employee_not_found', 'Employee not found')
		);
		const res = await GET(getRequest('employee_id=9&month=2026-03'));
		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body.code).toBe('employee_not_found');
	});

	it('surfaces preview blockers as data, not an error response', async () => {
		grant('payroll:read');
		mocks.loadOvertimePreview.mockResolvedValue({
			...preview,
			ready: false,
			blockers: [
				{
					code: 'hourly_wage_missing',
					date: null,
					message: 'The Hourly wage is missing from the Salary Profile',
					action: 'Record the agreed Hourly wage on the Salary Profile',
				},
			],
		});
		const res = await GET(getRequest('employee_id=9&month=2026-03'));
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.blockers[0].code).toBe('hourly_wage_missing');
	});
});
