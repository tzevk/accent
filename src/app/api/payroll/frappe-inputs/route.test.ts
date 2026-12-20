import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadFrappePayrollInputs } from '@/server/payroll/frappe-input-store';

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
const { POST, GET } = await import('@/app/api/payroll/frappe-inputs/route');

type Row = Record<string, unknown>;

interface FakeState {
	storedRow: Row | null;
	useRows: Row[];
	canonicalRows: Row[];
	runStatus: string | null;
	slipRows: Row[];
	assignmentRows: Row[];
	approvalRow: Row | null;
	termsUpsert: unknown[] | null;
	approvalUpsert: unknown[] | null;
	auditInserts: number;
}

const MONTHLY_TERMS = {
	basis: 'monthly',
	components: [
		{ name: 'Basic', abbreviation: 'BASIC', type: 'earning', amount: 30000 },
		{
			name: 'Provident Fund',
			abbreviation: 'PF',
			type: 'deduction',
			amount: 3600,
		},
	],
};

const TIMESHEET_TERMS = {
	basis: 'timesheet',
	hourlyRate: 500,
	hourlyComponent: 'Hourly Wages',
	components: [{ name: 'Hourly Wages', abbreviation: 'HW', type: 'earning' }],
};

function canonicalRow(overrides: Row = {}): Row {
	return {
		id: 42,
		employee_id: 7,
		effective_from: '2024-01-01',
		effective_to: null,
		is_active: 1,
		cancelled_at: null,
		updated_at: '2026-11-01 08:00:00',
		salary_type: 'monthly',
		employer_cost: '26000.00',
		gross_salary: null,
		gross: null,
		basic_plus_da: null,
		basic: null,
		da: null,
		hra: null,
		conveyance: null,
		call_allowance: null,
		other_allowances: '0.00',
		is_manual_override: 0,
		pf_applicable: 1,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		retention_applicable: 0,
		bonus_applicable: 0,
		monthly_bonus: 0,
		incentive_applicable: 0,
		insurance_applicable: 0,
		bonus: null,
		incentive: null,
		retention: null,
		insurance: null,
		loan_active: 0,
		loan_amount_per_month: null,
		advance_active: 0,
		advance_amount: null,
		tds_percentage: null,
		std_hours_per_day: '8.0',
		std_working_days: 26,
		ot_multiplier: '1.50',
		...overrides,
	};
}

function storedRow(terms: unknown, overrides: Row = {}): Row {
	return {
		profile_id: 42,
		terms: terms === null ? null : JSON.stringify(terms),
		india: null,
		income_tax: null,
		reviewed_by: 9,
		reviewed_at: '2026-12-01 09:00:00',
		canonical_updated_at: '2026-11-01 08:00:00',
		timeline_version: 2,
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
			if (sql.includes('INSERT INTO frappe_salary_profiles')) {
				state.termsUpsert = params;
				state.storedRow = storedRow(JSON.parse(String(params[2])), {
					india: params[3] === null ? null : String(params[3]),
					income_tax: params[4] === null ? null : String(params[4]),
					canonical_updated_at: params[5] === null ? null : String(params[5]),
					timeline_version: params[6],
				});
				return [{ affectedRows: 1, insertId: 0 }, []];
			}
			if (sql.includes('INSERT INTO frappe_payroll_timesheet_approvals')) {
				state.approvalUpsert = params;
				state.approvalRow = {
					id: 77,
					employee_id: params[0],
					profile_id: params[1],
					month: params[2],
					total_hours: params[3],
					source: params[4],
					approved_by: params[5],
					approved_at: '2026-12-15 10:00:00',
				};
				return [{ affectedRows: 1, insertId: 77 }, []];
			}
			if (sql.includes('FROM employee_salary_timelines')) {
				return [[{ employee_id: 7, version: 2 }], []];
			}
			if (sql.includes('FROM employees')) {
				const row = sql.includes('FOR UPDATE')
					? {
							id: 7,
							joining_date: '2024-01-01',
							hire_date: null,
							isDelete: 0,
						}
					: { id: 7, joining_date: '2024-01-01', hire_date: null };
				return [[row], []];
			}
			if (sql.includes('FROM employee_salary_profile')) {
				return [state.canonicalRows, []];
			}
			if (sql.includes('FROM employee_salary_payroll_use')) {
				return [state.useRows, []];
			}
			if (sql.includes('FROM frappe_salary_profiles')) {
				return [state.storedRow ? [state.storedRow] : [], []];
			}
			if (sql.includes('FROM payroll_runs')) {
				return [state.runStatus ? [{ status: state.runStatus }] : [], []];
			}
			if (sql.includes('FROM payroll_slips')) {
				return [state.slipRows, []];
			}
			if (sql.includes('FROM logged_activity_assignments')) {
				return [state.assignmentRows, []];
			}
			if (sql.includes('FROM frappe_payroll_timesheet_approvals')) {
				return [state.approvalRow ? [state.approvalRow] : [], []];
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

const jsonRequest = (body: unknown, path = '/api/payroll/frappe-inputs') =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

beforeEach(() => {
	vi.clearAllMocks();
	state = {
		storedRow: storedRow(null),
		useRows: [],
		canonicalRows: [canonicalRow()],
		runStatus: null,
		slipRows: [],
		assignmentRows: [],
		approvalRow: null,
		termsUpsert: null,
		approvalUpsert: null,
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

describe('POST save_terms', () => {
	it('denies a caller without payroll:update and writes nothing', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);
		const response = await POST(
			jsonRequest({
				operation: 'save_terms',
				employee_id: 7,
				profile_id: 42,
				terms: MONTHLY_TERMS,
			})
		);
		expect(response.status).toBe(403);
		expect(state.termsUpsert).toBeNull();
	});

	it('rejects terms with unknown component keys', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'save_terms',
				employee_id: 7,
				profile_id: 42,
				terms: {
					basis: 'monthly',
					components: [
						{
							name: 'Basic',
							abbreviation: 'BASIC',
							type: 'earning',
							amount: 1,
							surprise: true,
						},
					],
				},
			})
		);
		expect(response.status).toBe(400);
		const body = await response.json();
		expect(body.code).toBe('terms_invalid');
		expect(state.termsUpsert).toBeNull();
	});

	it('stores reviewed terms with explicit income-tax disable', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'save_terms',
				employee_id: 7,
				profile_id: 42,
				terms: MONTHLY_TERMS,
				india: { enableEpf: true },
				incomeTax: null,
			})
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data).toMatchObject({
			basis: 'monthly',
			reviewed: true,
			india_set: true,
			income_tax_set: false,
		});
		expect(JSON.parse(String(state.termsUpsert?.[2]))).toEqual(MONTHLY_TERMS);
		expect(JSON.parse(String(state.termsUpsert?.[3]))).toEqual({
			enableEpf: true,
		});
		expect(state.termsUpsert?.[4]).toBeNull();
		expect(state.auditInserts).toBe(1);
	});

	it('refuses to replace terms of an agreement payroll already used', async () => {
		state.storedRow = storedRow(MONTHLY_TERMS);
		state.useRows = [
			{
				id: 1,
				employee_id: 7,
				month: '2026-11-01',
				agreement_id: 42,
				agreement_source: 'employee_salary_profile',
				evidence: 'payroll_generation',
				is_ambiguous: 0,
				evidence_context: null,
				first_used_by: 9,
				first_used_at: '2026-11-30 10:00:00',
			},
		];
		const response = await POST(
			jsonRequest({
				operation: 'save_terms',
				employee_id: 7,
				profile_id: 42,
				terms: TIMESHEET_TERMS,
			})
		);
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.code).toBe('agreement_used');
		expect(state.termsUpsert).toBeNull();
	});
});

describe('POST approve_timesheet', () => {
	it('rejects a request that tries to supply hours', async () => {
		const response = await POST(
			jsonRequest({
				operation: 'approve_timesheet',
				employee_id: 7,
				month: '2026-12',
				hours: 10,
			})
		);
		expect(response.status).toBe(400);
		expect(state.approvalUpsert).toBeNull();
	});

	it('calculates hours on the server and returns the stored snapshot', async () => {
		state.storedRow = storedRow(TIMESHEET_TERMS);
		state.assignmentRows = [
			{
				assignment_id: 'a1',
				employee_id: 7,
				user_employee_id: null,
				daily_entries: JSON.stringify([
					{ date: '2026-12-02', hours: 7.5 },
					{ date: '2026-11-30', hours: 8 },
				]),
			},
			{
				assignment_id: 'a2',
				employee_id: null,
				user_employee_id: 7,
				daily_entries: JSON.stringify([{ date: '2026-12-03', hours: 2.25 }]),
			},
			{
				assignment_id: 'a3',
				employee_id: 99,
				user_employee_id: 7,
				daily_entries: JSON.stringify([{ date: '2026-12-03', hours: 100 }]),
			},
		];
		const response = await POST(
			jsonRequest({
				operation: 'approve_timesheet',
				employee_id: 7,
				month: '2026-12',
			})
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data.approval).toMatchObject({
			id: 77,
			employee_id: 7,
			profile_id: 42,
			month: '2026-12',
			hours: 9.75,
			approved_by: 9,
		});
		expect(state.approvalUpsert?.[3]).toBe('9.75');
		const source = JSON.parse(String(state.approvalUpsert?.[4]));
		expect(
			source.assignments.map((a: { assignment_id: string }) => a.assignment_id)
		).toEqual(['a1', 'a2']);
	});

	it('refuses monthly-basis agreements', async () => {
		state.storedRow = storedRow(MONTHLY_TERMS);
		const response = await POST(
			jsonRequest({
				operation: 'approve_timesheet',
				employee_id: 7,
				month: '2026-12',
			})
		);
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.code).toBe('invalid_basis');
		expect(state.approvalUpsert).toBeNull();
	});

	it('refuses when a slip already exists for the month', async () => {
		state.storedRow = storedRow(TIMESHEET_TERMS);
		state.slipRows = [{ id: 5 }];
		const response = await POST(
			jsonRequest({
				operation: 'approve_timesheet',
				employee_id: 7,
				month: '2026-12',
			})
		);
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.code).toBe('slip_exists');
		expect(state.approvalUpsert).toBeNull();
	});

	it('refuses a finalized or paid month', async () => {
		state.storedRow = storedRow(TIMESHEET_TERMS);
		state.runStatus = 'paid';
		const response = await POST(
			jsonRequest({
				operation: 'approve_timesheet',
				employee_id: 7,
				month: '2026-12',
			})
		);
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.code).toBe('month_locked');
		expect(state.approvalUpsert).toBeNull();
	});
});

describe('GET review read', () => {
	it('denies a caller without payroll:read', async () => {
		mocks.mockEnsurePermission.mockResolvedValue(
			new Response(JSON.stringify({ success: false }), { status: 403 })
		);
		const response = await GET(
			new Request(
				'http://localhost/api/payroll/frappe-inputs?employee_id=7&month=2026-12'
			)
		);
		expect(response.status).toBe(403);
	});

	it('returns the stored agreement, stored approval, and live hours', async () => {
		state.storedRow = storedRow(TIMESHEET_TERMS);
		state.approvalRow = {
			id: 77,
			employee_id: 7,
			profile_id: 42,
			month: '2026-12-01',
			total_hours: '9.75',
			source: JSON.stringify({
				source: 'logged_activity_assignments',
				month: '2026-12',
				total_hours: 9.75,
				assignments: [],
			}),
			approved_by: 9,
			approved_at: '2026-12-15 10:00:00',
		};
		state.assignmentRows = [
			{
				assignment_id: 'a1',
				employee_id: 7,
				user_employee_id: null,
				daily_entries: JSON.stringify([{ date: '2026-12-02', hours: 9.75 }]),
			},
		];
		const response = await GET(
			new Request(
				'http://localhost/api/payroll/frappe-inputs?employee_id=7&month=2026-12'
			)
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data.profile_id).toBe(42);
		expect(body.data.reviewed.terms.basis).toBe('timesheet');
		expect(body.data.approval.hours).toBe(9.75);
		expect(body.data.live_hours).toBe(9.75);
	});
});

describe('loadFrappePayrollInputs', () => {
	const member = (overrides: Record<string, unknown> = {}) => ({
		employee_id: 7,
		profile_id: 42,
		profile_source: 'employee_salary_profile',
		...overrides,
	});

	it('loads monthly terms with no timesheet requirement', async () => {
		state.storedRow = storedRow(MONTHLY_TERMS);
		const inputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [member()]);
		const input = inputs.get(7);
		expect(input?.profileId).toBe(42);
		expect(input?.terms.basis).toBe('monthly');
		expect(input?.timesheet).toBeNull();
		expect(input?.india).toBeNull();
		expect(input?.incomeTax).toBeNull();
	});

	it('blocks legacy salary-structure members', async () => {
		state.storedRow = storedRow(MONTHLY_TERMS);
		await expect(
			loadFrappePayrollInputs(fakeDb, '2026-12', [
				member({ profile_source: 'salary_structures' }),
			])
		).rejects.toMatchObject({ code: 'legacy_agreement' });
	});

	it('uses live Timesheet hours without an approval and prefers an approved snapshot', async () => {
		state.storedRow = storedRow(TIMESHEET_TERMS);
		state.assignmentRows = [
			{
				assignment_id: 'a1',
				employee_id: 7,
				user_employee_id: null,
				daily_entries: JSON.stringify([
					{ date: '2026-12-02', hours: 7.5 },
					{ date: '2026-12-03', hours: 2.25 },
					{ date: '2026-11-30', hours: 8 },
				]),
			},
		];
		const liveInputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [
			member(),
		]);
		expect(liveInputs.get(7)?.timesheet).toEqual({ id: null, hours: 9.75 });

		state.approvalRow = {
			id: 78,
			employee_id: 7,
			profile_id: 42,
			month: '2026-12-01',
			total_hours: '0.00',
			source: JSON.stringify({
				source: 'logged_activity_assignments',
				month: '2026-12',
				total_hours: 0,
				assignments: [],
			}),
			approved_by: 9,
			approved_at: '2026-12-15 10:00:00',
		};
		const inputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [member()]);
		expect(inputs.get(7)?.timesheet).toEqual({ id: 78, hours: 0 });
	});

	it('falls back to the canonical profile when a review predates an agreement change', async () => {
		state.storedRow = storedRow(MONTHLY_TERMS, {
			canonical_updated_at: '2026-10-01 08:00:00',
		});
		const inputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [member()]);
		expect(inputs.get(7)?.terms).toMatchObject({
			basis: 'monthly',
			components: expect.arrayContaining([
				expect.objectContaining({
					name: 'Basic',
					abbreviation: 'BASIC',
					amount: 15_600,
				}),
			]),
		});
		expect(inputs.get(7)?.india).toEqual({
			enableEpf: true,
			epfApplicable: true,
		});
	});

	it('derives terms from an unreviewed canonical profile', async () => {
		state.storedRow = storedRow(null);
		const inputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [member()]);
		expect(inputs.get(7)?.terms).toMatchObject({
			basis: 'monthly',
		});
		expect(inputs.get(7)?.india).toEqual({
			enableEpf: true,
			epfApplicable: true,
		});
	});

	it('derives hourly pay from an hourly profile and live Timesheet hours', async () => {
		state.storedRow = storedRow(null);
		state.canonicalRows = [
			canonicalRow({ salary_type: 'hourly', std_working_days: 21 }),
		];
		state.assignmentRows = [
			{
				assignment_id: 'a1',
				employee_id: 7,
				user_employee_id: null,
				daily_entries: JSON.stringify([{ date: '2026-12-02', hours: 8 }]),
			},
		];
		const inputs = await loadFrappePayrollInputs(fakeDb, '2026-12', [member()]);
		expect(inputs.get(7)?.terms).toMatchObject({
			basis: 'timesheet',
			hourlyRate: 130,
		});
		expect(inputs.get(7)?.timesheet).toEqual({ id: null, hours: 8 });
	});

	it('blocks PT/MLWF profiles when the Employee state is blank', async () => {
		state.storedRow = storedRow(null);
		state.canonicalRows = [canonicalRow({ pt_applicable: 1 })];
		await expect(
			loadFrappePayrollInputs(fakeDb, '2026-12', [member()])
		).rejects.toMatchObject({ code: 'employee_state_missing' });
	});
});
