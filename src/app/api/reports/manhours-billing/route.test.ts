import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The legacy manhours-billing report carries salary-derived employee
 * rates, salary evidence and margin, so payroll:read is required on top
 * of the existing report gate (reports:read or the project_activities
 * field permission). Non-super-admins must also be able to open the
 * concrete project, metadata is scoped to readable projects, and every
 * gate runs before any fetch: an unauthorized caller gets no rows, no
 * project metadata and no totals.
 */

const mocks = vi.hoisted(() => ({
	getCurrentUser: vi.fn(),
	hasPermission: vi.fn(),
	fetchBillingMeta: vi.fn(),
	fetchBillingData: vi.fn(),
	fetchAnnualBillingData: vi.fn(),
	getFinancialYear: vi.fn(() => 2026),
	requireProjectAccess: vi.fn(),
	loadLeadPolicy: vi.fn(),
	resolveProjectRights: vi.fn(),
	dbConnect: vi.fn(),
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
	fetchBillingMeta: mocks.fetchBillingMeta,
	fetchBillingData: mocks.fetchBillingData,
	fetchAnnualBillingData: mocks.fetchAnnualBillingData,
	getFinancialYear: mocks.getFinancialYear,
}));

vi.mock('@/lib/project-rights', () => ({
	requireProjectAccess: mocks.requireProjectAccess,
	loadLeadPolicy: mocks.loadLeadPolicy,
	resolveProjectRights: mocks.resolveProjectRights,
	projectAccessDeniedResponse: () =>
		Response.json(
			{
				success: false,
				error: 'You do not have permission to access this project',
			},
			{ status: 403 }
		),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.dbConnect,
}));

import { GET } from './route';

const META = {
	clients: ['Acme'],
	projects: [
		{
			project_id: 10,
			project_code: 'P-10',
			project_name: 'Plant',
			client_name: 'Acme',
		},
	],
	months: ['2026-04'],
	latest_month: '2026-04',
	financial_years: [{ year: 2026, label: 'FY 2026-27' }],
	current_fy: 2026,
};

const MONTHLY = {
	client_name: 'Acme',
	project: { project_id: 10, project_code: 'P-10', project_name: 'Plant' },
	month: '2026-04',
	month_label: 'April 2026',
	year: 2026,
	rows: [
		{
			employee_name: 'Asha',
			employee_charges: 500,
			pnl_after_deductions: 120,
			salary: { state: 'available' },
		},
	],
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
	'http://localhost/api/reports/manhours-billing?project_id=10&month=2026-04';
const annualUrl =
	'http://localhost/api/reports/manhours-billing?project_id=10&view=annual&fy=2026';
const metaUrl = 'http://localhost/api/reports/manhours-billing';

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
	mocks.fetchBillingMeta.mockResolvedValue(META);
	mocks.fetchBillingData.mockResolvedValue(MONTHLY);
	mocks.fetchAnnualBillingData.mockResolvedValue(ANNUAL);
	mocks.requireProjectAccess.mockResolvedValue(accessOk({ project_id: 10 }));
	mocks.loadLeadPolicy.mockResolvedValue({});
	mocks.resolveProjectRights.mockImplementation(
		({ project }: { project?: { project_id?: number } | null }) => ({
			canOpen: project?.project_id === 10,
		})
	);
	mocks.dbConnect.mockResolvedValue({
		execute: vi.fn(async () => [
			[
				{ project_id: 10, project_team: null },
				{ project_id: 11, project_team: null },
			],
			[],
		]),
		release: vi.fn(),
	});
});

describe('manhours-billing report — payroll:read gate', () => {
	it('returns 401 when unauthenticated and fetches nothing', async () => {
		const res = await call(monthlyUrl);

		expect(res.status).toBe(401);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
		expect(mocks.fetchBillingMeta).not.toHaveBeenCalled();
	});

	it('denies monthly rows to reports:read without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['reports:read']));

		const res = await call(monthlyUrl);
		const body = await res.json();

		expect(res.status).toBe(403);
		expect(body.success).toBe(false);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
		expect(mocks.requireProjectAccess).not.toHaveBeenCalled();
	});

	it('denies project metadata to reports:read without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['reports:read']));

		const res = await call(metaUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchBillingMeta).not.toHaveBeenCalled();
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});

	it('denies the annual matrix to reports:read without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['reports:read']));

		const res = await call(annualUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchAnnualBillingData).not.toHaveBeenCalled();
	});

	it('denies the field-permission scope without payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn([], FIELD_VIEW));

		const res = await call(monthlyUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
	});

	it('denies payroll:read alone without the report gate', async () => {
		mocks.getCurrentUser.mockResolvedValue(signedIn(['payroll:read']));

		const res = await call(monthlyUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
	});

	it('serves monthly rows to reports:read + payroll:read in project scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);

		const res = await call(monthlyUrl);
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toMatchObject({ success: true, view: 'monthly' });
		expect(body.data.rows[0].employee_charges).toBe(500);
		expect(mocks.requireProjectAccess).toHaveBeenCalledWith(
			expect.anything(),
			10,
			expect.objectContaining({ getLeadPolicy: expect.any(Function) })
		);
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');
	});

	it('normalizes the requested identifier to the authorized row identity', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(
			accessOk({ project_id: 10, id: 555 })
		);

		const res = await call(
			'http://localhost/api/reports/manhours-billing?project_id=999&month=2026-04'
		);

		expect(res.status).toBe(200);
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');
	});

	it('denies monthly rows outside the readable project scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(deniedAccess());

		const res = await call(monthlyUrl);
		const body = await res.json();

		expect(res.status).toBe(403);
		expect(body.success).toBe(false);
		expect(mocks.fetchBillingData).not.toHaveBeenCalled();
	});

	it('denies the annual matrix outside the readable project scope', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.requireProjectAccess.mockResolvedValue(deniedAccess());

		const res = await call(annualUrl);

		expect(res.status).toBe(403);
		expect(mocks.fetchAnnualBillingData).not.toHaveBeenCalled();
	});

	it('scopes metadata to readable projects for reports:read + payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);

		const res = await call(metaUrl);
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.meta.projects).toHaveLength(1);
		// One batched scope read, then the scoped meta fetch — project 11
		// (outside scope) is never offered.
		expect(mocks.dbConnect).toHaveBeenCalledOnce();
		expect(mocks.fetchBillingMeta).toHaveBeenCalledWith([10]);
	});

	it('fails metadata scope closed when the rights read fails', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);
		mocks.dbConnect.mockRejectedValue(new Error('db down'));

		const res = await call(metaUrl);

		expect(res.status).toBe(200);
		expect(mocks.fetchBillingMeta).toHaveBeenCalledWith([]);
	});

	it('serves the annual matrix to reports:read + payroll:read', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['reports:read', 'payroll:read'])
		);

		const res = await call(annualUrl);
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toMatchObject({ success: true, view: 'annual' });
		expect(mocks.fetchAnnualBillingData).toHaveBeenCalledWith(10, 2026);
	});

	it('retains the scoped field-permission path when payroll:read is held', async () => {
		mocks.getCurrentUser.mockResolvedValue(
			signedIn(['payroll:read'], FIELD_VIEW)
		);

		const res = await call(monthlyUrl);

		expect(res.status).toBe(200);
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');
	});

	it('keeps full legacy reporting for a super admin without either grant', async () => {
		mocks.getCurrentUser.mockResolvedValue({
			id: 1,
			is_super_admin: 1,
			__grants: new Set<string>(),
		});

		const monthly = await call(monthlyUrl);
		expect(monthly.status).toBe(200);
		expect(mocks.requireProjectAccess).not.toHaveBeenCalled();
		expect(mocks.fetchBillingData).toHaveBeenCalledWith(10, '2026-04');

		const meta = await call(metaUrl);
		expect(meta.status).toBe(200);
		expect(mocks.dbConnect).not.toHaveBeenCalled();
		expect(mocks.fetchBillingMeta).toHaveBeenCalledWith();
	});
});
