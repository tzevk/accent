import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	withDb: mocks.mockWithDb,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/utils/api-permissions', () => ({
	ensurePermission: mocks.mockEnsurePermission,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read', UPDATE: 'update' },
}));

// Dynamic import after the hoisted mocks, matching the payroll route suites:
// a static import would load the route before vi.mock replaces its modules.
const { POST, GET } = await import('@/app/api/payroll/journals/route');

const SNAPSHOT = {
	version: 1,
	grossPay: 30000,
	roundedTotal: 26400,
	earnings: [{ name: 'Basic', amount: 30000 }],
	deductions: [{ name: 'Provident Fund', amount: 3600 }],
	employerContributions: [{ name: 'Employer Provident Fund', amount: 1800 }],
};

const ACCOUNTS_BODY = {
	earnings: { Basic: 'Salaries - Basic' },
	deductions: { 'Provident Fund': 'PF Payable' },
	employer_contributions: {
		'Employer Provident Fund': {
			expense_account: 'Employer PF Expense',
			liability_account: 'PF Payable',
		},
	},
	payroll_payable_account: 'Payroll Payable',
	bank_account: 'Salary Bank Account',
};

type Row = Record<string, unknown>;

interface FakeState {
	runStatus: string | null;
	slipRows: Row[];
	journalRows: Row[];
	nextJournalId: number;
}

let state: FakeState;

function makeFakeDb() {
	return {
		execute: vi.fn(async (sql: string, params: unknown[] = []) => {
			if (sql.includes('FROM payroll_runs')) {
				return [state.runStatus ? [{ status: state.runStatus }] : [], []];
			}
			if (sql.includes('FROM payroll_slips')) return [state.slipRows, []];
			if (sql.includes('SELECT') && sql.includes('slip_count')) {
				const filtered = state.journalRows
					.filter((r) => r.month === params[0])
					.filter((r) => params.length < 2 || r.status === params[1]);
				return [filtered, []];
			}
			if (sql.includes('SELECT') && sql.includes('frappe_payroll_journals')) {
				const filtered = state.journalRows.filter(
					(r) =>
						r.reference === params[0] ||
						String(r.reference).startsWith(`${params[0]}-R`)
				);
				return [
					filtered.map((r) => ({
						id: r.id,
						reference: r.reference,
						revision: r.revision,
						status: r.status,
						payload_hash: r.payload_hash,
					})),
					[],
				];
			}
			if (sql.includes('INSERT INTO frappe_payroll_journals')) {
				const row: Row = {
					id: state.nextJournalId++,
					reference: params[0],
					kind: params[1],
					month: params[2],
					posting_date: params[3],
					payment_date: params[4],
					payload_hash: params[5],
					payload: params[6],
					total_debit: params[7],
					total_credit: params[8],
					slip_count: params[9],
					status: 'posted',
					revision: params[10],
					created_by: params[11],
					created_at: '2026-11-01 10:00:00',
				};
				state.journalRows.push(row);
				return [{ insertId: row.id, affectedRows: 1 }, []];
			}
			return [[], []];
		}),
	};
}

let fakeDb: ReturnType<typeof makeFakeDb>;

const jsonRequest = (body: unknown, path = '/api/payroll/journals') =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const slipRow = (overrides: Row = {}): Row => ({
	slip_id: 12,
	employee_id: 8,
	employee_code: 'ACC002',
	frappe_snapshot: SNAPSHOT,
	payment_status: 'paid',
	payment_date: '2026-11-05',
	journalable: 1,
	...overrides,
});

beforeEach(() => {
	vi.clearAllMocks();
	state = {
		runStatus: 'finalized',
		slipRows: [slipRow()],
		journalRows: [],
		nextJournalId: 1,
	};
	fakeDb = makeFakeDb();
	mocks.mockEnsurePermission.mockResolvedValue({ user: { id: 9 } });
	mocks.mockWithDb.mockImplementation(async (fn: (db: unknown) => unknown) =>
		fn(fakeDb)
	);
	mocks.mockWithTransaction.mockImplementation(
		async (fn: (db: unknown) => unknown) => fn(fakeDb)
	);
});

describe('POST preview', () => {
	it('builds journals under payroll:read and persists nothing', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'preview',
				month: '2026-10',
				posting_date: '2026-10-31',
				accounts: ACCOUNTS_BODY,
			})
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data).toMatchObject({
			persisted: false,
			month: '2026-10-01',
			accrual: {
				reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
				totalDebit: 30000,
				totalCredit: 30000,
			},
			employer_contribution: {
				reference: 'ACCENT-PAYROLL-EMPLOYER-2026-10',
				totalDebit: 1800,
			},
			payment_journals: [
				{
					reference: 'ACCENT-PAYROLL-PAYMENT-2026-10-2026-11-05',
					totalDebit: 26400,
				},
			],
		});
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.anything(),
			'payroll',
			'read'
		);
		expect(state.journalRows).toHaveLength(0);
	});

	it('denies a caller without payroll:read and reads no slips', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);
		const response = await POST(
			jsonRequest({
				operation: 'preview',
				month: '2026-10',
				posting_date: '2026-10-31',
				accounts: ACCOUNTS_BODY,
			})
		);
		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('names legacy slips as excluded instead of pricing them', async () => {
		state.slipRows = [
			slipRow(),
			slipRow({
				slip_id: 13,
				employee_id: 9,
				frappe_snapshot: null,
				journalable: 0,
				payment_status: 'pending',
				payment_date: null,
			}),
		];
		const response = await POST(
			jsonRequest({
				operation: 'preview',
				month: '2026-10',
				posting_date: '2026-10-31',
				accounts: ACCOUNTS_BODY,
			})
		);
		const body = await response.json();
		expect(body.data.excluded_slips).toEqual([
			{
				slip_id: 13,
				employee_id: 9,
				reason: 'legacy-priced slip without a Frappe snapshot',
			},
		]);
		expect(body.data.accrual.slipCount).toBe(1);
	});

	it('refuses with missing_account when the operator mapping omits a component', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'preview',
				month: '2026-10',
				posting_date: '2026-10-31',
				accounts: { ...ACCOUNTS_BODY, deductions: {} },
			})
		);
		expect(response.status).toBe(422);
		const body = await response.json();
		expect(body.code).toBe('missing_account');
		expect(body.details.issues.join(' ')).toContain('Provident Fund');
	});
});

describe('POST generate', () => {
	const generateBody = (overrides: Record<string, unknown> = {}) => ({
		operation: 'generate',
		month: '2026-10',
		posting_date: '2026-10-31',
		accounts: ACCOUNTS_BODY,
		...overrides,
	});

	it('persists accrual and employer journals under payroll:update, idempotently', async () => {
		const first = await POST(jsonRequest(generateBody()));
		expect(first.status).toBe(200);
		const firstBody = await first.json();
		expect(firstBody.data.persisted).toBe(true);
		expect(firstBody.data.results).toEqual([
			expect.objectContaining({
				reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
				existing: false,
			}),
			expect.objectContaining({
				reference: 'ACCENT-PAYROLL-EMPLOYER-2026-10',
				existing: false,
			}),
		]);
		expect(mocks.mockEnsurePermission).toHaveBeenCalledWith(
			expect.anything(),
			'payroll',
			'update'
		);
		// Payment evidence is opt-in: the paid slip alone does not create it.
		expect(state.journalRows).toHaveLength(2);

		const second = await POST(jsonRequest(generateBody()));
		const secondBody = await second.json();
		expect(
			secondBody.data.results.every((r: { existing: boolean }) => r.existing)
		).toBe(true);
		expect(state.journalRows).toHaveLength(2);
	});

	it('persists payment evidence only for already-paid slips when requested', async () => {
		state.slipRows = [
			slipRow(),
			slipRow({
				slip_id: 13,
				employee_id: 9,
				payment_status: 'pending',
				payment_date: null,
			}),
		];
		const response = await POST(
			jsonRequest(generateBody({ include_payment: true }))
		);
		const body = await response.json();
		expect(response.status).toBe(200);
		expect(body.data.payment_journals).toHaveLength(1);
		expect(body.data.payment_journals[0]).toMatchObject({
			reference: 'ACCENT-PAYROLL-PAYMENT-2026-10-2026-11-05',
			slipCount: 1,
			totalDebit: 26400,
		});
		expect(state.journalRows.map((r) => r.reference)).toContain(
			'ACCENT-PAYROLL-PAYMENT-2026-10-2026-11-05'
		);
	});

	it('refuses a draft run and persists nothing', async () => {
		state.runStatus = 'draft';
		const response = await POST(jsonRequest(generateBody()));
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.code).toBe('journal_run_not_finalized');
		expect(state.journalRows).toHaveLength(0);
	});
});

describe('GET', () => {
	it('returns persisted posted evidence for the month', async () => {
		await POST(
			jsonRequest({
				operation: 'generate',
				month: '2026-10',
				posting_date: '2026-10-31',
				accounts: ACCOUNTS_BODY,
			})
		);
		const response = await GET(
			new Request('http://localhost/api/payroll/journals?month=2026-10')
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data.journals).toHaveLength(2);
		expect(body.data.journals[0]).toMatchObject({
			reference: 'ACCENT-PAYROLL-ACCRUAL-2026-10',
			status: 'posted',
			revision: 1,
		});
		expect(body.data.journals[0].payload.reference).toBe(
			'ACCENT-PAYROLL-ACCRUAL-2026-10'
		);
	});

	it('returns an empty list when nothing was generated', async () => {
		const response = await GET(
			new Request('http://localhost/api/payroll/journals?month=2026-10')
		);
		const body = await response.json();
		expect(response.status).toBe(200);
		expect(body.data.journals).toEqual([]);
	});
});
