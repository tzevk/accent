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

/**
 * A Frappe-priced February slip (#501): every figure below is the stored
 * snapshot the calculation produced — PT 200 (not the legacy flat February
 * 300), a stored MLWF in February, loan/advance columns, TDS/LWF/other
 * deductions inside the stored totals, and one recorded LOP day. Gross is
 * Basic+DA+HRA+other allowances; deductions sum to the stored total.
 */
const FRAPPE_FEB_SLIP: Row = {
	...SLIP,
	id: 501,
	month: '2026-02-01',
	salary_profile_id: 701,
	salary_profile_source: 'payroll_agreements',
	salary_type: 'monthly',
	basic: '30000.00',
	da_used: '4500.00',
	da: '4500.00',
	hra: '10000.00',
	other_allowances: '5500.00',
	total_earnings: '50000.00',
	gross: '50000.00',
	pf_employee: '1800.00',
	pt: '200.00',
	mlwf: '50.00',
	lwf: '25.00',
	loan: '700.00',
	advance: '300.00',
	tds: '1000.00',
	other_deductions: '75.00',
	total_deductions: '4150.00',
	net_pay: '45850.00',
	lop_days: '1.00',
	days_absent: '1.00',
	days_leave: '0.00',
};

/** A fixed legacy DA rate that re-splits legacy slips but never a Frappe one. */
const FIXED_DA: Row[] = [
	{
		value_type: 'fixed',
		value: 2500,
		effective_from: '2026-04-01',
		effective_to: null,
	},
];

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
	da?: Row[];
	additionalSalaries?: Row[];
}): void {
	const slips = options.slips ?? [SLIP];
	const profiles = options.profiles ?? [];
	const structures = options.structures ?? [];
	const liveLwp = options.liveLwp ?? [];
	const da = options.da ?? [];
	const additionalSalaries = options.additionalSalaries ?? [];

	mocks.mockExecute.mockImplementation(async (sql: string) => {
		const text = String(sql);
		if (text.includes('FROM payroll_slips ps')) return [slips, undefined];
		if (text.includes('FROM employee_attendance')) return [liveLwp, undefined];
		if (text.includes('FROM payroll_schedules')) return [da, undefined];
		if (text.includes('FROM employee_salary_profile'))
			return [profiles, undefined];
		if (text.includes('FROM salary_structures')) return [structures, undefined];
		if (text.includes('FROM payroll_additional_salaries a'))
			return [additionalSalaries, undefined];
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

	it('shows the recorded Pay Basis, agreed amount and proration evidence', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					pay_basis: 'monthly',
					agreed_monthly_gross: '52000.00',
					month_working_days: '24.00',
					employment_working_days: '24.00',
					unpaid_leave_days: '0.50',
					paid_working_days: '23.50',
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const header = sheet.getRow(6);
		expect(header.getCell(37).value).toBe('PAY BASIS');
		expect(header.getCell(38).value).toBe('AGREED AMOUNT');
		expect(header.getCell(39).value).toBe('PAYABLE HOURS');
		expect(header.getCell(40).value).toBe('MONTH WORKING DAYS');
		expect(header.getCell(41).value).toBe('PAID WORKING DAYS');
		expect(header.getCell(42).value).toBe('UNPAID LEAVE DAYS');
		const row = sheet.getRow(7);
		expect(row.getCell(37).value).toBe('Monthly salary');
		expect(row.getCell(38).value).toBe(52000);
		expect(row.getCell(39).value).toBe('');
		expect(row.getCell(40).value).toBe(24);
		expect(row.getCell(41).value).toBe(23.5);
		expect(row.getCell(42).value).toBe(0.5);
	});

	it('keeps an agreed February slip’s stored PT and totals', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					month: '2026-02-01',
					pay_basis: 'monthly',
					agreed_monthly_gross: '50000.00',
					total_earnings: '50000.00',
					total_deductions: '2000.00',
					net_pay: '48000.00',
					pt: '200.00',
				},
			],
		});

		const res = await get('?month=2026-02-01');

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// The legacy February PT rule (₹300) must not replace the stored snapshot.
		expect(row.getCell(26).value).toBe(50000);
		expect(row.getCell(29).value).toBe(200);
		expect(row.getCell(35).value).toBe(2000);
		expect(row.getCell(36).value).toBe(48000);
	});

	it('shows an hourly slip’s agreed wage and Payable Hours', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					pay_basis: 'hourly',
					agreed_hourly_wage: '275.50',
					payable_hours: '104.3333',
					timesheet_submission_version: 2,
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		expect(row.getCell(37).value).toBe('Hourly wage');
		expect(row.getCell(38).value).toBe(275.5);
		expect(row.getCell(39).value).toBe(104.3333);
		// No legacy CTC/Hourly Rate columns exist in the sheet; the hourly wage
		// is the agreed amount column above.
	});

	it('leaves the Pay Basis columns blank on a legacy slip', async () => {
		grant('payroll:read');
		mockDb({});

		const res = await get(`?month=${MONTH}`);

		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		expect(row.getCell(37).value).toBe('');
		expect(row.getCell(38).value).toBe('');
		expect(row.getCell(39).value).toBe('');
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

	it('reports a February Frappe slip exactly as stored, independent of every legacy rule', async () => {
		grant('payroll:read');
		mockDb({
			slips: [FRAPPE_FEB_SLIP],
			da: FIXED_DA,
			// A covering legacy agreement whose loan/advance instructions
			// must never replace the Frappe slip's stored columns.
			profiles: [
				{
					...COVERING_PROFILE,
					id: 801,
					effective_from: '2026-01-01',
					loan_amount_per_month: '500.00',
					advance_active: 1,
					advance_amount: '900.00',
				},
			],
			// Live attendance disagrees with the recorded LOP day; the
			// stored `lop_days` is what the Frappe calculation was priced from.
			liveLwp: [{ employee_id: 7, lwp_days: '3', attendance_rows: 5 }],
		});

		const res = await get('?month=2026-02-01');

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// Stored Basic/DA stand: the fixed legacy DA rate never re-splits them.
		expect(row.getCell(16).value).toBe(30000);
		expect(row.getCell(17).value).toBe(4500);
		// Stored PT stands in February (not the legacy flat 300) and the
		// stored MLWF is not gated to June/December.
		expect(row.getCell(29).value).toBe(200);
		expect(row.getCell(34).value).toBe(50);
		// Stored loan/advance stand, never the covering legacy profile's.
		expect(row.getCell(30).value).toBe(700);
		expect(row.getCell(31).value).toBe(300);
		expect(row.getCell(32).value).toBe(1000);
		// Stored totals stand, TDS/LWF/other deductions included.
		expect(row.getCell(26).value).toBe(50000);
		expect(row.getCell(35).value).toBe(4150);
		expect(row.getCell(36).value).toBe(45850);
		// Recorded LWP stands over live attendance: 28-day February with
		// four Sundays, one LOP day — Present 23, Paid 27.
		expect(row.getCell(8).value).toBe(28);
		expect(row.getCell(11).value).toBe(1);
		expect(row.getCell(10).value).toBe(27);
		expect(row.getCell(9).value).toBe(23);
		// No legacy rate search and no live-attendance fetch for this slip.
		const statements = mocks.mockExecute.mock.calls.map(([sql]) => String(sql));
		expect(
			statements.some((sql) => sql.includes('FROM payroll_schedules'))
		).toBe(false);
		expect(
			statements.some((sql) => sql.includes('FROM employee_attendance'))
		).toBe(false);
	});

	it('still applies the February PT, MLWF gate and DA rate to a legacy February slip', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...SLIP,
					month: '2026-02-01',
					pt: '200.00',
					mlwf: '50.00',
					lop_days: '2.00',
				},
			],
			da: FIXED_DA,
		});

		const res = await get('?month=2026-02-01');

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		// The legacy rules are untouched: flat February PT, MLWF only in
		// June/December, and the scheduled DA re-splits Basic+DA.
		expect(row.getCell(29).value).toBe(300);
		expect(row.getCell(34).value).toBe(0);
		expect(row.getCell(17).value).toBe(2500);
		expect(row.getCell(16).value).toBe(27500);
		expect(row.getCell(26).value).toBe(40000);
		expect(row.getCell(35).value).toBe(2100);
		expect(row.getCell(36).value).toBe(37900);
		expect(row.getCell(11).value).toBe(2);
	});

	it('reports a Frappe Contract slip in-hand amount as its stored net pay', async () => {
		grant('payroll:read');
		mockDb({
			slips: [
				{
					...FRAPPE_FEB_SLIP,
					month: MONTH,
					salary_type: 'contract',
				},
			],
		});

		const res = await get(`?month=${MONTH}&salary_type=contract`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		const row = sheet.getRow(7);
		expect(row.getCell(3).value).toBe(50000);
		expect(row.getCell(4).value).toBe(1000);
		// Stored net pay, not gross-minus-TDS alone.
		expect(row.getCell(5).value).toBe(45850);
		expect(sheet.getRow(8).getCell(5).value).toBe(45850);
	});
});

describe('salary-sheet export — Additional Salary application (#496)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			query: (options: { sql: string }) => mocks.mockExecute(options.sql),
			release: vi.fn(),
		});
		mocks.mockExecute.mockResolvedValue([[], undefined]);
	});

	it('shows the signed line, source month, and destination net effect', async () => {
		grant('payroll:read');
		mockDb({
			additionalSalaries: [
				{
					id: 77,
					payroll_correction_id: 12,
					employee_id: 7,
					employee_name: 'Asha Rao',
					employee_code: 'EMP-007',
					destination_month: MONTH,
					source_month: '2026-05-01',
					component: 'basic',
					component_kind: 'earning',
					amount: '500.00',
					currency: 'INR',
					status: 'applied',
					settlement_state: 'payroll',
					settlement_reason: null,
					reserved_slip_id: null,
					applied_slip_id: 42,
					reason: 'Verified correction',
				},
			],
		});

		const res = await get(`?month=${MONTH}`);

		expect(res.status).toBe(200);
		const sheet = await workbookSheet(res);
		expect(sheet.getRow(6).getCell(43).value).toBe(
			'ADDITIONAL SALARY (NET EFFECT)'
		);
		expect(sheet.getRow(6).getCell(44).value).toBe('CORRECTION SOURCE MONTHS');
		expect(sheet.getRow(7).getCell(43).value).toBe(500);
		expect(sheet.getRow(7).getCell(44).value).toBe('2026-05');
		// The base net was 38000; the applied earning adds exactly 500 once.
		expect(sheet.getRow(7).getCell(36).value).toBe(38500);
	});
});
