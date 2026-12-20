import { beforeEach, describe, expect, it, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { grantFor } from '../test-perms';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.mockDbConnect }));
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

const { GET } = await import('@/app/api/payroll/export-sheet/route');

const grant = grantFor(mocks.mockEnsurePermission);

type Row = Record<string, unknown>;

const MONTH = '2026-07-01';

const SLIP: Row = {
	id: 42,
	month: MONTH,
	employee_id: 7,
	employee_code: 'EMP-007',
	full_name: 'Asha Rao',
	position: 'Senior Engineer',
	uan: '100200300400',
	pf_no: 'PF/007',
	esi_no: 'ESIC/007',
	joining_date: '2024-04-01',
	basic: '30000.00',
	da: '0.00',
	da_used: '0.00',
	hra: '10000.00',
	conveyance: '0.00',
	call_allowance: '0.00',
	other_allowances: '0.00',
	bonus: '0.00',
	incentive: '0.00',
	ot_rate: '0.00',
	total_earnings: '40000.00',
	pf_employee: '1800.00',
	esic_employee: '0.00',
	pt: '200.00',
	loan: '0.00',
	advance: '0.00',
	tds: '0.00',
	retention: '0.00',
	mlwf: '0.00',
	total_deductions: '2000.00',
	net_pay: '38000.00',
	salary_profile_id: null,
	salary_profile_source: null,
	salary_type: null,
};

const COVERING_PROFILE: Row = {
	id: 1,
	employee_id: 7,
	effective_from: '2026-04-01',
	effective_to: null,
	is_active: 1,
	cancelled_at: null,
	salary_type: 'monthly',
	basic: '30000.00',
	basic_plus_da: '30000.00',
	loan_active: 1,
	loan_amount_per_month: '500.00',
	advance_active: 0,
	advance_amount: '0.00',
};

const LATER_PROFILE: Row = {
	...COVERING_PROFILE,
	id: 2,
	effective_from: '2026-09-01',
	salary_type: 'monthly',
	basic: '40000.00',
	basic_plus_da: '40000.00',
	loan_amount_per_month: '2000.00',
};

function mockDb(options: {
	slips?: Row[];
	profiles?: Row[];
	structures?: Row[];
	liveLwp?: Row[];
}): void {
	const slips = options.slips ?? [SLIP];
	const profiles = options.profiles ?? [];
	const structures = options.structures ?? [];
	const liveLwp = options.liveLwp ?? [];

	mocks.mockExecute.mockImplementation(async (sql: string) => {
		const text = String(sql);
		if (text.includes('FROM payroll_slips ps')) return [slips, undefined];
		if (text.includes('FROM employee_attendance')) return [liveLwp, undefined];
		if (text.includes('FROM employee_salary_profile'))
			return [profiles, undefined];
		if (text.includes('FROM salary_structures')) return [structures, undefined];
		return [[], undefined];
	});
}

const get = (query: string) =>
	GET(new Request(`http://localhost/api/payroll/export-sheet${query}`));

async function workbookSheet(res: Response) {
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(await res.arrayBuffer());
	const sheet = workbook.getWorksheet('Sheet1');
	if (!sheet) throw new Error('Sheet1 is missing from the exported workbook');
	return sheet;
}

describe('salary-sheet export — recorded salary context (#441)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			// Drizzle/mysql2 talks to the connection through query({ sql }, params).
			query: (options: { sql: string }) => mocks.mockExecute(options.sql),
			release: vi.fn(),
		});
		mocks.mockExecute.mockResolvedValue([[], undefined]);
	});

	it('writes one employee row whose loan comes from the period-effective agreement, not a later profile', async () => {
		grant('payroll:read');
		// Later profile first mirrors the old ORDER BY id DESC read, so taking the
		// first profile row is exactly the later-salary repair this test rejects.
		mockDb({ profiles: [LATER_PROFILE, COVERING_PROFILE] });

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		expect(sheet.getRow(7).getCell(2).value).toBe('EMP-007');
		expect(sheet.getRow(7).getCell(30).value).toBe(500);
		// The row after the one slip is the totals row: no duplicated employee row.
		expect(sheet.getRow(8).getCell(3).value).toBe('TOTAL');
	});

	it('keeps a recorded Contract slip out of the Payroll sheet and in the Contract sheet', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					salary_profile_id: 3,
					salary_profile_source: 'employee_salary_profile',
					salary_type: 'contract',
				},
			],
			profiles: [
				{
					...COVERING_PROFILE,
					id: 3,
					basic: '50000.00',
					basic_plus_da: '50000.00',
				},
			],
		});

		const payroll = await get(`?month=${MONTH}&salary_type=payroll`);
		expect(payroll.status).toBe(404);

		const contract = await get(`?month=${MONTH}&salary_type=contract`);
		expect(contract.status).toBe(200);
		const sheet = await workbookSheet(contract);
		expect(sheet.getRow(7).getCell(1).value).toBe('Asha Rao');
		expect(sheet.getRow(8).getCell(1).value).toBe('TOTAL');
	});

	it('shows live daily LWP fractions, including an unpaid HD half, without repricing gross', async () => {
		grant('payroll:read');
		mockDb({
			liveLwp: [
				{
					employee_id: 7,
					// 1.0 LWP + 0.5 from an HD row whose leave_days is 0.5.
					lwp_days: '1.5',
					attendance_rows: 3,
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// 31-day July, four Sundays: Present 25.5, Paid 29.5, LWP 1.5.
		expect(row.getCell(9).value).toBe(25.5);
		expect(row.getCell(10).value).toBe(29.5);
		expect(row.getCell(11).value).toBe(1.5);
		// Attendance evidence never changes the slip's money columns.
		expect(row.getCell(26).value).toBe(40000);
	});

	it('reconciles February PT, TDS, MLWF and the stored totals instead of recomputing them (#513)', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					month: '2026-02-01',
					tds: '1000.00',
					mlwf: '25.00',
					other_deductions: '175.00',
					total_deductions: '3000.00',
					net_pay: '37000.00',
				},
			],
		});

		const res = await get('?month=2026-02-01');

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// Gross is the slip's stored earnings total.
		expect(row.getCell(26).value).toBe(40000);
		// February PT stands as stored (₹200) — never re-priced to ₹300.
		expect(row.getCell(29).value).toBe(200);
		// MLWF is the stored amount in every month, not a June/December gate.
		expect(row.getCell(34).value).toBe(25);
		// Total deductions are the stored ₹3,000 with TDS inside them,
		// not recomputed around it.
		expect(row.getCell(35).value).toBe(3000);
		expect(row.getCell(36).value).toBe(37000);
		// The appended recorded columns: other deductions, signed adjustments,
		// employer contribution and employer cost.
		expect(sheet.getRow(6).getCell(37).value).toBe('OTHER DEDUCTIONS');
		expect(sheet.getRow(6).getCell(38).value).toBe('ADJUSTMENTS');
		expect(sheet.getRow(6).getCell(39).value).toBe('EMPLOYER CONTRIBUTION');
		expect(sheet.getRow(6).getCell(40).value).toBe('EMPLOYER COST');
		expect(row.getCell(37).value).toBe(175);
		expect(row.getCell(38).value).toBe(0);
		expect(row.getCell(40).value).toBe(40000);
	});

	it('shows the recorded overtime amount, signed adjustment and employer cost (#513)', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					ot_rate: '250.00',
					adjustment_amount: '-500.00',
					pf_employer: '1800.00',
					total_employer_contributions: '2000.00',
					employer_cost: '42000.00',
					calculation_snapshot: {
						version: 1,
						earnings: { overtime_amount: 600 },
						adjustments: [
							{ code: 'payroll_adjustment', label: 'Correction', amount: -500 },
						],
						totals: { adjustment_amount: -500 },
					},
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// OT AMOUNT is the snapshot amount, never the persisted overtime rate.
		expect(row.getCell(24).value).toBe(600);
		expect(row.getCell(38).value).toBe(-500);
		expect(row.getCell(39).value).toBe(2000);
		expect(row.getCell(40).value).toBe(42000);
	});

	it('writes hourly regular pay as its own numeric column so earnings reconcile (#509)', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					basic: '0.00',
					calculation_snapshot: {
						version: 1,
						pay_basis: 'hourly',
						earnings: {
							hourly_regular_amount: 38400,
							overtime_amount: 600,
						},
					},
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		expect(sheet.getRow(6).getCell(42).value).toBe('HOURLY REGULAR PAY');
		expect(sheet.getRow(6).getCell(43).value).toBe('MONTHLY EARNINGS');
		expect(row.getCell(42).value).toBe(38400);
		expect(row.getCell(43).value).toBe(0);
	});

	it('writes the Contract sheet’s in-hand amount as the stored net pay (#513)', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					salary_profile_id: 3,
					salary_profile_source: 'employee_salary_profile',
					salary_type: 'contract',
					tds: '1000.00',
					total_deductions: '3000.00',
					net_pay: '37000.00',
				},
			],
			profiles: [
				{
					...COVERING_PROFILE,
					id: 3,
					basic: '50000.00',
					basic_plus_da: '50000.00',
				},
			],
		});

		const res = await get(`?month=${MONTH}&salary_type=contract`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// Contract amount is the stored earnings total; in-hand is the stored
		// net after every deduction, not gross minus TDS alone.
		expect(row.getCell(3).value).toBe(40000);
		expect(row.getCell(5).value).toBe(37000);
	});

	it('falls back to the slip classification when no daily rows exist and never reads the summary cache', async () => {
		grant('payroll:read');
		mockDb({
			slips: [{ ...SLIP, lop_days: '2.00' }],
			liveLwp: [
				{
					employee_id: 7,
					lwp_days: '0',
					attendance_rows: 0,
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		expect(sheet.getRow(7).getCell(11).value).toBe(2);
		expect(
			mocks.mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('employee_attendance_summary')
			)
		).toBe(false);
	});
});
