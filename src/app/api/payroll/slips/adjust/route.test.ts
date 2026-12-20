import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse as NextResponseCtor } from 'next/server';

import { payrollAuditRows } from '@/app/api/payroll/audit-rows';
import {
	computeDraftFingerprint,
	parseFrappeSlipSnapshot,
	type FrappeDraftSlipRow,
} from '@/server/payroll/frappe-draft-adjustment';
import { priceFrappePayroll } from '@/server/payroll/frappe-price';

const mocks = vi.hoisted(() => ({
	mockEnsurePermission: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockLoadFrappePayrollInputs: vi.fn(),
	mockPrepareFrappeGeneration: vi.fn(),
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
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
}));
vi.mock('@/server/payroll/frappe-input-store', () => ({
	loadFrappePayrollInputs: mocks.mockLoadFrappePayrollInputs,
}));
vi.mock('@/server/payroll/frappe-generation', () => ({
	prepareFrappeGeneration: mocks.mockPrepareFrappeGeneration,
}));

type Row = Record<string, unknown>;

interface FakeState {
	runRow: Row | null;
	slipRow: Row | null;
	employeeMissing: boolean;
	auditFails: boolean;
	updateAffected: number;
	updateCalls: { sql: string; params: unknown[] }[];
	executedSql: string[];
}

const indiaPriced = priceFrappePayroll({
	employeeId: 7,
	month: '2026-02-01',
	periodEnd: '2026-02-28',
	employmentStart: '2026-01-01',
	employmentEnd: null,
	profileId: 27,
	terms: {
		basis: 'monthly',
		components: [
			{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 15_000 },
			{ name: 'HRA', abbreviation: 'H', type: 'earning', amount: 10_000 },
			{
				name: 'Loan Recovery',
				abbreviation: 'LR',
				type: 'deduction',
				amount: 1_000,
			},
		],
	},
	timesheet: null,
	calendar: {
		totalWorkingDays: 26,
		paymentDays: 26,
		partialEmployment: false,
		unpaidDays: 0,
		endDate: '2026-02-28',
	},
	india: {
		enableEsic: true,
		enableProfessionalTax: true,
		employmentState: 'Maharashtra',
		gender: 'Female',
	},
	incomeTax: null,
});

function slipRowOf(overrides: Row = {}): Row {
	const priced = indiaPriced;
	return {
		id: 55,
		employee_id: 7,
		month: '2026-02-01',
		payment_status: 'pending',
		frappe_snapshot: JSON.stringify(priced.frappe_snapshot),
		frappe_submitted_at: null,
		salary_profile_id: 27,
		gross: priced.gross,
		ctc_used: priced.ctc_used,
		basis_hours: priced.basis_hours,
		hourly_rate: priced.hourly_rate,
		logged_hours: priced.logged_hours,
		da_used: priced.da_used,
		da: priced.da,
		basic: priced.basic,
		hra: priced.hra,
		conveyance: priced.conveyance,
		call_allowance: priced.call_allowance,
		other_allowances: priced.other_allowances,
		bonus: priced.bonus,
		incentive: priced.incentive,
		ot_rate: priced.ot_rate,
		total_earnings: priced.total_earnings,
		pf_employee: priced.pf_employee,
		esic_employee: priced.esic_employee,
		pt: priced.pt,
		mlwf: priced.mlwf,
		retention: priced.retention,
		lwf: priced.lwf,
		tds: priced.tds,
		other_deductions: priced.other_deductions,
		total_deductions: priced.total_deductions,
		net_pay: priced.net_pay,
		pf_employer: priced.pf_employer,
		esic_employer: priced.esic_employer,
		mlwf_employer: priced.mlwf_employer,
		insurance: priced.insurance,
		gratuity: priced.gratuity,
		pf_admin: priced.pf_admin,
		edli: priced.edli,
		total_employer_contributions: priced.total_employer_contributions,
		employer_cost: priced.employer_cost,
		full_month_gross: priced.full_month.gross,
		standard_working_days: priced.attendance.standard_working_days,
		days_present: priced.attendance.days_present,
		days_absent: priced.attendance.days_absent,
		days_leave: priced.attendance.days_leave,
		payable_days: priced.attendance.payable_days,
		lop_days: priced.attendance.lop_days,
		overtime_hours: priced.attendance.overtime_hours,
		...overrides,
	};
}

function fingerprintOf(row: Row): string {
	return computeDraftFingerprint(
		row as unknown as FrappeDraftSlipRow,
		parseFrappeSlipSnapshot(row.frappe_snapshot)
	);
}

interface FakeDb {
	execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
}

function makeFakeDb(state: FakeState): FakeDb {
	const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
		state.executedSql.push(sql);
		if (sql.includes('INSERT INTO payroll_audit_logs')) {
			if (state.auditFails) throw new Error('audit insert failed');
			return [{ affectedRows: 1 }, []];
		}
		if (sql.includes('UPDATE payroll_slips')) {
			state.updateCalls.push({ sql, params });
			return [{ affectedRows: state.updateAffected }, []];
		}
		if (sql.includes('FROM payroll_runs')) {
			return [state.runRow ? [{ ...state.runRow }] : [], []];
		}
		if (sql.includes('FROM employee_salary_timelines')) {
			return [[{ employee_id: 7, version: 2 }], []];
		}
		if (sql.includes('FROM employees')) {
			return [
				state.employeeMissing
					? []
					: [
							{
								id: 7,
								joining_date: '2025-01-01',
								hire_date: null,
								isDelete: 0,
							},
						],
				[],
			];
		}
		if (sql.includes('FROM payroll_slips')) {
			return [state.slipRow ? [{ ...state.slipRow }] : [], []];
		}
		throw new Error(`Unexpected SQL in fake db: ${sql.slice(0, 120)}`);
	});
	return { execute: execute as FakeDb['execute'] };
}

let state: FakeState;
let db: FakeDb;

function grant(...keys: string[]) {
	mocks.mockEnsurePermission.mockImplementation(
		async (_request: Request, resource: string, permission: string) =>
			keys.includes(`${resource}:${permission}`)
				? { user: { id: 99 } }
				: NextResponseCtor.json(
						{ success: false, error: 'Forbidden: missing permission' },
						{ status: 403 }
					)
	);
}

// Dynamic imports after the hoisted mocks, matching the payroll route suites.
async function post(body: unknown) {
	const { POST } = await import('@/app/api/payroll/slips/adjust/route');
	const request = new Request('http://localhost/api/payroll/slips/adjust', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	return POST(request);
}

async function get(query: string) {
	const { GET } = await import('@/app/api/payroll/slips/adjust/route');
	return GET(new Request(`http://localhost/api/payroll/slips/adjust?${query}`));
}

function adjustBody(overrides: Row = {}) {
	const row = state.slipRow as Row;
	let fingerprint = 'unused';
	try {
		fingerprint = fingerprintOf(row);
	} catch {
		// Legacy slips refuse before the fingerprint is ever compared.
	}
	return {
		action: 'adjust_component',
		slip_id: 55,
		component_type: 'deduction',
		component_name: 'Loan Recovery',
		component_abbreviation: 'LR',
		amount: 1500,
		reason: 'Loan statement checked',
		fingerprint,
		...overrides,
	};
}

function updateParamFor(
	sql: string,
	params: unknown[],
	column: string
): unknown {
	const columns = [...sql.matchAll(/(\w+) = \?/g)].map((match) => match[1]);
	return params[columns.indexOf(column)];
}

beforeEach(() => {
	vi.clearAllMocks();
	state = {
		runRow: {
			id: 3,
			month: 2,
			year: 2026,
			run_number: 1,
			status: 'draft',
			total_employees: null,
			total_gross: null,
			total_deductions: null,
			total_net_pay: null,
			total_employer_contribution: null,
			finalized_by: null,
			finalized_at: null,
		},
		slipRow: slipRowOf(),
		employeeMissing: false,
		auditFails: false,
		updateAffected: 1,
		updateCalls: [],
		executedSql: [],
	};
	db = makeFakeDb(state);
	mocks.mockWithTransaction.mockImplementation(
		async (fn: (db: FakeDb) => unknown) => fn(db)
	);
	mocks.mockWithDb.mockImplementation(async (fn: (db: FakeDb) => unknown) =>
		fn(db)
	);
	grant('payroll:update', 'payroll:read');
});

describe('POST adjust_component', () => {
	it('adjusts a deduction line atomically under run, employee and slip locks with a required audit', async () => {
		const response = await post(adjustBody());
		const payload = await response.json();
		expect(response.status).toBe(200);
		expect(payload.success).toBe(true);
		expect(payload.data).toMatchObject({
			slip_id: 55,
			employee_id: 7,
			month: '2026-02',
			action: 'adjust_component',
			component: {
				component_type: 'deduction',
				component_name: 'Loan Recovery',
				previous_amount: 1000,
				new_amount: 1500,
			},
			figures: {
				gross: indiaPriced.gross,
				total_deductions: indiaPriced.total_deductions + 500,
				net_pay: indiaPriced.net_pay - 500,
			},
		});
		expect(payload.data.fingerprint).not.toBe(adjustBody().fingerprint);

		const lockOrder = state.executedSql
			.filter((sql) => sql.includes('FOR UPDATE'))
			.map((sql) =>
				sql.includes('payroll_runs')
					? 'run'
					: sql.includes('FROM employees')
						? 'employee'
						: sql.includes('payroll_slips')
							? 'slip'
							: 'other'
			);
		expect(lockOrder).toEqual(['run', 'employee', 'other', 'slip']);

		expect(state.updateCalls).toHaveLength(1);
		const { sql, params } = state.updateCalls[0];
		expect(sql).toContain('frappe_submitted_at IS NULL');
		expect(updateParamFor(sql, params, 'net_pay')).toBe(
			indiaPriced.net_pay - 500
		);
		expect(updateParamFor(sql, params, 'total_deductions')).toBe(
			indiaPriced.total_deductions + 500
		);
		const snapshotParam = params[params.length - 2] as string;
		const writtenSnapshot = JSON.parse(snapshotParam) as {
			deductions: { name: string; amount: number }[];
			adjustments: Record<string, unknown>[];
		};
		expect(
			writtenSnapshot.deductions.find((row) => row.name === 'Loan Recovery')
				?.amount
		).toBe(1500);
		expect(writtenSnapshot.adjustments).toHaveLength(1);

		const audits = payrollAuditRows(db.execute as never);
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			entityType: 'payroll_slip',
			entityId: 55,
			employeeId: 7,
			action: 'update',
			payrollRunId: 3,
			month: 2,
			year: 2026,
			performedBy: 99,
		});
		expect(audits[0].oldValues).toMatchObject({
			component_name: 'Loan Recovery',
			previous_amount: 1000,
			reason: 'Loan statement checked',
		});
		expect(audits[0].newValues).toMatchObject({
			component_name: 'Loan Recovery',
			new_amount: 1500,
		});
	});

	it('rolls the whole adjustment back when the required audit cannot be written', async () => {
		state.auditFails = true;
		const response = await post(adjustBody());
		expect(response.status).toBe(500);
		const payload = await response.json();
		expect(payload.success).toBe(false);
		expect(state.updateCalls).toHaveLength(1);
	});

	it('allows a signed negative deduction amount', async () => {
		const response = await post(adjustBody({ amount: -500 }));
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data.figures.net_pay).toBe(indiaPriced.net_pay + 1500);
	});

	it('conflicts on a stale fingerprint without writing', async () => {
		const response = await post(adjustBody({ fingerprint: 'stale-value' }));
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('stale_fingerprint');
		expect(payload.details.current_fingerprint).toBe(
			fingerprintOf(state.slipRow as Row)
		);
		expect(state.updateCalls).toHaveLength(0);
	});

	it('refuses submitted, paid, legacy and locked-run slips by name', async () => {
		state.slipRow = {
			...slipRowOf(),
			frappe_submitted_at: '2026-12-15 10:00:00',
		};
		let payload = await (await post(adjustBody())).json();
		expect(payload.code).toBe('slip_submitted');

		state.slipRow = slipRowOf({ payment_status: 'paid' });
		payload = await (await post(adjustBody())).json();
		expect(payload.code).toBe('slip_paid');

		state.slipRow = slipRowOf({ frappe_snapshot: null });
		// Fingerprint is never reached for a legacy slip; any value works.
		payload = await (await post(adjustBody({ fingerprint: 'x' }))).json();
		expect(payload.code).toBe('not_frappe_priced');
		expect(payload).toMatchObject({ success: false });

		state.slipRow = slipRowOf();
		state.runRow = { ...(state.runRow as Row), status: 'finalized' };
		payload = await (await post(adjustBody())).json();
		expect(payload.code).toBe('payroll_run_locked');

		state.runRow = null;
		payload = await (await post(adjustBody())).json();
		expect(payload.code).toBe('run_not_draft');
		expect(state.updateCalls).toHaveLength(0);
	});

	it('reprices an earning edit through India calculations from the frozen inputs', async () => {
		const response = await post(
			adjustBody({
				component_type: 'earning',
				component_name: 'Basic',
				component_abbreviation: 'B',
				amount: 16000,
			})
		);
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data.figures).toMatchObject({
			gross: 26_000,
			net_pay: indiaPriced.net_pay + 692.5,
		});
		const { sql, params } = state.updateCalls[0];
		expect(updateParamFor(sql, params, 'esic_employee')).toBe(120);
		expect(updateParamFor(sql, params, 'esic_employer')).toBe(520);
	});

	it('refuses edits when the snapshot carries no frozen pricing inputs', async () => {
		const snapshot = JSON.parse(
			String((state.slipRow as Row).frappe_snapshot)
		) as Row;
		delete snapshot.pricingInput;
		state.slipRow = slipRowOf({ frappe_snapshot: JSON.stringify(snapshot) });
		const response = await post(adjustBody());
		expect(response.status).toBe(422);
		expect((await response.json()).code).toBe('pricing_input_unavailable');
		expect(state.updateCalls).toHaveLength(0);
	});

	it('refuses no-ops, negative earnings and excess precision', async () => {
		let response = await post(adjustBody({ amount: 1000 }));
		expect((await response.json()).code).toBe('amount_unchanged');

		response = await post(
			adjustBody({
				component_type: 'earning',
				component_name: 'Basic',
				component_abbreviation: 'B',
				amount: -1,
			})
		);
		expect((await response.json()).code).toBe('negative_earning_not_editable');

		response = await post(adjustBody({ amount: 1500.005 }));
		expect((await response.json()).code).toBe('amount_precision');
		expect(state.updateCalls).toHaveLength(0);
	});

	it('names missing and ambiguous component identities', async () => {
		let response = await post(adjustBody({ component_name: 'Missing' }));
		expect(response.status).toBe(404);
		expect((await response.json()).code).toBe('component_not_found');

		const snapshot = JSON.parse(
			String((state.slipRow as Row).frappe_snapshot)
		) as {
			deductions: Record<string, unknown>[];
		};
		snapshot.deductions.push({
			name: 'Loan Recovery',
			abbreviation: 'LR',
			amount: 5,
			defaultAmount: 5,
			excludeFromTotal: false,
			taxable: false,
		});
		state.slipRow = slipRowOf({
			frappe_snapshot: JSON.stringify(snapshot),
		});
		response = await post(adjustBody());
		expect(response.status).toBe(409);
		expect((await response.json()).code).toBe('component_ambiguous');
	});

	it('requires payroll:update and a valid strict body before any transaction', async () => {
		grant('payroll:read');
		let response = await post(adjustBody());
		expect(response.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();

		grant('payroll:update');
		response = await post(adjustBody({ reason: '' }));
		expect(response.status).toBe(400);
		response = await post(adjustBody({ unexpected: true }));
		expect(response.status).toBe(400);
		response = await post({ action: 'delete_component', slip_id: 55 });
		expect(response.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});
});

describe('POST recalculate', () => {
	const member = {
		employee_id: 7,
		employee_code: 'ACC007',
		name: 'Test Employee',
		employee_type: 'payroll',
		employment_start: '2026-01-01',
		employment_end: null,
		profile_date: '2026-02-01',
		salary_profile: {},
		profile_source: 'canonical',
		profile_id: 27,
		salary_type: 'payroll',
		salary_issue: null,
		salary_conflict_ids: [],
		salary_ctc_source: 'employer_cost',
		issue: null,
	};

	it('reprices the draft from current reviewed inputs', async () => {
		const repriced = priceFrappePayroll({
			employeeId: 7,
			month: '2026-02-01',
			periodEnd: '2026-02-28',
			employmentStart: '2026-01-01',
			employmentEnd: null,
			profileId: 27,
			terms: {
				basis: 'monthly',
				components: [
					{ name: 'Basic', abbreviation: 'B', type: 'earning', amount: 16_000 },
				],
			},
			timesheet: null,
			calendar: {
				totalWorkingDays: 26,
				paymentDays: 26,
				partialEmployment: false,
				unpaidDays: 0,
				endDate: '2026-02-28',
			},
			india: null,
			incomeTax: null,
		});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue({
			month: '2026-02',
			members: [member],
			excluded: [],
		});
		mocks.mockLoadFrappePayrollInputs.mockResolvedValue(
			new Map([
				[
					7,
					{
						profileId: 27,
						terms: {
							basis: 'monthly',
							components: [
								{
									name: 'Basic',
									abbreviation: 'B',
									type: 'earning',
									amount: 16_000,
								},
							],
						},
						india: null,
						incomeTax: null,
						timesheet: null,
					},
				],
			])
		);
		mocks.mockPrepareFrappeGeneration.mockReturnValue(() => repriced);

		const response = await post({
			action: 'recalculate',
			slip_id: 55,
			reason: 'Terms corrected in the Salary Profile',
			fingerprint: fingerprintOf(state.slipRow as Row),
		});
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data).toMatchObject({
			action: 'recalculate',
			figures: { gross: 16_000, net_pay: 16_000 },
			adjustments_reset: false,
			profile_changed: false,
		});
		expect(state.updateCalls).toHaveLength(1);
		const audits = payrollAuditRows(db.execute as never);
		expect(audits[0].newValues).toMatchObject({
			action: 'recalculate',
			reason: 'Terms corrected in the Salary Profile',
		});
	});

	it('keeps named input blockers from the loaders', async () => {
		mocks.mockLoadPayrollRunRoster.mockResolvedValue({
			month: '2026-02',
			members: [member],
			excluded: [],
		});
		mocks.mockLoadFrappePayrollInputs.mockRejectedValue(
			Object.assign(new Error('Pay terms have not been reviewed'), {
				status: 409,
				code: 'terms_unreviewed',
			})
		);
		const response = await post({
			action: 'recalculate',
			slip_id: 55,
			reason: 'Retry after review',
			fingerprint: fingerprintOf(state.slipRow as Row),
		});
		expect(response.status).toBe(409);
		const payload = await response.json();
		expect(payload.code).toBe('terms_unreviewed');
		expect(state.updateCalls).toHaveLength(0);
	});
});

describe('GET context', () => {
	it('returns components, editability and the write fingerprint under payroll:read', async () => {
		const response = await get('slip_id=55');
		expect(response.status).toBe(200);
		const payload = await response.json();
		expect(payload.data).toMatchObject({
			slip_id: 55,
			employee_id: 7,
			month: '2026-02',
			submitted: false,
			frappe_priced: true,
			blockers: [],
			earning_edit_refusal_code: null,
			fingerprint: fingerprintOf(state.slipRow as Row),
		});
		const loan = payload.data.components.find(
			(entry: { component_name: string }) =>
				entry.component_name === 'Loan Recovery'
		);
		expect(loan).toMatchObject({ editable: true, amount: 1000 });
		const basic = payload.data.components.find(
			(entry: { component_name: string }) => entry.component_name === 'Basic'
		);
		expect(basic).toMatchObject({ editable: true });
	});

	it('validates slip_id, permission and existence', async () => {
		expect((await get('')).status).toBe(400);
		expect((await get('slip_id=abc')).status).toBe(400);

		grant('payroll:update');
		expect((await get('slip_id=55')).status).toBe(403);

		grant('payroll:read');
		state.slipRow = null;
		const response = await get('slip_id=55');
		expect(response.status).toBe(404);
		expect((await response.json()).code).toBe('slip_not_found');
	});
});
