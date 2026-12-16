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

// Dynamic import after the hoisted mocks, matching the payroll route suites.
const { POST, GET } = await import('@/app/api/payroll/corrections/route');

type Row = Record<string, unknown>;

interface FakeState {
	canonicalRows: Row[];
	storedRow: Row | null;
	slipRow: Row | null;
	runStatus: string | null;
	targetSlipExists: boolean;
	exitDate: string | null;
	corrections: Row[];
	nextCorrectionId: number;
	auditInserts: number;
}

const MONTHLY_TERMS = {
	basis: 'monthly',
	components: [
		{ name: 'Basic', abbreviation: 'BASIC', type: 'earning', amount: 30000 },
	],
};

const SNAPSHOT = {
	version: 1,
	basis: 'monthly',
	profileId: 42,
	earnings: [
		{
			name: 'Basic',
			abbreviation: 'BASIC',
			amount: 30000,
			defaultAmount: 30000,
			excludeFromTotal: false,
			taxable: true,
		},
	],
	deductions: [],
	employerContributions: [],
};

function correctionRow(overrides: Row = {}): Row {
	return {
		id: 55,
		employee_id: 7,
		source_slip_id: 101,
		source_month: '2026-01-01',
		component_name: 'Basic',
		component_abbreviation: 'BASIC',
		component_type: 'earning',
		component_taxable: 1,
		amount: '500.00',
		target_month: '2026-03-01',
		status: 'pending',
		idempotency_key: 'seed-key-55',
		payload_hash: 'a'.repeat(64),
		reason: 'Seeded correction',
		recorded_by: 9,
		recorded_at: '2026-02-10 09:00:00',
		consumed_by_slip_id: null,
		consumed_at: null,
		...overrides,
	};
}

interface FakeDb {
	execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
}

function makeFakeDb(state: FakeState): FakeDb {
	return {
		execute: vi.fn(async (sql: string, params: unknown[] = []) => {
			if (sql.includes('INSERT INTO payroll_audit_logs')) {
				state.auditInserts += 1;
				return [{ affectedRows: 1 }, []];
			}
			if (sql.includes('INSERT INTO frappe_payroll_corrections')) {
				const row = correctionRow({
					id: state.nextCorrectionId,
					employee_id: params[0],
					source_slip_id: params[1],
					source_month: params[2],
					component_name: params[3],
					component_abbreviation: params[4],
					component_type: params[5],
					component_taxable: params[6],
					amount: params[7],
					target_month: params[8],
					status: params[9],
					idempotency_key: params[10],
					payload_hash: params[11],
					reason: params[12],
					recorded_by: params[13],
				});
				state.nextCorrectionId += 1;
				state.corrections.push(row);
				return [{ affectedRows: 1, insertId: row.id }, []];
			}
			if (sql.includes('FROM frappe_payroll_corrections')) {
				if (sql.includes('WHERE idempotency_key')) {
					return [
						state.corrections.filter((r) => r.idempotency_key === params[0]),
						[],
					];
				}
				if (sql.includes('WHERE employee_id IN')) {
					const targetMonth = params[params.length - 1];
					const ids = params.slice(0, -1);
					return [
						state.corrections.filter(
							(r) =>
								ids.includes(r.employee_id) &&
								r.target_month === targetMonth &&
								r.status === 'pending'
						),
						[],
					];
				}
				return [state.corrections.filter((r) => r.id === params[0]), []];
			}
			if (sql.includes('FROM employee_salary_timelines')) {
				return [[{ employee_id: 7, version: 2 }], []];
			}
			if (sql.includes('FROM employees') && sql.includes('exit_date')) {
				return [[{ exit_date: state.exitDate }], []];
			}
			if (sql.includes('FROM employees')) {
				return [
					[
						{
							id: 7,
							joining_date: '2024-01-01',
							hire_date: null,
							isDelete: 0,
						},
					],
					[],
				];
			}
			if (sql.includes('FROM employee_salary_profile')) {
				return [state.canonicalRows, []];
			}
			if (sql.includes('FROM frappe_salary_profiles')) {
				return [state.storedRow ? [state.storedRow] : [], []];
			}
			if (sql.includes('FROM payroll_runs')) {
				return [state.runStatus ? [{ status: state.runStatus }] : [], []];
			}
			if (sql.includes('FROM payroll_slips')) {
				if (sql.includes('FOR UPDATE')) {
					return [state.slipRow ? [state.slipRow] : [], []];
				}
				return [state.targetSlipExists ? [{ id: 202 }] : [], []];
			}
			return [[], []];
		}),
	};
}

let state: FakeState;
let fakeDb: FakeDb;

const signedInAs = (id = 9) =>
	mocks.mockEnsurePermission.mockImplementation(async () => ({
		user: { id },
	}));

const jsonRequest = (body: unknown, path = '/api/payroll/corrections') =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const validBody = (overrides: Row = {}) => ({
	employee_id: 7,
	source_slip_id: 101,
	component_name: 'Basic',
	amount: 500,
	target_month: '2026-03',
	reason: 'Basic was underpaid for January',
	idempotency_key: 'correction-001',
	...overrides,
});

beforeEach(() => {
	vi.clearAllMocks();
	state = {
		canonicalRows: [
			{
				id: 42,
				employee_id: 7,
				effective_from: '2024-01-01',
				effective_to: null,
				is_active: 1,
				cancelled_at: null,
				updated_at: '2026-11-01 08:00:00',
				salary_type: 'payroll',
			},
		],
		storedRow: {
			profile_id: 42,
			terms: JSON.stringify(MONTHLY_TERMS),
			canonical_updated_at: '2026-11-01 08:00:00',
		},
		slipRow: {
			id: 101,
			employee_id: 7,
			month: '2026-01-01',
			payment_status: 'paid',
			frappe_snapshot: JSON.stringify(SNAPSHOT),
		},
		runStatus: null,
		targetSlipExists: false,
		exitDate: null,
		corrections: [],
		nextCorrectionId: 900,
		auditInserts: 0,
	};
	fakeDb = makeFakeDb(state);
	mocks.mockWithTransaction.mockImplementation(
		async (fn: (db: FakeDb) => unknown) => fn(fakeDb)
	);
	mocks.mockWithDb.mockImplementation(async (fn: (db: FakeDb) => unknown) =>
		fn(fakeDb)
	);
	signedInAs();
});

describe('POST /api/payroll/corrections', () => {
	it('denies a caller without payroll:update and writes nothing', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);
		const response = await POST(jsonRequest(validBody()));
		expect(response.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(state.corrections).toHaveLength(0);
		expect(state.auditInserts).toBe(0);
	});

	it('records a correction and returns it with replayed=false', async () => {
		const response = await POST(jsonRequest(validBody()));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.success).toBe(true);
		expect(body.data.replayed).toBe(false);
		expect(body.data.correction).toMatchObject({
			employee_id: 7,
			source_slip_id: 101,
			component_name: 'Basic',
			component_type: 'earning',
			amount: 500,
			target_month: '2026-03-01',
			status: 'pending',
			recorded_by: 9,
			idempotency_key: 'correction-001',
		});
		expect(state.auditInserts).toBe(1);
	});

	it('replays the same key and payload', async () => {
		const first = await POST(jsonRequest(validBody()));
		const second = await POST(jsonRequest(validBody()));
		const firstBody = await first.json();
		const secondBody = await second.json();
		expect(secondBody.data.replayed).toBe(true);
		expect(secondBody.data.correction.id).toBe(firstBody.data.correction.id);
		expect(state.corrections).toHaveLength(1);
	});

	it('rejects invalid bodies before any write', async () => {
		const missingReason = validBody();
		delete (missingReason as Row).reason;
		for (const body of [
			missingReason,
			validBody({ amount: 'not-money' }),
			validBody({ component_type: 'employer' }),
			validBody({ unknown_field: 1 }),
		]) {
			const response = await POST(jsonRequest(body));
			expect(response.status).toBe(400);
			const parsed = await response.json();
			expect(parsed.code).toBe('invalid_input');
		}
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(state.corrections).toHaveLength(0);
	});

	it('maps store refusals to their status and code', async () => {
		state.slipRow = { ...state.slipRow, payment_status: 'pending' } as Row;
		const response = await POST(jsonRequest(validBody()));
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body).toMatchObject({ success: false, code: 'slip_not_paid' });
		expect(state.corrections).toHaveLength(0);
	});

	it('rejects non-JSON bodies', async () => {
		const response = await POST(
			new Request('http://localhost/api/payroll/corrections', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{nope',
			})
		);
		expect(response.status).toBe(400);
		expect(state.corrections).toHaveLength(0);
	});
});

describe('GET /api/payroll/corrections', () => {
	it('denies a caller without payroll:read', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);
		const response = await GET(
			new Request(
				'http://localhost/api/payroll/corrections?employee_id=7&target_month=2026-03'
			)
		);
		expect(response.status).toBe(403);
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('returns only pending adapter lines for the employee and month', async () => {
		state.corrections = [
			correctionRow({ id: 1 }),
			correctionRow({ id: 2, status: 'consumed', consumed_by_slip_id: 202 }),
			correctionRow({ id: 3, status: 'pending_former_employee' }),
		];
		const response = await GET(
			new Request(
				'http://localhost/api/payroll/corrections?employee_id=7&target_month=2026-03'
			)
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.success).toBe(true);
		expect(body.data.corrections).toHaveLength(1);
		expect(body.data.corrections[0]).toMatchObject({
			correction_id: 1,
			source_month: '2026-01',
			target_month: '2026-03',
			component_name: 'Basic',
			amount: 500,
			is_additional_salary: true,
		});
	});

	it('accepts month as an alias for target_month', async () => {
		state.corrections = [correctionRow({ id: 1 })];
		const response = await GET(
			new Request(
				'http://localhost/api/payroll/corrections?employee_id=7&month=2026-03-01'
			)
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data.corrections).toHaveLength(1);
	});

	it('rejects missing or invalid query parameters', async () => {
		for (const path of [
			'/api/payroll/corrections',
			'/api/payroll/corrections?employee_id=abc&target_month=2026-03',
			'/api/payroll/corrections?employee_id=7',
		]) {
			const response = await GET(new Request(`http://localhost${path}`));
			expect(response.status).toBe(400);
		}
	});
});
