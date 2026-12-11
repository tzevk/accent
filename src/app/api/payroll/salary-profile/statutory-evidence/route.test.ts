import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';
import { StatutoryPayrollEvidenceError } from '@/server/payroll-statutory-evidence';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockReadCompanySettings: vi.fn(),
	mockReadEmployeeEligibility: vi.fn(),
	mockReadOpeningRecords: vi.fn(),
	mockRunCommand: vi.fn(),
	mockReadStatutoryPayrollInputs: vi.fn(),
	mockGetPermissionsFor: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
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
vi.mock('@/utils/permissions', () => ({
	getPermissionsFor: mocks.mockGetPermissionsFor,
}));
// Keep the real command schemas and error class; fake only the IO seams.
vi.mock('@/server/payroll-statutory-evidence', async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import('@/server/payroll-statutory-evidence')
		>();
	return {
		...actual,
		readStatutoryCompanySettingsRecords: mocks.mockReadCompanySettings,
		readStatutoryEmployeeEligibilityRecords: mocks.mockReadEmployeeEligibility,
		readStatutoryOpeningRecords: mocks.mockReadOpeningRecords,
		runStatutoryPayrollEvidenceCommand: mocks.mockRunCommand,
	};
});
vi.mock('@/server/payroll/statutory-inputs', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/server/payroll/statutory-inputs')>();
	return {
		...actual,
		readStatutoryPayrollInputs: mocks.mockReadStatutoryPayrollInputs,
	};
});

// Dynamic import after the hoisted mocks.
const { GET, POST } =
	await import('@/app/api/payroll/salary-profile/statutory-evidence/route');

const connection = { execute: vi.fn() };

const ELIGIBILITY_RECORD = {
	id: 4,
	employeeId: 11,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	eligibility: {
		epfApplicable: true,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		lwfExempted: false,
		employmentState: 'Karnataka',
		vpf: null,
	},
	reviewedBy: 9,
	reviewedAt: '2026-12-01 10:00:00',
	version: 1,
};

const COMPANY_RECORD = {
	id: 2,
	companyKey: 'Accent',
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	settings: {
		epfEnabled: true,
		esicEnabled: false,
		professionalTaxEnabled: true,
		lwfEnabled: false,
		multiCompanyEnabled: false,
	},
	reviewedBy: 9,
	reviewedAt: '2026-12-01 10:00:00',
	version: 1,
};

const OPENING_RECORD = {
	id: 6,
	employeeId: 11,
	fiscalYearStart: '2026-04-01',
	openings: {
		taxableEarningsOpening: {
			amount: '300000.00',
			coversFromMonth: '2026-04-01',
			coversThroughMonth: '2026-09-01',
		},
		taxDeductedOpening: null,
		professionalTaxOpening: null,
		otherIncomes: '0.00',
	},
	reviewedBy: 9,
	reviewedAt: '2026-12-01 10:00:00',
	version: 1,
};

const READINESS = {
	kind: 'blocked',
	reasons: [
		{
			code: 'company_settings_missing',
			message: 'No company statutory settings cover 2026-10-01.',
		},
	],
	evidence: { company: { kind: 'missing', recordId: null } },
};

const getRequest = (query = 'employee_id=11') =>
	new Request(
		`http://localhost/api/payroll/salary-profile/statutory-evidence?${query}`
	);

const postRequest = (body: unknown) =>
	new Request(
		'http://localhost/api/payroll/salary-profile/statutory-evidence',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}
	);

const eligibilityBody = {
	operation: 'reviewEmployeeEligibility',
	employeeId: 11,
	target: null,
	effectiveFrom: '2026-04-01',
	effectiveTo: null,
	eligibility: {
		epfApplicable: true,
		contributeOnActualPfWage: false,
		isPersonWithDisability: false,
		lwfExempted: false,
		employmentState: 'Karnataka',
		vpf: null,
	},
};

describe('statutory payroll evidence route (#501)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
			fn(connection)
		);
		mocks.mockWithTransaction.mockImplementation(
			async (fn: (db: unknown) => unknown) => fn(connection)
		);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
		mocks.mockGetPermissionsFor.mockReturnValue(['read', 'update']);
		mocks.mockReadEmployeeEligibility.mockResolvedValue([ELIGIBILITY_RECORD]);
		mocks.mockReadCompanySettings.mockResolvedValue([COMPANY_RECORD]);
		mocks.mockReadOpeningRecords.mockResolvedValue([OPENING_RECORD]);
		mocks.mockReadStatutoryPayrollInputs.mockResolvedValue(READINESS);
		mocks.mockRunCommand.mockResolvedValue({
			operation: 'reviewEmployeeEligibility',
			id: 4,
			version: 2,
		});
	});

	it('lists eligibility, company settings, openings, and readiness for payroll:read', async () => {
		const response = await GET(
			getRequest(
				'employee_id=11&company_key=Accent&fiscal_year_start=2026-04-01&month=2026-10'
			)
		);

		expect(response.status).toBe(200);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.any(Request),
			'payroll',
			'read'
		);
		expect(mocks.mockReadEmployeeEligibility).toHaveBeenCalledWith(
			connection,
			11
		);
		expect(mocks.mockReadCompanySettings).toHaveBeenCalledWith(
			connection,
			'Accent'
		);
		expect(mocks.mockReadOpeningRecords).toHaveBeenCalledWith(connection, {
			employeeId: 11,
			fiscalYearStart: '2026-04-01',
		});
		// Readiness runs without a configured income-tax stage: no slab,
		// regime, or sub-period choice is invented by this entry route.
		expect(mocks.mockReadStatutoryPayrollInputs).toHaveBeenCalledWith(
			connection,
			{
				employeeId: 11,
				companyKey: 'Accent',
				month: '2026-10',
				incomeTax: { kind: 'none' },
			}
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: {
				employeeEligibility: [ELIGIBILITY_RECORD],
				companySettings: [COMPANY_RECORD],
				openings: [OPENING_RECORD],
				readiness: READINESS,
				openingsFiscalYearStart: '2026-04-01',
				companyKey: 'Accent',
				readinessMonth: '2026-10',
				canUpdate: true,
			},
		});
	});

	it('omits company, opening, and readiness reads when their inputs are absent', async () => {
		const response = await GET(getRequest());

		expect(response.status).toBe(200);
		expect(mocks.mockReadCompanySettings).not.toHaveBeenCalled();
		expect(mocks.mockReadOpeningRecords).not.toHaveBeenCalled();
		expect(mocks.mockReadStatutoryPayrollInputs).not.toHaveBeenCalled();
		const payload = (await response.json()) as {
			data: {
				companySettings: unknown[];
				openings: unknown[];
				readiness: unknown;
			};
		};
		expect(payload.data.companySettings).toEqual([]);
		expect(payload.data.openings).toEqual([]);
		expect(payload.data.readiness).toBeNull();
	});

	it('denies a reader without payroll:read and never opens the database', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await GET(getRequest());

		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('rejects malformed employee, fiscal year, month, and month-without-key before the database', async () => {
		expect((await GET(getRequest(''))).status).toBe(400);
		expect((await GET(getRequest('employee_id=abc'))).status).toBe(400);
		expect(
			(await GET(getRequest('employee_id=11&fiscal_year_start=2026-05-01')))
				.status
		).toBe(400);
		expect(
			(await GET(getRequest('employee_id=11&company_key=Accent&month=2026-13')))
				.status
		).toBe(400);
		expect((await GET(getRequest('employee_id=11&month=2026-10'))).status).toBe(
			400
		);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('records eligibility in the salary write transaction with the session actor', async () => {
		const response = await POST(postRequest(eligibilityBody));

		expect(response.status).toBe(200);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{
				isolation: SALARY_WRITE_ISOLATION,
			}
		);
		expect(mocks.mockRunCommand).toHaveBeenCalledWith(
			connection,
			eligibilityBody,
			9
		);
		await expect(response.json()).resolves.toEqual({
			success: true,
			data: { operation: 'reviewEmployeeEligibility', id: 4, version: 2 },
		});
	});

	it('rejects a client-supplied actor before opening a transaction', async () => {
		const response = await POST(
			postRequest({ ...eligibilityBody, performedBy: 999 })
		);

		expect(response.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('denies a writer without payroll:update', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
		);

		const response = await POST(postRequest(eligibilityBody));

		expect(response.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a write when the session has no performer identity', async () => {
		mocks.mockEnsurePermission.mockResolvedValue({
			authorized: true,
			user: null,
		});

		const response = await POST(postRequest(eligibilityBody));

		expect(response.status).toBe(401);
		expect(mocks.mockRunCommand).not.toHaveBeenCalled();
	});

	it('maps a writer refusal (overlap) to its own status and message', async () => {
		mocks.mockRunCommand.mockRejectedValue(
			new StatutoryPayrollEvidenceError(
				409,
				'These dates overlap other employee statutory eligibility. Review the effective dates first.'
			)
		);

		const response = await POST(postRequest(eligibilityBody));

		expect(response.status).toBe(409);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error:
				'These dates overlap other employee statutory eligibility. Review the effective dates first.',
		});
	});

	it('returns a generic 500 for unexpected failures', async () => {
		mocks.mockReadEmployeeEligibility.mockRejectedValue(
			new Error('connection exploded')
		);

		const response = await GET(getRequest());

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			success: false,
			error: 'Statutory payroll evidence is unavailable. Try again.',
		});
	});
});
