import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockRelease: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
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

// Dynamic import after vi.mock registration, matching every payroll route
// suite (e.g. bulk-pdf/route.test.ts): a static import would load the route
// before the database/permission mocks exist.
const { GET } = await import('@/app/api/payroll/statutory/route');

const grant = grantFor(mocks.mockEnsurePermission);

const slipped = (rows: unknown[]) => [rows, undefined];

const statements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

const SNAPSHOT = {
	version: 1,
	grossPay: 50000,
	paymentDays: 24,
	totalWorkingDays: 26,
	employmentState: 'Maharashtra',
	isPersonWithDisability: false,
	lwfExempted: false,
	epfApplicable: true,
	earnings: [
		{ name: 'Basic', amount: 15000, defaultAmount: 15000 },
		{ name: 'House Rent Allowance', amount: 35000, defaultAmount: 35000 },
	],
	deductions: [
		{ name: 'Provident Fund', amount: 1800 },
		{ name: 'Voluntary Provident Fund', amount: 500 },
		{ name: 'Employee State Insurance', amount: 112.5 },
		{ name: 'Labour Welfare Fund', amount: 25 },
	],
	employerContributions: [
		{ name: 'Employer Provident Fund', amount: 550 },
		{ name: 'Employer Pension Scheme', amount: 1250 },
		{ name: 'Employer State Insurance', amount: 487.5 },
	],
	statutoryEvidence: {
		pfWagePaid: 15000,
		pfWageFullCycle: 15000,
		pfWageCapped: 15000,
		pfWageCeiling: 15000,
		epfBase: 15000,
		employerPfWage: 15000,
		employerPfWageCapped: 15000,
		employerEpfBase: 15000,
		epsWage: 15000,
		edliWage: 15000,
		esiWagePaid: 15000,
		esiWageFullCycle: 15000,
		esiCeiling: 21000,
		esiCovered: 1,
		professionalTaxPeriodGross: 50000,
		lwfEmployeeAmount: 25,
		lwfEmployerAmount: 75,
	},
};

const SLIP_ROW = {
	frappe_snapshot: SNAPSHOT,
	employee_code: 'ACC001',
	first_name: 'Asha',
	middle_name: null,
	last_name: 'Rao',
	department: 'Engineering',
	designation: 'Engineer',
	position: null,
	uan: '100200300400',
	esi_no: '3100012345000001',
};

const request = (query: string) =>
	new Request(`http://localhost/api/payroll/statutory?${query}`);

describe('GET /api/payroll/statutory', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: mocks.mockRelease,
		});
		mocks.mockExecute.mockResolvedValue([[], undefined]);
	});

	it('denies a caller without payroll:read before touching the database', async () => {
		grant('employees:read');

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(403);
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects an unsupported format before the database', async () => {
		grant('payroll:read');

		const res = await GET(request('month=2026-06&format=pdf'));

		expect(res.status).toBe(400);
		expect((await res.json()).code).toBe('invalid_input');
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('rejects a missing month before the database', async () => {
		grant('payroll:read');

		const res = await GET(request('format=ecr'));

		expect(res.status).toBe(400);
		expect((await res.json()).code).toBe('invalid_input');
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
	});

	it('404s when the month has no Payroll Run', async () => {
		grant('payroll:read');
		mocks.mockExecute.mockResolvedValueOnce(slipped([]));

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(404);
		expect((await res.json()).code).toBe('statutory_run_not_found');
	});

	it('refuses a draft (unfinalized) run', async () => {
		grant('payroll:read');
		mocks.mockExecute.mockResolvedValueOnce(slipped([{ status: 'draft' }]));

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('statutory_run_not_finalized');
	});

	it('404s a finalized month with no slips', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([{ status: 'finalized' }]))
			.mockResolvedValueOnce(slipped([]));

		const res = await GET(request('month=2026-06-01&format=epf'));

		expect(res.status).toBe(404);
		expect((await res.json()).code).toBe('statutory_no_slips');
		expect(mocks.mockRelease).toHaveBeenCalled();
	});

	it('files the ECR text from the finalized snapshot only', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([{ status: 'paid' }]))
			.mockResolvedValueOnce(slipped([SLIP_ROW]));

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(res.headers.get('content-disposition')).toContain(
			'attachment; filename="ECR_2026-06.txt"'
		);
		expect(await res.text()).toBe(
			'100200300400#~#ASHA RAO#~#50000#~#15000#~#15000#~#15000#~#2300#~#1250#~#550#~#2#~#0'
		);

		// The short YYYY-MM form normalizes to the stored first-of-month date.
		const slipCall = mocks.mockExecute.mock.calls[1];
		expect(slipCall?.[1]).toEqual(['2026-06-01']);
		expect(String(slipCall?.[0])).toContain('ps.frappe_snapshot');
		expect(mocks.mockRelease).toHaveBeenCalled();
	});

	it('never scans live salary amounts', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([{ status: 'finalized' }]))
			.mockResolvedValueOnce(slipped([SLIP_ROW]));

		const res = await GET(request('month=2026-06&format=epf'));

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
		expect(res.headers.get('content-disposition')).toContain(
			'EPF_Register_2026-06.csv'
		);
		expect(await res.text()).toContain(
			'ACC001,100200300400,Asha Rao,50000.00,'
		);

		const slipSql = statements()[1] ?? '';
		for (const liveColumn of [
			'pf_employee',
			'esic_employee',
			'total_earnings',
			'total_deductions',
			'net_pay',
			'employer_cost',
			'employee_salary_profile',
			'salary_structures',
		]) {
			expect(slipSql).not.toContain(liveColumn);
		}
	});

	it('surfaces missing-UAN refusals with the affected employees named', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([{ status: 'finalized' }]))
			.mockResolvedValueOnce(slipped([{ ...SLIP_ROW, uan: null }]));

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('statutory_uan_missing');
		expect(body.details.employees).toEqual([
			{ employeeCode: 'ACC001', employeeName: 'Asha Rao' },
		]);
	});

	it('refuses legacy-priced slips that carry no Frappe snapshot', async () => {
		grant('payroll:read');
		mocks.mockExecute
			.mockResolvedValueOnce(slipped([{ status: 'finalized' }]))
			.mockResolvedValueOnce(slipped([{ ...SLIP_ROW, frappe_snapshot: null }]));

		const res = await GET(request('month=2026-06&format=ecr'));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.code).toBe('statutory_snapshot_missing');
		expect(body.details.employees[0].employeeCode).toBe('ACC001');
	});
});
