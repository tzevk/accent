import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimesheetSubmissionRecord } from '@/lib/timesheet-submission';

const mocks = vi.hoisted(() => ({
	mockGetCurrentUser: vi.fn(),
	mockHasPermission: vi.fn(),
	mockFetchTimesheetMeta: vi.fn(),
	mockFetchTimesheetData: vi.fn(),
	mockLoadLatestTimesheetSubmission: vi.fn(),
	mockReadEmployeeProjectWorkReviews: vi.fn(),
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
vi.mock('@/server/project-work-reviews/store', () => ({
	readEmployeeProjectWorkReviews: mocks.mockReadEmployeeProjectWorkReviews,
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
		mocks.mockReadEmployeeProjectWorkReviews.mockResolvedValue([]);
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

	it("shows each Project's Lead review beside the Employee without pay data", async () => {
		const review = {
			id: 21,
			project_id: 17,
			employee_id: 42,
			month: '2026-05',
			version: 1,
			status: 'reviewed' as const,
			note: 'Checked daily entries',
			reviewed_by: 3,
			reviewed_by_name: 'Lead User',
			reviewed_at: '2026-06-02 04:00:00',
			project_code: 'PRJ-017',
			project_name: 'Riverside Works',
		};
		mocks.mockReadEmployeeProjectWorkReviews.mockResolvedValue([review]);

		const res = await get('?employee_id=42&month=2026-05');

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.project_work_reviews).toEqual([review]);
		expect(body.data.project_work_reviews_unavailable).toBe(false);
		expect(mocks.mockReadEmployeeProjectWorkReviews).toHaveBeenCalledWith(
			42,
			'2026-05'
		);
		const reviewKeys = Object.keys(body.data.project_work_reviews[0]);
		expect(reviewKeys).toEqual(
			expect.not.arrayContaining([
				'pay_basis',
				'net_pay',
				'gross',
				'payroll_slip_id',
			])
		);
	});

	it('keeps the Timesheet readable when the optional review read fails', async () => {
		mocks.mockReadEmployeeProjectWorkReviews.mockRejectedValue(
			new Error('review table unavailable')
		);

		const res = await get('?employee_id=42&month=2026-05');

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.project_work_reviews).toEqual([]);
		expect(body.data.project_work_reviews_unavailable).toBe(true);
		expect(body.data.submission).not.toBeNull();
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
