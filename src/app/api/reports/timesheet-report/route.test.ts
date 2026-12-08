import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimesheetSubmissionRecord } from '@/lib/timesheet-submission';

const mocks = vi.hoisted(() => ({
	mockGetCurrentUser: vi.fn(),
	mockHasPermission: vi.fn(),
	mockFetchTimesheetMeta: vi.fn(),
	mockFetchTimesheetData: vi.fn(),
	mockLoadLatestTimesheetSubmission: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.mockGetCurrentUser,
}));
vi.mock('@/utils/rbac', () => ({
	hasPermission: mocks.mockHasPermission,
}));
vi.mock('@/utils/permissions', () => ({
	RESOURCES: { REPORTS: 'reports' },
	PERMISSIONS: { READ: 'read' },
}));
vi.mock('@/utils/report-permissions', () => ({
	hasProjectActivitiesFieldPermission: () => false,
}));
vi.mock('@/app/reports/timesheet-report/data-source', () => ({
	fetchTimesheetMeta: mocks.mockFetchTimesheetMeta,
	fetchTimesheetData: mocks.mockFetchTimesheetData,
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	loadLatestTimesheetSubmission: mocks.mockLoadLatestTimesheetSubmission,
}));

const { GET } = await import('@/app/api/reports/timesheet-report/route');

const SESSION_USER = { id: 3, is_super_admin: 0, role: { code: 'manager' } };

const record: TimesheetSubmissionRecord = {
	id: 14,
	employee_id: 42,
	month: '2026-05',
	version: 2,
	status: 'submitted',
	payable_hours: '12.7500',
	evidence: null,
	submitted_by: 7,
	submitted_at: '2026-06-01 04:00:00',
	payroll_slip_id: null,
	payrolled_at: null,
};

function get(search = '') {
	return GET(
		new Request(`http://localhost/api/reports/timesheet-report${search}`)
	);
}

describe('GET /api/reports/timesheet-report — submitted state beside the Employee', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.mockGetCurrentUser.mockResolvedValue(SESSION_USER);
		mocks.mockHasPermission.mockReturnValue(true);
		mocks.mockFetchTimesheetMeta.mockResolvedValue({
			employees: [],
			months: [],
			latest_month: null,
		});
		mocks.mockFetchTimesheetData.mockResolvedValue({
			employee: { id: 42, name: 'Asha Rao' },
			month: '2026-05',
		});
		mocks.mockLoadLatestTimesheetSubmission.mockResolvedValue(record);
	});

	it('returns the current submitted hours and version with the month data', async () => {
		const res = await get('?employee_id=42&month=2026-05');

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.submission).toEqual({
			id: 14,
			month: '2026-05',
			version: 2,
			status: 'submitted',
			payable_hours: 12.75,
			submitted_at: '2026-06-01 04:00:00',
			submitted_by: 7,
			payroll_slip_id: null,
		});
		expect(mocks.mockLoadLatestTimesheetSubmission).toHaveBeenCalledWith(
			42,
			'2026-05'
		);
	});

	it('returns a null submission rather than inventing zero hours', async () => {
		mocks.mockLoadLatestTimesheetSubmission.mockResolvedValue(null);

		const res = await get('?employee_id=42&month=2026-05');

		const body = await res.json();
		expect(res.status).toBe(200);
		expect(body.data.submission).toBeNull();
	});

	it('denies a caller without report access', async () => {
		mocks.mockHasPermission.mockReturnValue(false);

		const res = await get('?employee_id=42&month=2026-05');

		expect(res.status).toBe(403);
		expect(mocks.mockFetchTimesheetData).not.toHaveBeenCalled();
	});

	it('401s an anonymous caller', async () => {
		mocks.mockGetCurrentUser.mockResolvedValue(null);

		const res = await get();

		expect(res.status).toBe(401);
	});
});
