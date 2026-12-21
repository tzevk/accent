import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getCurrentUser: vi.fn(),
	hasPermission: vi.fn(),
	hasFieldPermission: vi.fn(),
	fetchTimesheetMeta: vi.fn(),
	fetchTimesheetData: vi.fn(),
	fetchExternalTimesheetData: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.getCurrentUser,
}));
vi.mock('@/utils/rbac', () => ({
	hasPermission: mocks.hasPermission,
}));
vi.mock('@/utils/permissions', () => ({
	RESOURCES: { REPORTS: 'reports' },
	PERMISSIONS: { READ: 'read' },
}));
vi.mock('@/utils/report-permissions', () => ({
	hasProjectActivitiesFieldPermission: mocks.hasFieldPermission,
}));
vi.mock('@/app/reports/timesheet-report/data-source', () => ({
	fetchTimesheetMeta: mocks.fetchTimesheetMeta,
	fetchTimesheetData: mocks.fetchTimesheetData,
	fetchExternalTimesheetData: mocks.fetchExternalTimesheetData,
}));

// Loaded after the mocks are registered: a static import would bind the real
// database, permission and data-source modules before the factories run.
const { GET } = await import('@/app/api/reports/timesheet-report/route');

const META = {
	employees: [{ id: 7, employee_id: 'EMP-007', name: 'Asha Employee' }],
	externals: [
		{
			user_id: 44,
			name: 'Neha Vendor',
			vendor_id: 7,
			vendor_name: 'Acme Staffing',
		},
	],
	months: ['2026-09'],
	latest_month: '2026-09',
};

const EXTERNAL_DATA = {
	subject_kind: 'external',
	external: META.externals[0],
	employee: null,
	month: '2026-09',
	year: 2026,
	month_label: 'September 2026',
	days: [],
	holidays: [],
	projects: [],
	summary: {
		present_days: 0,
		half_days: 0,
		weekly_offs: 0,
		holidays: 0,
		absent_days: 0,
		leave_days: 0,
		standard_hours: 0,
		overtime_hours: 0,
		total_hours: 0,
		worked_days: 0,
	},
	hours: {
		daily: {},
		normal: 0,
		overtime_daily: {},
		overtime: 0,
		total: 0,
		source: 'project',
	},
	settings: { standard_working_hours: 8, half_day_hours: 4 },
};

const EMPLOYEE_DATA = {
	subject_kind: 'employee',
	external: null,
	employee: { id: 7, employee_id: 'EMP-007', name: 'Asha Employee' },
	month: '2026-09',
};

function get(search = '') {
	return GET(
		new Request(`http://localhost/api/reports/timesheet-report${search}`)
	);
}

describe('GET /api/reports/timesheet-report', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 1 });
		mocks.hasPermission.mockReturnValue(false);
		mocks.hasFieldPermission.mockReturnValue(false);
		mocks.fetchTimesheetMeta.mockResolvedValue(META);
		mocks.fetchTimesheetData.mockResolvedValue(EMPLOYEE_DATA);
		mocks.fetchExternalTimesheetData.mockResolvedValue(EXTERNAL_DATA);
	});

	it('returns 401 without a session and reads no report data', async () => {
		mocks.getCurrentUser.mockResolvedValue(null);

		const response = await get();

		expect(response.status).toBe(401);
		expect(mocks.fetchTimesheetMeta).not.toHaveBeenCalled();
		expect(mocks.fetchTimesheetData).not.toHaveBeenCalled();
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('returns 403 without reports access, including for an external selector', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });

		const metaResponse = await get();
		const dataResponse = await get('?externalUserId=44&month=2026-09');

		expect(metaResponse.status).toBe(403);
		expect(dataResponse.status).toBe(403);
		expect(mocks.fetchTimesheetMeta).not.toHaveBeenCalled();
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('returns the filter metadata with eligible External Team Members', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });
		mocks.hasFieldPermission.mockReturnValue(true);

		const response = await get();
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(mocks.hasFieldPermission).toHaveBeenCalled();
		expect(body).toEqual({ success: true, meta: META, data: null });
		expect(body.meta.externals[0]).not.toHaveProperty('employee_id');
	});

	it('keeps the employee selector on the attendance-backed data source', async () => {
		const response = await get('?employee_id=7&month=2026-09');
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(mocks.fetchTimesheetData).toHaveBeenCalledWith(7, '2026-09');
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
		expect(body.data).toEqual(EMPLOYEE_DATA);
	});

	it('uses the explicit externalUserId selector without overloading employee_id', async () => {
		const response = await get('?externalUserId=44&month=2026-09');
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(mocks.fetchExternalTimesheetData).toHaveBeenCalledWith(
			44,
			'2026-09'
		);
		expect(mocks.fetchTimesheetData).not.toHaveBeenCalled();
		expect(body).toEqual({ success: true, data: EXTERNAL_DATA });
	});

	it('refuses employee_id and externalUserId together', async () => {
		const response = await get(
			'?employee_id=7&externalUserId=44&month=2026-09'
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.success).toBe(false);
		expect(mocks.fetchTimesheetData).not.toHaveBeenCalled();
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('refuses a malformed externalUserId and malformed month', async () => {
		const badId = await get('?externalUserId=abc&month=2026-09');
		const zeroId = await get('?externalUserId=0&month=2026-09');
		const badMonth = await get('?externalUserId=44&month=2026-9');

		expect(badId.status).toBe(400);
		expect(zeroId.status).toBe(400);
		expect(badMonth.status).toBe(400);
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('returns 404 when the selected external account is not vendor-linked', async () => {
		mocks.fetchExternalTimesheetData.mockResolvedValue(null);

		const response = await get('?externalUserId=44&month=2026-09');
		const body = await response.json();

		expect(response.status).toBe(404);
		expect(body.success).toBe(false);
		expect(body.error).toMatch(/External Team Member/i);
	});
});
