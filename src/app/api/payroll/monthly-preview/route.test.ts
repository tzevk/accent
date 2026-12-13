import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	ensurePermission: vi.fn(),
	loadMonthlyPayrollPreview: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.ensurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));
vi.mock('@/server/payroll-monthly', () => {
	class MonthlyPreviewError extends Error {
		status: number;
		code: string;
		constructor(status: number, code: string, message: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	}
	return {
		loadMonthlyPayrollPreview: mocks.loadMonthlyPayrollPreview,
		MonthlyPreviewError,
	};
});

// Imported after mock hoisting so the route sees the mocked gate and loader.
const { GET } = await import('@/app/api/payroll/monthly-preview/route');
const { MonthlyPreviewError } = await import('@/server/payroll-monthly');

const grant = grantFor(mocks.ensurePermission);

const preview = {
	month: '2026-02-01',
	status: 'ready',
	blockers: [],
	pay_basis: 'monthly',
	monthly_earnings_full: 31500,
	monthly_earnings_prorated: 31500,
	components: [],
	employment: { start: null, end: null, clip_start: '2026-02-01', clip_end: '2026-02-28' },
	total_working_days: 23,
	employed_working_days: 23,
	payable_days: 23,
	paid_leave_days: 0,
	unpaid_leave_days: 0,
	absent_days: 0,
	half_days: 0,
	missing_attendance_days: [],
	worked_non_working_days: 0,
	project_minutes_known: 11040,
	overtime: { minutes: 0, included_in_monthly_earnings: false },
};

function getRequest(query = 'employee_id=11&month=2026-02') {
	return new Request(`http://localhost/api/payroll/monthly-preview?${query}`);
}

describe('payroll monthly-preview route', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.loadMonthlyPayrollPreview.mockResolvedValue(preview);
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	it('denies the preview without payroll:read', async () => {
		grant('employees:read');
		const res = await GET(getRequest());
		expect(res.status).toBe(403);
		expect(mocks.loadMonthlyPayrollPreview).not.toHaveBeenCalled();
	});

	it('returns the monthly preview for an authorized payroll reader', async () => {
		grant('payroll:read');
		const res = await GET(getRequest());
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({ success: true, data: preview });
		expect(mocks.loadMonthlyPayrollPreview).toHaveBeenCalledWith(11, '2026-02');
	});

	it('rejects an invalid employee id before loading', async () => {
		grant('payroll:read');
		const res = await GET(getRequest('employee_id=0&month=2026-02'));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: 'invalid_input' });
		expect(mocks.loadMonthlyPayrollPreview).not.toHaveBeenCalled();
	});

	it('rejects an invalid month before loading', async () => {
		grant('payroll:read');
		const res = await GET(getRequest('employee_id=11&month=2026-13'));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: 'invalid_month' });
		expect(mocks.loadMonthlyPayrollPreview).not.toHaveBeenCalled();
	});

	it('maps a roster refusal to its status and code', async () => {
		grant('payroll:read');
		mocks.loadMonthlyPayrollPreview.mockRejectedValue(
			new MonthlyPreviewError(404, 'employee_not_in_month_roster', 'not in roster')
		);
		const res = await GET(getRequest());
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({
			success: false,
			code: 'employee_not_in_month_roster',
		});
	});

	it('maps unexpected loader failures to a generic 500', async () => {
		grant('payroll:read');
		mocks.loadMonthlyPayrollPreview.mockRejectedValue(new Error('db down'));
		const res = await GET(getRequest());
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ code: 'internal_error' });
	});
});
