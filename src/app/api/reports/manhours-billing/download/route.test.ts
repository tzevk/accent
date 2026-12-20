import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Excel workbook carries the same salary-derived rates, evidence and
 * margin as the JSON report, so the export needs payroll:read on top of
 * the existing report gate, plus readable access to the concrete
 * project. Every gate runs before any fetch or workbook build: an
 * unauthorized caller receives no spreadsheet bytes.
 */

const mocks = vi.hoisted(() => ({
	getCurrentUser: vi.fn(),
	hasPermission: vi.fn(),
	fetchBillingData: vi.fn(),
	fetchAnnualBillingData: vi.fn(),
	getFinancialYear: vi.fn(() => 2026),
	requireProjectAccess: vi.fn(),
	loadLeadPolicy: vi.fn(),
	buildWorkbookBuffer: vi.fn(),
	buildAnnualWorkbookBuffer: vi.fn(),
}));

vi.mock('@/utils/api-permissions', () => ({
	getCurrentUser: mocks.getCurrentUser,
}));

vi.mock('@/utils/rbac', () => ({
	hasPermission: mocks.hasPermission,
}));

vi.mock('@/utils/permissions', () => ({
	RESOURCES: { REPORTS: 'reports', PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read' },
}));

vi.mock('@/app/reports/manhours-billing/data-source', () => ({
	fetchBillingData: mocks.fetchBillingData,
	fetchAnnualBillingData: mocks.fetchAnnualBillingData,
	getFinancialYear: mocks.getFinancialYear,
}));

vi.mock('@/app/reports/manhours-billing/excel-template', () => ({
	buildWorkbookBuffer: mocks.buildWorkbookBuffer,
	buildAnnualWorkbookBuffer: mocks.buildAnnualWorkbookBuffer,
	fileBaseForExcel: () => 'manhours-billing-monthly.xlsx',
	fileBaseForAnnualExcel: () => 'manhours-billing-annual.xlsx',
}));

vi.mock('@/lib/project-rights', () => ({
	requireProjectAccess: mocks.requireProjectAccess,
	loadLeadPolicy: mocks.loadLeadPolicy,
	projectAccessDeniedResponse: () =>
		Response.json(
			{
				success: false,
				error: 'You do not have permission to access this project',
			},
			{ status: 403 }
		),
}));

import { GET } from './route';

const MONTHLY = {
	client_name: 'Acme',
	project: { project_id: 10, project_code: 'P-10', project_name: 'Plant' },
	month: '2026-04',
	month_label: 'April 2026',
	year: 2026,
	rows: [{ employee_name: 'Asha', employee_charges: 500 }],
	totals: { total_manhours: 80 },
};

const ANNUAL = {
	client_name: 'Acme',
	project: { project_id: 10, project_code: 'P-10', project_name: 'Plant' },
	rows: [{ employee_name: 'Asha', pnl: 1440 }],
};

const FIELD_VIEW = {
	modules: {
		reports: {
			sections: {
				report_access: {
					enabled: true,
					fields: { project_activities: { permission: 'view' } },
				},
			},
		},
	},
};

function signedIn(grants: string[], fieldPermissions?: unknown) {
	return {
		id: 7,
		is_super_admin: 0,
		__grants: new Set(grants),
		field_permissions: fieldPermissions,
	};
}

const accessOk = (project: Record<string, unknown>) => ({
	user: signedIn([]),
	project,
	rights: {},
	leadPolicy: {},
	db: { release: vi.fn() },
	ownsDb: true,
});

const deniedAccess = () => ({
	response: Response.json(
		{
			success: false,
			error: 'You do not have permission to access this project',
		},
		{ status: 403 }
	),
});

const call = (url: string) => GET(new Request(url));

const monthlyUrl =
	'http://localhost/api/reports/manhours-billing/download?project_id=10&month=2026-04';
const annualUrl =
	'http://localhost/api/reports/manhours-billing/download?project_id=10&view=annual&fy=2026';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getCurrentUser.mockResolvedValue(null);
	mocks.hasPermission.mockImplementation(
		(
			user: { __grants?: Set<string> } | null,
			resource: string,
			permission: string
		) => Boolean(user?.__grants?.has(`${resource}:${permission}`))
	);
	mocks.fetchBillingData.mockResolvedValue(MONTHLY);
	mocks.fetchAnnualBillingData.mockResolvedValue(ANNUAL);
	mocks.buildWorkbookBuffer.mockResolvedValue(Buffer.from('monthly-workbook'));
	mocks.buildAnnualWorkbookBuffer.mockResolvedValue(
		Buffer.from('annual-workbook')
	);
	mocks.requireProjectAccess.mockResolvedValue(accessOk({ project_id: 10 }));
	mocks.loadLeadPolicy.mockResolvedValue({});
});

describe('manhours-billing Excel export — payroll:read + project scope', () => {
	it('returns 401 when unauthenticated and builds nothing', async () => {
		const res = await call(monthlyUrl);

		expect(res.status).toBe(401);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('denies the monthly workbook to reports:read without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['reports:read']));

		const res = await call(monthlyUrl);
		const body = await res.json();

		expect(res.status).toBe(403);
		expect(body.success).toBe(false);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
		expect(mocks.requireProjectAccess).not.toHaveBeenCalled();
	});

	it('denies the annual workbook to reports:read without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['reports:read']));

		const res = await call(annualUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchAnnualBillingData).not.toHaveBeenCalled();
		expect(mocks.buildAnnualWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('denies payroll:read alone without the report gate', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['payroll:read']));

		const res = await call(monthlyUrl);

		expect(res.status).toBe(403);
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('exports no monthly bytes outside the readable project scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(deniedAccess());

		const res = await call(monthlyUrl);

		expect(res.status).toBe(403);
		expect(res.headers.get('content-type')).not.toContain('spreadsheetml');
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('exports no annual bytes outside the readable project scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(deniedAccess());

		const res = await call(annualUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchAnnualBillingData).not.toHaveBeenCalled();
		expect(mocks.buildAnnualWorkbookBuffer).not.toHaveBeenCalled();
	});

	it('exports the monthly workbook to reports:read + payroll:read in scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);

		const res = await call(monthlyUrl);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain(
			'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		);
		expect(res.headers.get('content-disposition')).toContain(
			'manhours-billing-monthly.xlsx'
		);
		expect(await res.text()).toBe('monthly-workbook');
		expect(mocks.requireProjectAccess).toHaveBeenCalledWith(
			expect.anything(),
			10,
			expect.objectContaining({ getLeadPolicy: expect.any(Function) })
		);
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(MONTHLY);
	});

	it('normalizes the requested identifier to the authorized row identity', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(
			accessOk({ project_id: 10, id: 555 })
		);

		const res = await call(
			'http://localhost/api/reports/manhours-billing/download?project_id=999&month=2026-04'
		);

		expect(res.status).toBe(200);
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(MONTHLY);
	});

	it('exports the annual workbook to reports:read + payroll:read in scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);

		const res = await call(annualUrl);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-disposition')).toContain(
			'manhours-billing-annual.xlsx'
		);
		expect(await res.text()).toBe('annual-workbook');
		expect(mocks.buildAnnualWorkbookBuffer).toHaveBeenCalledWith(ANNUAL);
	});

	it('retains the scoped field-permission path when payroll:read is held', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['payroll:read'], FIELD_VIEW)
		);

		const res = await call(monthlyUrl);

		expect(res.status).toBe(200);
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(MONTHLY);
	});

	it('keeps the full legacy export for a super admin without either grant', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			id: 1,
			is_super_admin: 1,
			__grants: new Set<string>(),
		});

		const res = await call(monthlyUrl);

		expect(res.status).toBe(200);
		expect(mocks.requireProjectAccess).not.toHaveBeenCalled();
		expect(mocks.buildWorkbookBuffer).toHaveBeenCalledWith(MONTHLY);
	});
});
