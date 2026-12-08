import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../../test-perms';
import { payrollAuditRows } from '../../audit-rows';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';

const mocks = vi.hoisted(() => ({
	mockWithTransaction: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockQuery: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockSavePayrollRunRoster: vi.fn(),
	mockLoadDraftReview: vi.fn(),
	mockLoadAllocationFreezeSources: vi.fn(),
	mockFreezeSlipAllocation: vi.fn(),
	mockRecordSalaryAgreementUse: vi.fn(),
	mockMarkTimesheetPayrolled: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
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
	loadFrozenPayrollRunRoster: vi.fn(),
}));
vi.mock('@/lib/payroll-draft-review', () => ({
	loadDraftReview: mocks.mockLoadDraftReview,
}));
vi.mock('@/lib/payroll-cutover', () => ({
	lockPayrollCutover: vi.fn().mockResolvedValue({
		configured: false,
		month: null,
		reviewed_by: null,
		reviewed_at: null,
		reason: null,
	}),
}));
vi.mock('@/lib/company-expenditure', () => ({
	loadAllocationFreezeSources: mocks.mockLoadAllocationFreezeSources,
	freezeSlipAllocation: mocks.mockFreezeSlipAllocation,
}));
vi.mock('@/lib/salary-profile-store', () => ({
	recordSalaryAgreementUse: mocks.mockRecordSalaryAgreementUse,
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	markTimesheetPayrolled: mocks.mockMarkTimesheetPayrolled,
}));

const { POST } = await import('@/app/api/payroll/runs/submit/route');

const grant = grantFor(mocks.mockEnsurePermission);

const signedInAs = (id: number) =>
	mocks.mockEnsurePermission.mockImplementation(async () => ({
		authorized: true,
		user: { id },
	}));

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/runs/submit', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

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

const slip = (
	id: number,
	employeeId: number,
	overrides: Record<string, unknown> = {}
) => ({
	id,
	employee_id: employeeId,
	employee_code: `EMP0${employeeId}`,
	name: `Employee ${employeeId}`,
	payment_status: 'pending',
	payment_date: null,
	payment_reference: null,
	gross: '100.00',
	total_earnings: '100.00',
	total_deductions: '0.00',
	net_pay: '100.00',
	pt: '0.00',
	total_employer_contributions: '0.00',
	employer_cost: '100.00',
	pay_basis: 'monthly',
	priced_from: null,
	submitted_at: null,
	submitted_by: null,
	timesheet_submission_id: null,
	...overrides,
});

const roster = (
	members: readonly unknown[],
	excluded: readonly unknown[] = []
) => ({
	month: '2026-08-01',
	members,
	excluded,
});

interface State {
	run: Record<string, unknown>;
	slips: Record<string, unknown>[];
	draftReview: { slip_count: number; stale_count: number; slips: unknown[] };
}

let state: State;

const affected = (count: number) => [{ affectedRows: count }, undefined];

const slipById = (id: number) =>
	state.slips.find((entry) => Number(entry.id) === Number(id)) ?? null;

const dispatch = async (sql: string, params: unknown[] = []) => {
	const text = String(sql);
	if (text.includes('INSERT INTO payroll_audit_logs')) return affected(1);
	if (text.includes('UPDATE payroll_slips')) return affected(1);
	if (text.includes('UPDATE payroll_runs')) return affected(1);
	if (text.includes('FROM payroll_runs')) return [[state.run], undefined];
	if (text.includes('LEFT JOIN employees')) return [state.slips, undefined];
	if (text.includes('FROM payroll_slips')) {
		const current = slipById(Number(params[0]));
		return [[current].filter(Boolean), undefined];
	}
	return [[], undefined];
};

describe('payroll submit API — per-slip submission (issue #494)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		state = {
			run: DRAFT_RUN,
			slips: [slip(1, 11), slip(2, 12)],
			draftReview: { slip_count: 0, stale_count: 0, slips: [] },
		};
		mocks.mockWithTransaction.mockImplementation(async (fn) =>
			fn({ execute: mocks.mockExecute, query: mocks.mockQuery })
		);
		mocks.mockQuery.mockResolvedValue([[], undefined]);
		mocks.mockExecute.mockImplementation(
			async (sql: string, params?: unknown[]) => dispatch(sql, params)
		);
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				member(11, 'EMP011', 'Asha Rao'),
				member(12, 'EMP012', 'Ravi Kumar'),
			])
		);
		mocks.mockSavePayrollRunRoster.mockResolvedValue({
			version: 3,
			members: [],
		});
		mocks.mockLoadDraftReview.mockImplementation(async () => state.draftReview);
		mocks.mockLoadAllocationFreezeSources.mockResolvedValue({
			monthDay: '2026-08-01',
			actorId: 12,
			liveById: new Map(),
			frozenById: new Map(),
			hours: { byEmployee: new Map() },
		});
		mocks.mockFreezeSlipAllocation.mockImplementation(async (_db, entry) => ({
			allocation_uid: `payroll-alloc-${entry.id}-v1`,
			version: 1,
			recorded_employer_cost: Number(entry.employerCost),
			rounding_adjustment: 0,
			shares: [],
		}));
		mocks.mockRecordSalaryAgreementUse.mockResolvedValue({
			recorded: true,
			ambiguous_prior: false,
			timeline_version: 1,
		});
		mocks.mockMarkTimesheetPayrolled.mockResolvedValue({
			ok: true,
			submission: {},
		});
	});

	it('requires payroll:update', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it('submits the successful draft and names the negative-net draft while the run stays processing', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.slips = [slip(1, 11), slip(2, 12, { net_pay: '-50.00' })];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data).toMatchObject({
			status: 'processing',
			complete: false,
			eligible_count: 2,
			counts: {
				eligible: 2,
				submitted: 1,
				unsubmitted: 1,
				attempted: 2,
			},
		});
		expect(body.data.submitted).toHaveLength(1);
		expect(body.data.submitted[0]).toMatchObject({
			slip_id: 1,
			employee_id: 11,
			submitted_at: expect.any(String),
		});
		expect(body.data.unsubmitted).toHaveLength(1);
		expect(body.data.unsubmitted[0]).toMatchObject({
			slip_id: 2,
			employee_id: 12,
			reason: 'negative_net_pay',
		});

		// Each eligible draft got its own savepoint; the failed slip rolled back
		// and released it, the successful slip released without a rollback.
		const savepoints = mocks.mockQuery.mock.calls.map(([sql]) => String(sql));
		expect(savepoints).toContain('SAVEPOINT payroll_slip_1');
		expect(savepoints).toContain('RELEASE SAVEPOINT payroll_slip_1');
		expect(savepoints).toContain('SAVEPOINT payroll_slip_2');
		expect(savepoints).toContain('ROLLBACK TO SAVEPOINT payroll_slip_2');
		expect(savepoints).toContain('RELEASE SAVEPOINT payroll_slip_2');

		// Postconditions ran for the successful slip only.
		expect(mocks.mockFreezeSlipAllocation).toHaveBeenCalledTimes(1);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledTimes(1);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				employeeId: 11,
				agreementId: 11,
				month: '2026-08-01',
				evidence: 'payroll_finalization',
				actorId: 12,
			})
		);

		// The run transition is the partial one, and it is not finalized.
		const runUpdate = mocks.mockExecute.mock.calls.find(([sql]) =>
			String(sql).includes('UPDATE payroll_runs')
		);
		expect(runUpdate).toBeDefined();
		expect((runUpdate![1] as unknown[])[0]).toBe('processing');

		// One required slip `submit` row and one best-effort run row.
		const audits = payrollAuditRows(mocks.mockExecute);
		expect(
			audits.filter(
				(entry) =>
					entry.entityType === 'payroll_slip' && entry.action === 'submit'
			)
		).toHaveLength(1);
		expect(
			audits.find(
				(entry) =>
					entry.entityType === 'payroll_slip' && entry.action === 'submit'
			)
		).toMatchObject({ entityId: 1, employeeId: 11, performedBy: 12 });
	});

	it('finalizes only when every eligible slip is submitted', async () => {
		grant('payroll:update');
		signedInAs(12);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(body.data.status).toBe('finalized');
		expect(body.data.complete).toBe(true);
		expect(body.data.submitted).toHaveLength(2);
		expect(body.data.unsubmitted).toEqual([]);
		expect(mocks.mockSavePayrollRunRoster).toHaveBeenCalledTimes(1);

		const runUpdate = mocks.mockExecute.mock.calls.find(([sql]) =>
			String(sql).includes('UPDATE payroll_runs')
		);
		expect((runUpdate![1] as unknown[])[0]).toBe('finalized');
	});

	it('refuses a stale draft by its reason and submits the other slip', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.draftReview = {
			slip_count: 1,
			stale_count: 1,
			slips: [
				{
					slip_id: 2,
					employee_id: 12,
					stale: true,
					reasons: [
						{ code: 'salary_terms_changed', label: 'Salary terms changed' },
					],
				},
			],
		};

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(
			body.data.submitted.map((entry: { slip_id: number }) => entry.slip_id)
		).toEqual([1]);
		expect(body.data.unsubmitted[0]).toMatchObject({
			slip_id: 2,
			reason: 'stale_draft',
			stale_reasons: [{ code: 'salary_terms_changed' }],
		});
		expect(body.data.unsubmitted[0].reason_label).toMatch(
			/Salary terms changed/
		);
	});

	it('rolls a slip back when its Timesheet version was already payrolled', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.slips = [
			slip(1, 11, { timesheet_submission_id: 55, pay_basis: 'hourly' }),
			slip(2, 12),
		];
		mocks.mockMarkTimesheetPayrolled.mockResolvedValue({
			ok: false,
			reason: 'already_payrolled',
		});

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(body.data.unsubmitted).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					slip_id: 1,
					reason: 'timesheet_already_payrolled',
				}),
			])
		);
		expect(mocks.mockMarkTimesheetPayrolled).toHaveBeenCalledWith(
			expect.objectContaining({
				submissionId: 55,
				payrollSlipId: 1,
				db: expect.anything(),
			})
		);
		// The Timesheet transition runs on the caller's connection, inside the
		// slip's savepoint.
		const savepoints = mocks.mockQuery.mock.calls.map(([sql]) => String(sql));
		expect(savepoints).toContain('ROLLBACK TO SAVEPOINT payroll_slip_1');
	});

	it('counts an already-submitted slip without attempting it again', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.slips = [
			slip(1, 11, { submitted_at: '2026-09-01 10:00:00', submitted_by: 9 }),
			slip(2, 12),
		];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(body.data.submitted).toHaveLength(2);
		expect(body.data.counts).toMatchObject({
			attempted: 1,
			already_submitted: 1,
		});
		const savepoints = mocks.mockQuery.mock.calls.map(([sql]) => String(sql));
		expect(savepoints).not.toContain('SAVEPOINT payroll_slip_1');
		expect(savepoints).toContain('SAVEPOINT payroll_slip_2');
	});

	it('names an eligible employee who has no Payroll Slip', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.slips = [slip(1, 11)];

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(body.data.status).toBe('processing');
		expect(body.data.unsubmitted).toEqual([
			expect.objectContaining({
				employee_id: 12,
				slip_id: null,
				reason: 'missing_slip',
			}),
		]);
	});

	it('names an expected employee whose agreement still needs review and keeps the run partial', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.run = { ...DRAFT_RUN, status: 'processing' };
		state.slips = [
			slip(1, 11, {
				submitted_at: '2026-09-01 10:00:00',
				submitted_by: 9,
			}),
		];
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				member(11, 'EMP011', 'Asha Rao'),
				member(12, 'EMP012', 'Ravi Kumar', {
					salary_profile: null,
					profile_source: null,
					profile_id: null,
					salary_type: null,
				}),
			])
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(200);
		const body = await res.json();
		// The old complete check saw only the eligible set (11) and finalized the
		// run while Employee 12 had no agreement and no slip.
		expect(body.data).toMatchObject({
			status: 'processing',
			complete: false,
			eligible_count: 1,
			counts: {
				eligible: 1,
				submitted: 1,
				unsubmitted: 1,
				attempted: 0,
			},
		});
		expect(body.data.unsubmitted).toEqual([
			expect.objectContaining({
				employee_id: 12,
				slip_id: null,
				reason: 'salary_profile_missing',
				reason_label: 'No Salary Profile covers the month',
				fix: {
					label: 'Open Salary Profile',
					href: '/admin/payroll/salary-profiles/12?date=2026-08-01',
				},
			}),
		]);
		expect(mocks.mockSavePayrollRunRoster).not.toHaveBeenCalled();
		const runUpdate = mocks.mockExecute.mock.calls.find(([sql]) =>
			String(sql).includes('UPDATE payroll_runs')
		);
		expect((runUpdate![1] as unknown[])[0]).toBe('processing');
	});

	it('completes after the agreement is fixed and only the missing draft is submitted', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.run = { ...DRAFT_RUN, status: 'processing' };
		state.slips = [
			slip(1, 11, {
				submitted_at: '2026-09-01 10:00:00',
				submitted_by: 9,
			}),
			slip(2, 12),
		];
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				member(11, 'EMP011', 'Asha Rao'),
				member(12, 'EMP012', 'Ravi Kumar'),
			])
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(body.data).toMatchObject({
			status: 'finalized',
			complete: true,
			eligible_count: 2,
			counts: {
				submitted: 2,
				unsubmitted: 0,
				attempted: 1,
				already_submitted: 1,
			},
		});
		expect(
			body.data.submitted.map((entry: { slip_id: number }) => entry.slip_id)
		).toEqual([1, 2]);
		// The already recorded slip is never allocated or protected a second time.
		expect(mocks.mockFreezeSlipAllocation).toHaveBeenCalledTimes(1);
		expect(mocks.mockFreezeSlipAllocation).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: 2, employeeId: 12 }),
			expect.anything()
		);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledTimes(1);
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ employeeId: 12, month: '2026-08-01' })
		);
		expect(mocks.mockSavePayrollRunRoster).toHaveBeenCalledTimes(1);
	});

	it('rolls the slip back when the required submit audit cannot be written', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.slips = [slip(1, 11)];
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([member(11, 'EMP011', 'Asha Rao')])
		);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.mockExecute.mockImplementation(
			async (sql: string, params?: unknown[]) => {
				if (String(sql).includes('INSERT INTO payroll_audit_logs')) {
					throw new Error('audit table unavailable');
				}
				return dispatch(sql, params);
			}
		);

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		const body = await res.json();
		expect(res.status).toBe(200);
		expect(body.data.submitted).toEqual([]);
		expect(body.data.unsubmitted[0]).toMatchObject({
			slip_id: 1,
			reason: 'submission_failed',
		});
		expect(body.data.unsubmitted[0].reason_label).toMatch(/audit table/);
		const savepoints = mocks.mockQuery.mock.calls.map(([sql]) => String(sql));
		expect(savepoints).toContain('ROLLBACK TO SAVEPOINT payroll_slip_1');
		errorSpy.mockRestore();
	});

	it('refuses a finalized run without writing a slip', async () => {
		grant('payroll:update');
		signedInAs(12);
		state.run = { ...DRAFT_RUN, status: 'finalized' };

		const res = await POST(jsonRequest({ month: '2026-08-01' }));

		expect(res.status).toBe(409);
		expect(mocks.mockQuery).not.toHaveBeenCalled();
		expect(mocks.mockFreezeSlipAllocation).not.toHaveBeenCalled();
	});

	it('uses the salary write isolation for the submission transaction', async () => {
		grant('payroll:update');
		signedInAs(12);

		await POST(jsonRequest({ month: '2026-08-01' }));

		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
	});
});
