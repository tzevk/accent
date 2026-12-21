import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getCurrentUser: vi.fn(),
	hasPermission: vi.fn(),
	hasFieldPermission: vi.fn(),
	fetchTimesheetData: vi.fn(),
	fetchExternalTimesheetData: vi.fn(),
	buildWorkbookBuffer: vi.fn(),
	fileBaseForExcel: vi.fn(),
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
	fetchTimesheetData: mocks.fetchTimesheetData,
	fetchExternalTimesheetData: mocks.fetchExternalTimesheetData,
}));
vi.mock('@/app/reports/timesheet-report/excel-template', () => ({
	buildWorkbookBuffer: mocks.buildWorkbookBuffer,
	fileBaseForExcel: mocks.fileBaseForExcel,
}));

// Loaded after the mocks are registered: a static import would bind the real
// database, permission and data-source modules before the factories run.
const { GET } =
	await import('@/app/api/reports/timesheet-report/download/route');

const EXTERNAL_DATA = {
	subject_kind: 'external',
	external: {
		user_id: 44,
		name: 'Neha Vendor',
		vendor_id: 7,
		vendor_name: 'Acme Staffing',
	},
	employee: null,
	month: '2026-09',
	year: 2026,
	month_label: 'September 2026',
	days: [],
	holidays: [],
	projects: [],
	summary: {},
	hours: { source: 'project' },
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
		new Request(
			`http://localhost/api/reports/timesheet-report/download${search}`
		)
	);
}

describe('GET /api/reports/timesheet-report/download', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 1 });
		mocks.hasPermission.mockReturnValue(false);
		mocks.hasFieldPermission.mockReturnValue(false);
		mocks.fetchTimesheetData.mockResolvedValue(EMPLOYEE_DATA);
		mocks.fetchExternalTimesheetData.mockResolvedValue(EXTERNAL_DATA);
		mocks.buildWorkbookBuffer.mockResolvedValue(Buffer.from('xlsx'));
		mocks.fileBaseForExcel.mockImplementation(
			(data: { subject_kind?: string }) =>
				data.subject_kind === 'external'
					? 'Timesheet_External_NEHA_VENDOR_SEPTEMBER_2026.xlsx'
					: 'Timesheet_ASHA_EMPLOYEE_SEPTEMBER_2026.xlsx'
		);
	});

	it('returns 401 without a session and writes no workbook', async () => {
		mocks.getCurrentUser.mockResolvedValue(null);

		const response = await get('?externalUserId=44&month=2026-09');

		expect(response.status).toBe(401);
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('returns 403 without reports access', async () => {
		mocks.getCurrentUser.mockResolvedValue({ is_super_admin: 0 });

		const response = await get('?externalUserId=44&month=2026-09');

		expect(response.status).toBe(403);
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('refuses missing selectors, both selectors, and invalid ids or month', async () => {
		const missing = await get('?month=2026-09');
		const both = await get('?employee_id=7&externalUserId=44&month=2026-09');
		const badId = await get('?externalUserId=abc&month=2026-09');
		const badMonth = await get('?externalUserId=44&month=2026-9');

		expect(missing.status).toBe(400);
		expect(both.status).toBe(400);
		expect(badId.status).toBe(400);
		expect(badMonth.status).toBe(400);
		expect(mocks.fetchTimesheetData).not.toHaveBeenCalled();
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
	});

	it('downloads the same External Team Member timesheet payload as the JSON report', async () => {
		const response = await get('?externalUserId=44&month=2026-09');

		expect(response.status).toBe(200);
		expect(mocks.fetchExternalTimesheetData).toHaveBeenCalledWith(
			44,
			'2026-09'
		);
		expect(mocks.fetchTimesheetData).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(EXTERNAL_DATA);
		expect(mocks.fileBaseForExcel).toHaveBeenCalledWith(EXTERNAL_DATA);
		expect(response.headers.get('Content-Type')).toBe(
			'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		);
		expect(response.headers.get('Content-Disposition')).toContain(
			'Timesheet_External_NEHA_VENDOR_SEPTEMBER_2026.xlsx'
		);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
	});

	it('keeps the employee selector on the employee workbook', async () => {
		const response = await get('?employee_id=7&month=2026-09');

		expect(response.status).toBe(200);
		expect(mocks.fetchTimesheetData).toHaveBeenCalledWith(7, '2026-09');
		expect(mocks.fetchExternalTimesheetData).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(EMPLOYEE_DATA);
		expect(response.headers.get('Content-Disposition')).toContain(
			'Timesheet_ASHA_EMPLOYEE_SEPTEMBER_2026.xlsx'
		);
	});

	it('returns 404 for an external account that is not vendor-linked', async () => {
		mocks.fetchExternalTimesheetData.mockResolvedValue(null);

		const response = await get('?externalUserId=44&month=2026-09');

		expect(response.status).toBe(404);
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
	});
});
