import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockSavePayrollRunRoster: vi.fn(),
	mockLoadFrozenPayrollRunRoster: vi.fn(),
	mockRecordSalaryAgreementUse: vi.fn(),
	mockFreezeMonthAllocations: vi.fn(),
	mockResolveActivation: vi.fn(),
	mockDiscoverCandidates: vi.fn(),
	mockReadProvenance: vi.fn(),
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
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
	savePayrollRunRoster: mocks.mockSavePayrollRunRoster,
	loadFrozenPayrollRunRoster: mocks.mockLoadFrozenPayrollRunRoster,
}));
vi.mock('@/lib/salary-profile-store', () => ({
	recordSalaryAgreementUse: mocks.mockRecordSalaryAgreementUse,
}));
vi.mock('@/lib/company-expenditure', () => ({
	freezeMonthAllocations: mocks.mockFreezeMonthAllocations,
}));
vi.mock('@/server/payroll/generation-wiring', () => ({
	resolvePayrollGenerationActivation: mocks.mockResolveActivation,
	discoverPayrollGenerationCandidates: mocks.mockDiscoverCandidates,
}));
vi.mock('@/server/payroll/slip-provenance', () => ({
	readPayrollSlipProvenanceBySlipId: mocks.mockReadProvenance,
}));

const { POST } = await import('@/app/api/payroll/runs/finalize/route');

const grant = grantFor(mocks.mockEnsurePermission);

const DRAFT_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'draft',
};

const member = (
	employeeId: number,
	code: string,
	name: string,
	overrides: Record<string, unknown> = {}
) => ({
	employee_id: employeeId,
	employee_code: code,
	name,
	employee_type: 'Payroll',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	salary_profile: { employer_cost: 26_000 },
	profile_source: 'employee_salary_profile',
	profile_id: employeeId,
	salary_type: 'monthly',
	issue: null,
	...overrides,
});

const ELIGIBLE_MEMBERS = [
	member(11, 'EMP011', 'Asha Rao'),
	member(12, 'EMP012', 'Ravi Kumar'),
];

/** The two slips the month carries: 48000.00 and 31405.46 gross. */
const MONTH_SLIPS = [
	{
		id: 1,
		employee_id: 11,
		employee_code: 'EMP011',
		name: 'Asha Rao',
		gross: '48000.00',
		total_deductions: '200.10',
		net_pay: '47799.90',
		total_employer_contributions: '150.00',
	},
	{
		id: 2,
		employee_id: 12,
		employee_code: 'EMP012',
		name: 'Ravi Kumar',
		gross: '31405.46',
		total_deductions: '0.20',
		net_pay: '31405.26',
		total_employer_contributions: '150.00',
	},
];

interface DbState {
	run: Record<string, unknown> | null;
	slips: unknown[];
	updateAffected: number;
}

let state: DbState;

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/runs/finalize', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const statements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

/** The INSERT the route made into payroll_audit_logs, or undefined if none. */
const auditInsert = () =>
	mocks.mockExecute.mock.calls.find(([sql]) =>
		String(sql).includes('INSERT INTO payroll_audit_logs')
	);

const roster = (
	members: readonly unknown[] = ELIGIBLE_MEMBERS,
	excluded: readonly unknown[] = []
) => ({
	month: '2026-08-01',
	members,
	excluded,
});

const candidate = (
	employeeId: number,
	code: string,
	name: string,
	overrides: Record<string, unknown> = {}
) => ({
	employeeId,
	employeeCode: code,
	name,
	employmentIssue: null,
	salaryType: 'monthly',
	...overrides,
});

const frappeSlip = (
	id: number,
	employeeId: number,
	code: string,
	name: string,
	agreementId: number,
	amounts: Record<string, string> = {}
) => ({
	id,
	employee_id: employeeId,
	employee_code: code,
	name,
	payment_status: 'pending',
	gross: amounts.gross ?? '75000.00',
	total_earnings: amounts.gross ?? '75000.00',
	total_deductions: amounts.deductions ?? '5000.00',
	pt: amounts.pt ?? '200.00',
	net_pay: amounts.net ?? '70000.00',
	total_employer_contributions: amounts.employer ?? '9000.00',
	employer_cost: amounts.ctc ?? '84000.00',
	salary_profile_id: agreementId,
	salary_profile_source: 'payroll_agreements',
	salary_type: 'monthly',
});

interface FrappeSlipFixture {
	id: number;
	employee_id: number;
	total_earnings: string;
	total_deductions: string;
	net_pay: string;
	total_employer_contributions: string;
	employer_cost: string;
}

const provenanceFor = (
	slip: FrappeSlipFixture,
	agreementId: number,
	month = '2026-08-01',
	totalsOverride: Record<string, string> = {}
) => ({
	id: 900 + slip.id,
	slipId: slip.id,
	employeeId: slip.employee_id,
	month,
	provenanceVersion: 1,
	agreement: { agreementId, agreementVersion: 2 },
	payload: {
		totals: {
			grossPay: slip.total_earnings,
			totalDeductions: slip.total_deductions,
			netPay: slip.net_pay,
			employerContributionTotal: slip.total_employer_contributions,
			periodCtc: slip.employer_cost,
			...totalsOverride,
		},
	},
});

/** Turns on the activated (#501) gate with the given candidates and slips. */
const activateFrappePeriod = (input: {
	candidates: unknown[];
	slips: unknown[];
	provenanceBySlipId: Record<number, unknown>;
}) => {
	mocks.mockResolveActivation.mockResolvedValue({
		kind: 'found',
		startMonth: '2026-08',
	});
	mocks.mockDiscoverCandidates.mockResolvedValue(input.candidates);
	state.slips = input.slips;
	mocks.mockReadProvenance.mockImplementation(
		async (_db: unknown, slipId: unknown) =>
			input.provenanceBySlipId[Number(slipId)] ?? null
	);
};
describe('payroll finalize API — roster completeness gate (issue #242)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		state = { run: DRAFT_RUN, slips: MONTH_SLIPS, updateAffected: 1 };

		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(async (fn) =>
			fn(await mocks.mockDbConnect())
		);
		mocks.mockExecute.mockImplementation(async (sql: string) => {
			const text = String(sql);
			if (text.includes('FROM payroll_runs')) {
				return [state.run ? [state.run] : [], undefined];
			}
			if (text.includes('FROM payroll_slips')) {
				return [state.slips, undefined];
			}
			if (text.includes('UPDATE payroll_runs')) {
				return [{ affectedRows: state.updateAffected }, undefined];
			}
			if (text.includes('INSERT INTO payroll_audit_logs')) {
				return [{ insertId: 1 }, undefined];
			}
			return [[], undefined];
		});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster());
		mocks.mockSavePayrollRunRoster.mockImplementation(
			async (
				_db: unknown,
				_runId: unknown,
				saved: { members: Array<Record<string, unknown>> }
			) => ({
				run_id: 7,
				month: '2026-08-01',
				version: 1,
				frozen_at: null,
				members: saved.members.map((m) => ({
					employee_id: m.employee_id,
					employee_code: m.employee_code,
					name: m.name,
					employment_start: m.employment_start ?? null,
					employment_end: m.employment_end ?? null,
					profile_date: m.profile_date,
					profile_source: m.profile_source,
					profile_id: m.profile_id,
					salary_type: m.salary_type,
				})),
			})
		);
		mocks.mockFreezeMonthAllocations.mockResolvedValue({
			allocations: 2,
			total: 300,
		});
		mocks.mockRecordSalaryAgreementUse.mockResolvedValue({
			recorded: true,
			ambiguous_prior: false,
			timeline_version: 1,
		});
		mocks.mockResolveActivation.mockResolvedValue({ kind: 'missing' });
		mocks.mockDiscoverCandidates.mockResolvedValue([]);
		mocks.mockReadProvenance.mockResolvedValue(null);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
	});

	it('denies a caller without payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('rejects a request without a month', async () => {
		const res = await POST(jsonRequest({}));

		expect(res.status).toBe(400);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('refuses a month that has no Payroll Run yet', async () => {
		state.run = null;

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('locks the run row before reading the roster', async () => {
		await POST(jsonRequest({ month: '2026-08-01' }));

		expect(statements()[0]).toContain('FROM payroll_runs');
		expect(statements()[0]).toContain('FOR UPDATE');
	});

	it('refuses a month whose run is already finalized', async () => {
		state.run = { ...DRAFT_RUN, status: 'finalized' };

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(/already finalized/i);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('refuses an empty eligible roster without locking the run or saving a snapshot', async () => {
		state.slips = [];
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster([], []));

		const res = await POST(jsonRequest({ month: '2025-12-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error).toMatch(/no employees are eligible for payroll/);
		expect(body.missing_employees).toEqual([]);
		expect(body.employees_without_profiles).toEqual([]);
		expect(body.employees_needing_review).toEqual([]);
		expect(body.slips_outside_roster).toEqual([]);
		// An empty month must not become a locked run with an empty snapshot.
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
		expect(mocks.mockSavePayrollRunRoster).not.toHaveBeenCalled();
		expect(mocks.mockFreezeMonthAllocations).not.toHaveBeenCalled();
		expect(auditInsert()).toBeUndefined();
	});

	it('names every employee missing a Payroll Slip', async () => {
		state.slips = [MONTH_SLIPS[0]];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Ravi Kumar (EMP012)');
		expect(body.error).toMatch(/no Payroll Slip/);
		expect(body.missing_employees).toEqual([
			{ employee_id: 12, employee_code: 'EMP012', name: 'Ravi Kumar' },
		]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('names employees with no Salary Profile separately from missing slips', async () => {
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(13, 'EMP013', 'Meera Nair', {
					employee_type: 'Contract',
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
				}),
			])
		);
		state.slips = [MONTH_SLIPS[0]];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Meera Nair (EMP013)');
		expect(body.error).toMatch(/no Salary Profile/);
		expect(body.employees_without_profiles).toEqual([
			{
				employee_id: 13,
				employee_code: 'EMP013',
				employee_type: 'Contract',
				name: 'Meera Nair',
			},
		]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('refuses employees whose employment dates need review, naming the reason', async () => {
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(12, 'EMP012', 'Ravi Kumar', {
					employment_start: null,
					issue: 'employment_dates_missing',
				}),
			])
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Ravi Kumar (EMP012)');
		expect(body.error).toMatch(/employment-date review/);
		expect(body.error).toMatch(/employment dates are missing/);
		expect(body.employees_needing_review).toEqual([
			{
				employee_id: 12,
				employee_code: 'EMP012',
				name: 'Ravi Kumar',
				review_reason: 'employment_dates_missing',
			},
		]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('refuses a Payroll Slip whose employee is not on the expected roster', async () => {
		state.slips = [
			...MONTH_SLIPS,
			{
				id: 3,
				employee_id: 99,
				employee_code: 'EMP099',
				name: 'Off Roster',
				gross: '1000.00',
				total_deductions: '0.00',
				net_pay: '1000.00',
				total_employer_contributions: '0.00',
			},
		];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Off Roster (EMP099)');
		expect(body.error).toMatch(/no expected member/);
		expect(body.slips_outside_roster).toEqual([
			{
				slip_id: 3,
				employee_id: 99,
				employee_code: 'EMP099',
				name: 'Off Roster',
			},
		]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('flips the run to finalized and records headcount and money totals', async () => {
		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.data.status).toBe('finalized');
		expect(body.data.finalized_by).toBe(9);
		expect(body.data.total_employees).toBe(2);
		// Decimal sums: 48000.00 + 31405.46 and 200.10 + 0.20. Float addition
		// yields 79405.45999999999 / 200.29999999999998, so these assertions
		// prove the money library.
		expect(body.data.total_gross).toBe(79405.46);
		expect(body.data.total_deductions).toBe(200.3);
		expect(body.data.total_net_pay).toBe(79205.16);
		expect(body.data.total_employer_contribution).toBe(300);
		expect(body.data.roster_version).toBe(1);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(true);
	});

	it('saves the validated roster and freezes allocations after the guarded transition', async () => {
		await POST(jsonRequest({ month: '2026-08-01' }));

		expect(mocks.mockSavePayrollRunRoster).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			7,
			expect.objectContaining({
				month: '2026-08-01',
				members: ELIGIBLE_MEMBERS,
			}),
			9
		);
		expect(mocks.mockFreezeMonthAllocations).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			'2026-08-01',
			9
		);
		// The documented order: transition, snapshot, freeze, audit.
		const updateIndex = statements().findIndex((sql) =>
			sql.includes('UPDATE payroll_runs')
		);
		expect(updateIndex).toBeGreaterThan(-1);
		expect(
			mocks.mockSavePayrollRunRoster.mock.invocationCallOrder[0]
		).toBeGreaterThan(mocks.mockExecute.mock.invocationCallOrder[updateIndex]);
		expect(
			mocks.mockFreezeMonthAllocations.mock.invocationCallOrder[0]
		).toBeGreaterThan(
			mocks.mockSavePayrollRunRoster.mock.invocationCallOrder[0]
		);
	});

	it('rolls back the finalize when saving the roster fails', async () => {
		mocks.mockSavePayrollRunRoster.mockRejectedValue(
			new Error('payroll_run_rosters is missing')
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.details).toMatch(/payroll_run_rosters is missing/);
		expect(mocks.mockFreezeMonthAllocations).not.toHaveBeenCalled();
		expect(auditInsert()).toBeUndefined();
	});

	it('refuses to finalize when the persisted roster size mismatches the validated count', async () => {
		mocks.mockSavePayrollRunRoster.mockResolvedValue({
			run_id: 7,
			month: '2026-08-01',
			version: 1,
			frozen_at: null,
			members: [],
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.details).toMatch(
			/roster snapshot holds 0 members but 2 were validated/
		);
		expect(mocks.mockFreezeMonthAllocations).not.toHaveBeenCalled();
		expect(auditInsert()).toBeUndefined();
	});

	it('rolls back the finalize when freezing allocations fails', async () => {
		mocks.mockFreezeMonthAllocations.mockRejectedValue(
			new Error('allocation insert failed')
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.details).toMatch(/allocation insert failed/);
		expect(auditInsert()).toBeUndefined();
	});

	it('reports a conflict when another request finalized the run first', async () => {
		state.updateAffected = 0;

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error).toMatch(/finalized by another request/i);
		expect(mocks.mockSavePayrollRunRoster).not.toHaveBeenCalled();
		expect(mocks.mockFreezeMonthAllocations).not.toHaveBeenCalled();
		// The transition is guarded, so a losing racer cannot overwrite the winner's
		// finalized_by/at and totals.
		expect(statements().some((sql) => sql.includes("status = 'draft'"))).toBe(
			true
		);
	});

	it('normalises a short YYYY-MM month and locks current terms before loading slips', async () => {
		const res = await POST(jsonRequest({ month: '2026-08' }));

		expect(res.status).not.toBe(400);
		expect(mocks.mockLoadPayrollRunRoster).toHaveBeenCalledWith(
			expect.anything(),
			'2026-08-01',
			{ forUpdate: true }
		);
		const slipCalls = mocks.mockExecute.mock.calls.filter(([sql]) =>
			String(sql).includes('FROM payroll_slips')
		);
		expect(slipCalls).toHaveLength(1);
		expect(slipCalls[0][1]).toEqual(['2026-08-01']);
	});

	it('names salary ambiguity and unpriced agreements separately from employment review', async () => {
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(12, 'EMP012', 'Ravi Kumar', {
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
					salary_issue: 'salary_profile_ambiguous',
					salary_conflict_ids: [21, 22],
				}),
				member(13, 'EMP013', 'Meera Nair', {
					salary_issue: 'salary_ctc_missing',
					salary_ctc_source: 'none',
				}),
			])
		);
		state.slips = [MONTH_SLIPS[0]];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Ravi Kumar (EMP012)');
		expect(body.error).toContain('agreement ids 21, 22');
		expect(body.error).toContain('Meera Nair (EMP013)');
		expect(body.error).toMatch(/no monthly CTC/);
		expect(body.error).not.toMatch(/employment-date review/);
		expect(body.employees_needing_review).toEqual([]);
		expect(body.employees_with_ambiguous_salaries).toEqual([
			{
				employee_id: 12,
				employee_code: 'EMP012',
				name: 'Ravi Kumar',
				conflict_ids: [21, 22],
			},
		]);
		expect(body.employees_with_unpriced_salaries).toEqual([
			{
				employee_id: 13,
				employee_code: 'EMP013',
				name: 'Meera Nair',
				reason: 'salary_ctc_missing',
			},
		]);
		// Ambiguous and unpriced members are salary refusals, not missing slips.
		expect(body.missing_employees).toEqual([]);
		expect(mocks.mockRecordSalaryAgreementUse).not.toHaveBeenCalled();
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('records durable source-qualified finalization use for every frozen member', async () => {
		mocks.mockSavePayrollRunRoster.mockResolvedValue({
			run_id: 7,
			month: '2026-08-01',
			version: 3,
			frozen_at: null,
			// Deliberately out of Employee order: use is recorded ascending.
			members: [
				{
					employee_id: 12,
					employee_code: 'EMP012',
					name: 'Ravi Kumar',
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-08-01',
					profile_source: 'employee_salary_profile',
					profile_id: 33,
					salary_type: 'monthly',
				},
				{
					employee_id: 11,
					employee_code: 'EMP011',
					name: 'Asha Rao',
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-08-01',
					profile_source: 'salary_structures',
					profile_id: 22,
					salary_type: 'monthly',
				},
			],
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledTimes(2);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 11,
				agreementId: 22,
				agreementSource: 'salary_structures',
				month: '2026-08-01',
				evidence: 'payroll_finalization',
				evidenceContext: { payroll_run_id: 7, roster_version: 3 },
				actorId: 9,
			}
		);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 12,
				agreementId: 33,
				agreementSource: 'employee_salary_profile',
				month: '2026-08-01',
				evidence: 'payroll_finalization',
				evidenceContext: { payroll_run_id: 7, roster_version: 3 },
				actorId: 9,
			}
		);
		// Use evidence joins the same transaction after the snapshot and freeze,
		// before the finalize audit.
		expect(
			mocks.mockRecordSalaryAgreementUse.mock.invocationCallOrder[0]
		).toBeGreaterThan(
			mocks.mockSavePayrollRunRoster.mock.invocationCallOrder[0]
		);
		expect(
			mocks.mockRecordSalaryAgreementUse.mock.invocationCallOrder[1]
		).toBeGreaterThan(
			mocks.mockFreezeMonthAllocations.mock.invocationCallOrder[0]
		);
		expect(auditInsert()).toBeDefined();
	});

	it('rolls back the finalize when durable use recording fails', async () => {
		mocks.mockSavePayrollRunRoster.mockResolvedValue({
			run_id: 7,
			month: '2026-08-01',
			version: 1,
			frozen_at: null,
			members: [
				{
					employee_id: 11,
					employee_code: 'EMP011',
					name: 'Asha Rao',
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-08-01',
					profile_source: 'employee_salary_profile',
					profile_id: 11,
					salary_type: 'monthly',
				},
				{
					employee_id: 12,
					employee_code: 'EMP012',
					name: 'Ravi Kumar',
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-08-01',
					profile_source: 'employee_salary_profile',
					profile_id: 12,
					salary_type: 'monthly',
				},
			],
		});
		mocks.mockRecordSalaryAgreementUse.mockRejectedValue(
			new Error('employee_salary_payroll_use is missing')
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.details).toMatch(/employee_salary_payroll_use is missing/);
		// The audit is the last write: a failed use record aborts it, and the
		// transaction rolls the status, snapshot and allocation writes back.
		expect(auditInsert()).toBeUndefined();
	});

	it('finalizes an activated month against reviewed-agreement candidates and slip provenance', async () => {
		const ashaSlip = frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501);
		const meeraSlip = frappeSlip(2, 13, 'EMP013', 'Meera Nair', 502, {
			gross: '40000.00',
			deductions: '2000.00',
			net: '38000.00',
			employer: '6000.00',
			ctc: '46000.00',
		});
		// Legacy roster: Asha priced from her profile, Meera has none. Neither
		// legacy gap may block an activated month priced from agreements.
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				ELIGIBLE_MEMBERS[0],
				member(13, 'EMP013', 'Meera Nair', {
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
					salary_issue: 'salary_profile_missing',
				}),
			])
		);
		activateFrappePeriod({
			candidates: [
				candidate(11, 'EMP011', 'Asha Rao'),
				candidate(13, 'EMP013', 'Meera Nair'),
			],
			// Deliberately out of order: use recording must still ascend.
			slips: [meeraSlip, ashaSlip],
			provenanceBySlipId: {
				1: provenanceFor(ashaSlip, 501),
				2: provenanceFor(meeraSlip, 502),
			},
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.calculation_source).toBe('frappe_payroll_agreements');
		expect(body.data.total_employees).toBe(2);
		expect(body.data.total_gross).toBe(115000);
		expect(body.data.total_deductions).toBe(7000);
		expect(body.data.total_net_pay).toBe(108000);
		expect(body.data.total_employer_contribution).toBe(15000);
		expect(mocks.mockDiscoverCandidates).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				month: '2026-08-01',
				start: '2026-08-01',
				end: '2026-08-31',
				scopeIds: null,
				lock: false,
			}
		);
		// Every validated candidate is saved — agreement-only Meera included —
		// with the Payroll Agreement that priced each slip as provenance.
		expect(mocks.mockSavePayrollRunRoster).toHaveBeenCalledWith(
			expect.anything(),
			7,
			expect.objectContaining({
				members: [
					expect.objectContaining({
						employee_id: 11,
						profile_source: 'payroll_agreements',
						profile_id: 501,
					}),
					expect.objectContaining({
						employee_id: 13,
						profile_source: 'payroll_agreements',
						profile_id: 502,
					}),
				],
			}),
			9
		);
		// The finalized headcount equals the persisted roster size.
		const savedRoster = mocks.mockSavePayrollRunRoster.mock.calls[0][2];
		expect(savedRoster.members).toHaveLength(body.data.total_employees);
		// Finalization use is recorded for the Payroll Agreements that priced
		// the slips — never for Asha's legacy Salary Profile (id 11).
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledTimes(2);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 11,
				agreementId: 501,
				agreementSource: 'payroll_agreements',
				month: '2026-08-01',
				evidence: 'payroll_finalization',
				evidenceContext: { payroll_run_id: 7, roster_version: 1, slip_id: 1 },
				actorId: 9,
			}
		);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 13,
				agreementId: 502,
				agreementSource: 'payroll_agreements',
				month: '2026-08-01',
				evidence: 'payroll_finalization',
				evidenceContext: { payroll_run_id: 7, roster_version: 1, slip_id: 2 },
				actorId: 9,
			}
		);
		expect(mocks.mockFreezeMonthAllocations).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			'2026-08-01',
			9
		);
	});

	it('does not apply the February PT correction to Frappe-priced slips', async () => {
		state.run = { ...DRAFT_RUN, month: 2 };
		const slip = frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501);
		activateFrappePeriod({
			candidates: [candidate(11, 'EMP011', 'Asha Rao')],
			slips: [slip],
			provenanceBySlipId: { 1: provenanceFor(slip, 501, '2026-02-01') },
		});

		const res = await POST(jsonRequest({ month: '2026-02-01' }));

		expect(res.status).toBe(200);
		const body = await res.json();
		// Stored PT is 200.00; the legacy flat February figure would have
		// reported deductions of 5100 and net of 69900 instead.
		expect(body.data.total_deductions).toBe(5000);
		expect(body.data.total_net_pay).toBe(70000);
	});

	it('names an agreement-only candidate with no Payroll Slip as missing', async () => {
		const ashaSlip = frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501);
		activateFrappePeriod({
			candidates: [
				candidate(11, 'EMP011', 'Asha Rao'),
				candidate(13, 'EMP013', 'Meera Nair'),
			],
			slips: [ashaSlip],
			provenanceBySlipId: { 1: provenanceFor(ashaSlip, 501) },
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain('Meera Nair (EMP013)');
		expect(body.error).toMatch(/no Payroll Slip/);
		expect(body.missing_employees).toEqual([
			{ employee_id: 13, employee_code: 'EMP013', name: 'Meera Nair' },
		]);
		expect(body.slips_without_provenance).toEqual([]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('refuses a legacy-priced slip in an activated month instead of falling back', async () => {
		const legacySlip = {
			...frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501),
			salary_profile_id: 11,
			salary_profile_source: 'employee_salary_profile',
		};
		activateFrappePeriod({
			candidates: [candidate(11, 'EMP011', 'Asha Rao')],
			slips: [legacySlip],
			provenanceBySlipId: {},
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(/no verifiable Frappe provenance/);
		expect(body.error).toContain('Asha Rao (EMP011)');
		expect(body.slips_without_provenance).toEqual([
			{
				slip_id: 1,
				employee_id: 11,
				employee_code: 'EMP011',
				name: 'Asha Rao',
				reason: 'not_frappe_priced',
			},
		]);
		expect(mocks.mockReadProvenance).not.toHaveBeenCalled();
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('blocks missing or disagreeing provenance by name', async () => {
		const slip = frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501);
		activateFrappePeriod({
			candidates: [candidate(11, 'EMP011', 'Asha Rao')],
			slips: [slip],
			provenanceBySlipId: {},
		});

		let res = await POST(jsonRequest({ month: '2026-08-01' }));
		expect(res.status).toBe(409);
		let body = await res.json();
		expect(body.slips_without_provenance).toEqual([
			{
				slip_id: 1,
				employee_id: 11,
				employee_code: 'EMP011',
				name: 'Asha Rao',
				reason: 'provenance_missing',
			},
		]);

		mocks.mockReadProvenance.mockResolvedValue(
			provenanceFor(slip, 501, '2026-08-01', { grossPay: '1.00' })
		);
		res = await POST(jsonRequest({ month: '2026-08-01' }));
		expect(res.status).toBe(409);
		body = await res.json();
		expect(body.slips_without_provenance[0].reason).toBe('provenance_mismatch');
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('names an activated candidate whose employment dates need review', async () => {
		const ashaSlip = frappeSlip(1, 11, 'EMP011', 'Asha Rao', 501);
		activateFrappePeriod({
			candidates: [
				candidate(11, 'EMP011', 'Asha Rao'),
				candidate(12, 'EMP012', 'Ravi Kumar', {
					employmentIssue: 'employment_dates_missing',
				}),
			],
			slips: [ashaSlip],
			provenanceBySlipId: { 1: provenanceFor(ashaSlip, 501) },
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.employees_needing_review).toEqual([
			{
				employee_id: 12,
				employee_code: 'EMP012',
				name: 'Ravi Kumar',
				review_reason: 'employment_dates_missing',
			},
		]);
		expect(body.missing_employees).toEqual([]);
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('fails closed when activation settings are blocked, with no legacy fallback', async () => {
		mocks.mockResolveActivation.mockResolvedValue({
			kind: 'blocked',
			code: 'payroll_settings_missing',
			message: 'No payroll calculation settings cover 2026-08-01.',
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toContain(
			'No payroll calculation settings cover 2026-08-01.'
		);
		expect(body.calculation_settings_blocked).toEqual({
			code: 'payroll_settings_missing',
			message: 'No payroll calculation settings cover 2026-08-01.',
		});
		expect(mocks.mockDiscoverCandidates).not.toHaveBeenCalled();
		expect(mocks.mockSavePayrollRunRoster).not.toHaveBeenCalled();
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});

	it('refuses an activated month with no proven candidate instead of locking it empty', async () => {
		activateFrappePeriod({
			candidates: [],
			slips: [],
			provenanceBySlipId: {},
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(/no employees are eligible for payroll/);
		expect(body.error).toMatch(/reviewed Payroll Agreement/);
		expect(mocks.mockSavePayrollRunRoster).not.toHaveBeenCalled();
		expect(
			statements().some((sql) => sql.includes('UPDATE payroll_runs'))
		).toBe(false);
	});
});

describe('payroll finalize API — the transition is audited (issue #243)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		state = { run: DRAFT_RUN, slips: MONTH_SLIPS, updateAffected: 1 };
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(async (fn) =>
			fn(await mocks.mockDbConnect())
		);
		mocks.mockExecute.mockImplementation(async (sql: string) => {
			const text = String(sql);
			if (text.includes('FROM payroll_runs')) {
				return [state.run ? [state.run] : [], undefined];
			}
			if (text.includes('FROM payroll_slips')) {
				return [state.slips, undefined];
			}
			if (text.includes('UPDATE payroll_runs')) {
				return [{ affectedRows: state.updateAffected }, undefined];
			}
			if (text.includes('INSERT INTO payroll_audit_logs')) {
				return [{ insertId: 1 }, undefined];
			}
			return [[], undefined];
		});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster());
		mocks.mockSavePayrollRunRoster.mockImplementation(
			async (
				_db: unknown,
				_runId: unknown,
				saved: { members: Array<Record<string, unknown>> }
			) => ({
				run_id: 7,
				month: '2026-08-01',
				version: 1,
				frozen_at: null,
				members: saved.members.map((m) => ({
					employee_id: m.employee_id,
					employee_code: m.employee_code,
					name: m.name,
					employment_start: m.employment_start ?? null,
					employment_end: m.employment_end ?? null,
					profile_date: m.profile_date,
					profile_source: m.profile_source,
					profile_id: m.profile_id,
					salary_type: m.salary_type,
				})),
			})
		);
		mocks.mockFreezeMonthAllocations.mockResolvedValue({
			allocations: 2,
			total: 300,
		});
		mocks.mockRecordSalaryAgreementUse.mockResolvedValue({
			recorded: true,
			ambiguous_prior: false,
			timeline_version: 1,
		});
		mocks.mockResolveActivation.mockResolvedValue({ kind: 'missing' });
		mocks.mockDiscoverCandidates.mockResolvedValue([]);
		mocks.mockReadProvenance.mockResolvedValue(null);
		mocks.mockEnsurePermission.mockImplementation(async () => ({
			authorized: true,
			user: { id: 9 },
		}));
	});

	it('records who finalized the run, the saved roster version and the totals they signed off', async () => {
		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		const insert = auditInsert();
		expect(insert).toBeDefined();
		const [sql, params] = insert!;
		// performed_at is deliberately absent from the column list: the column's
		// current_timestamp() default is the timestamp, so the entry is stamped by
		// the database rather than by an app clock.
		expect(String(sql)).toContain('performed_by');
		expect(String(sql)).not.toContain('performed_at');
		expect(params[0]).toBe('payroll_run');
		expect(params[1]).toBe(7);
		expect(params[2]).toBeNull(); // a run is not one employee
		expect(params[3]).toBe('finalize');
		expect(JSON.parse(params[4] as string)).toEqual({ status: 'draft' });
		expect(JSON.parse(params[5] as string)).toEqual({
			status: 'finalized',
			roster_version: 1,
			total_employees: 2,
			total_gross: 79405.46,
			total_deductions: 200.3,
			total_net_pay: 79205.16,
			total_employer_contribution: 300,
		});
		expect(params[6]).toBe(7); // payroll_run_id
		expect(params[7]).toBe(8); // month
		expect(params[8]).toBe(2026); // year
		// The performer is the authenticated session user.
		expect(params[9]).toBe(9);
	});

	it('still finalizes when the audit write fails', async () => {
		// An audit row that cannot be written must not cost the caller the
		// finalize they asked for — or the lock it put on the month.
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realImplementation = mocks.mockExecute.getMockImplementation()!;
		mocks.mockExecute.mockImplementation(
			async (sql: string, params?: unknown[]) => {
				if (String(sql).includes('INSERT INTO payroll_audit_logs')) {
					return Promise.reject(new Error('payroll_audit_logs is missing'));
				}
				return realImplementation(sql, params);
			}
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(res.status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.data.status).toBe('finalized');
		expect(body.data.total_net_pay).toBe(79205.16);
		// The failure really happened (the INSERT was attempted) and the helper
		// owned it.
		expect(auditInsert()).toBeDefined();
		expect(errorSpy).toHaveBeenCalledWith(
			'Payroll audit log write failed:',
			expect.any(Error)
		);
		errorSpy.mockRestore();
	});
});
