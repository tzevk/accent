import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';
import { PayrollGenerationError } from '@/utils/payroll-calculator';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockPreviewActivatedPayroll: vi.fn(),
	mockResolvePayrollGenerationActivation: vi.fn(),
	mockDiscoverPayrollGenerationCandidates: vi.fn(),
	mockEnsurePermission: vi.fn(),
	mockExecute: vi.fn(),
	mockGenerateMonthlyPayroll: vi.fn(),
	mockGeneratePayrollSlip: vi.fn(),
	mockGeneratePayrollSlipsBatch: vi.fn(),
	mockCalculateEmployeePayroll: vi.fn(),
	mockPayrollGenerationRefusal: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockLoadFrozenPayrollRunRoster: vi.fn(),
}));

vi.mock('@/utils/database', () => ({
	dbConnect: mocks.mockDbConnect,
	withDb: mocks.mockWithDb,
	withTransaction: mocks.mockWithTransaction,
}));
vi.mock('@/server/payroll/generation-wiring', () => ({
	previewActivatedPayroll: mocks.mockPreviewActivatedPayroll,
	resolvePayrollGenerationActivation:
		mocks.mockResolvePayrollGenerationActivation,
	discoverPayrollGenerationCandidates:
		mocks.mockDiscoverPayrollGenerationCandidates,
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
vi.mock('@/utils/payroll-calculator', () => {
	class PayrollGenerationError extends Error {
		constructor(message: string, options: Record<string, unknown> = {}) {
			super(message);
			this.name = 'PayrollGenerationError';
			Object.assign(this, options);
		}
	}
	return {
		PayrollGenerationError,
		generatePayrollSlip: mocks.mockGeneratePayrollSlip,
		generatePayrollSlipsBatch: mocks.mockGeneratePayrollSlipsBatch,
		generateMonthlyPayroll: mocks.mockGenerateMonthlyPayroll,
		calculateEmployeePayroll: mocks.mockCalculateEmployeePayroll,
		payrollGenerationRefusal: mocks.mockPayrollGenerationRefusal,
	};
});
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
	loadFrozenPayrollRunRoster: mocks.mockLoadFrozenPayrollRunRoster,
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

const { POST } = await import('@/app/api/payroll/generate/route');

const grant = grantFor(mocks.mockEnsurePermission);

const DRAFT_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'draft',
};

const ELIGIBLE_MEMBER = {
	employee_id: 7,
	employee_code: 'EMP007',
	name: 'Asha Rao',
	employee_type: 'Payroll',
	employment_start: '2026-08-12',
	employment_end: null,
	profile_date: '2026-08-12',
	salary_profile: { employer_cost: 26_000 },
	profile_source: 'employee_salary_profile',
	profile_id: 3,
	salary_type: 'monthly',
	issue: null,
};

const roster = (
	members: readonly unknown[] = [ELIGIBLE_MEMBER],
	excluded: readonly unknown[] = []
) => ({
	month: '2026-08-01',
	members,
	excluded,
});

const jsonRequest = (body: unknown) =>
	new Request('http://localhost/api/payroll/generate', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

const runStatements = () =>
	mocks.mockExecute.mock.calls.map(([sql]) => String(sql));

const frappeBody = (overrides: Record<string, unknown> = {}) => ({
	month: '2026-08',
	employee_id: 7,
	preview: true,
	calculator: 'frappe',
	...overrides,
});

const expectNoWrites = () => {
	expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	expect(mocks.mockGeneratePayrollSlip).not.toHaveBeenCalled();
	expect(mocks.mockGeneratePayrollSlipsBatch).not.toHaveBeenCalled();
	expect(mocks.mockGenerateMonthlyPayroll).not.toHaveBeenCalled();
	expect(
		runStatements().some(
			(sql) =>
				/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) ||
				/\bFOR\s+UPDATE\b/i.test(sql)
		)
	).toBe(false);
};

const expectRejectedFrappePreview = async (res: Response) => {
	expect(res.status).toBe(400);
	const body = await res.json();
	expect(body.success).toBe(false);
	expect(typeof body.error).toBe('string');
	expect(mocks.mockPreviewActivatedPayroll).not.toHaveBeenCalled();
	expect(mocks.mockResolvePayrollGenerationActivation).not.toHaveBeenCalled();
	expect(mocks.mockWithDb).not.toHaveBeenCalled();
	expect(mocks.mockExecute).not.toHaveBeenCalled();
	expectNoWrites();
	return body as { error: string };
};

describe('payroll generate API — roster eligibility and Payroll Run lock (issue #242)', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.mockDbConnect.mockResolvedValue({
			execute: mocks.mockExecute,
			release: vi.fn(),
		});
		mocks.mockWithTransaction.mockImplementation(async (fn) =>
			fn(await mocks.mockDbConnect())
		);
		mocks.mockWithDb.mockImplementation(async (fn) =>
			fn(await mocks.mockDbConnect())
		);
		mocks.mockExecute.mockResolvedValue([[], undefined]);
		mocks.mockGenerateMonthlyPayroll.mockResolvedValue({
			month: '2026-08-01',
			total: 2,
			success: 2,
			failed: 0,
			skipped: 0,
			errors: [],
		});
		mocks.mockGeneratePayrollSlip.mockResolvedValue({ id: 31, net_pay: 100 });
		mocks.mockGeneratePayrollSlipsBatch.mockResolvedValue({
			success: 1,
			failed: 0,
			skipped: 0,
			errors: [],
		});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(roster());
		mocks.mockPayrollGenerationRefusal.mockReturnValue(null);
		mocks.mockResolvePayrollGenerationActivation.mockResolvedValue({
			kind: 'missing',
		});
		mocks.mockDiscoverPayrollGenerationCandidates.mockResolvedValue([]);
	});

	it('denies a caller without payroll:create', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(403);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
	});

	it("creates the month's Payroll Run as draft on first use inside the write transaction", async () => {
		grant('payroll:create');
		mocks.mockExecute
			.mockResolvedValueOnce([[], undefined]) // no run for the month yet
			.mockResolvedValueOnce([[], undefined]) // the INSERT
			.mockResolvedValueOnce([[DRAFT_RUN], undefined]) // createDraft re-read
			.mockResolvedValueOnce([[DRAFT_RUN], undefined]); // re-read with the row lock

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(200);
		expect(mocks.mockWithTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			{ isolation: SALARY_WRITE_ISOLATION }
		);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.run).toMatchObject({ id: 7, status: 'draft' });
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(true);
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		expect(mocks.mockGenerateMonthlyPayroll).toHaveBeenCalledWith(
			'2026-08-01',
			null,
			false,
			null,
			expect.objectContaining({
				db: expect.objectContaining({ execute: mocks.mockExecute }),
			})
		);
	});

	it("reuses the month's draft run instead of creating a second one", async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([[DRAFT_RUN], undefined]);

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.run).toMatchObject({ id: 7, status: 'draft' });
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(false);
		// The lookup is the month's mutex, held for the whole generation. The
		// cutover shared lock is taken through the cutover module before it.
		const runLookup = runStatements().find((sql) =>
			sql.includes('FROM payroll_runs')
		);
		expect(runLookup).toContain('FOR UPDATE');
		expect(mocks.mockGenerateMonthlyPayroll).toHaveBeenCalled();
	});

	it('creates only the missing drafts on a processing run instead of refusing it', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([
			[{ ...DRAFT_RUN, status: 'processing' }],
			undefined,
		]);
		mocks.mockGenerateMonthlyPayroll.mockResolvedValue({
			month: '2026-08-01',
			total: 2,
			success: 1,
			failed: 0,
			skipped: 1,
			errors: [],
			created: [{ employee_id: 12, name: 'Ravi Kumar' }],
			already_existing: [{ employee_id: 11, name: 'Asha Rao' }],
			excluded: [],
		});

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.results).toMatchObject({
			success: 1,
			skipped: 1,
			already_existing: [{ employee_id: 11 }],
		});
		// The same month lock is held; a processing run is not recreated.
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		expect(runStatements()[0]).toContain('FOR UPDATE');
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(false);
		// The generator owns the missing-only decision: it receives the locked
		// connection and skips the already submitted slip.
		expect(mocks.mockGenerateMonthlyPayroll).toHaveBeenCalledWith(
			'2026-08-01',
			null,
			false,
			null,
			expect.objectContaining({ payrollRunId: 7 })
		);
	});

	it('refuses a full-month generate on a finalized month', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([
			[{ ...DRAFT_RUN, status: 'finalized' }],
			undefined,
		]);

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error).toMatch(/locked/i);
		expect(mocks.mockGenerateMonthlyPayroll).not.toHaveBeenCalled();
	});

	it('refuses a single-employee generate on a finalized month before pricing', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([
			[{ ...DRAFT_RUN, status: 'finalized' }],
			undefined,
		]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 7 })
		);

		expect(res.status).toBe(409);
		expect(mocks.mockGeneratePayrollSlip).not.toHaveBeenCalled();
	});

	it('generates a single slip using the roster inside the run-lock transaction', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([[DRAFT_RUN], undefined]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 7, include_bonus: true })
		);

		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body.data).toEqual({ id: 31, net_pay: 100 });
		expect(mocks.mockWithTransaction).toHaveBeenCalledTimes(1);
		// The write path's roster read (and its Employee locks) belongs to the
		// generation seam; the route must not take an unlocked roster snapshot.
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
		expect(mocks.mockGeneratePayrollSlip).toHaveBeenCalledWith(
			7,
			'2026-08-01',
			expect.objectContaining({
				include_bonus: true,
				// Provenance for the durable use record names the locked run.
				payrollRunId: 7,
				db: expect.objectContaining({ execute: mocks.mockExecute }),
			})
		);
	});

	it('passes the locked transaction to batch generation', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([[DRAFT_RUN], undefined]);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_ids: [7, 8] })
		);

		expect(res.status).toBe(200);
		expect(mocks.mockGeneratePayrollSlipsBatch).toHaveBeenCalledWith(
			[7, 8],
			'2026-08-01',
			false,
			null,
			expect.objectContaining({
				db: expect.objectContaining({ execute: mocks.mockExecute }),
			})
		);
	});

	it('ignores caller company/tax overrides in write generation and returns its blocked summary unchanged', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([[DRAFT_RUN], undefined]);
		mocks.mockGenerateMonthlyPayroll.mockResolvedValue({
			month: '2026-08-01',
			total: 1,
			success: 0,
			failed: 1,
			skipped: 0,
			errors: [],
			blocked: [
				{
					employee_id: 7,
					employee_code: 'EMP007',
					stage: 'statutory-selection',
					code: 'payroll_period_missing',
					message: 'No explicit Payroll Period evidence was supplied.',
				},
			],
		});

		const res = await POST(
			jsonRequest({
				month: '2026-08-01',
				all: true,
				companyKey: 'Accent Co',
				incomeTax: { kind: 'bogus' },
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.results.blocked).toEqual([
			expect.objectContaining({
				employee_id: 7,
				code: 'payroll_period_missing',
			}),
		]);
		const options = mocks.mockGenerateMonthlyPayroll.mock.calls[0]?.[4];
		expect(options).not.toHaveProperty('companyKey');
		expect(options).toMatchObject({
			payrollRunId: 7,
			db: expect.objectContaining({ execute: mocks.mockExecute }),
		});
	});

	it('previews through the shared roster without creating a run', async () => {
		grant('payroll:create');
		mocks.mockCalculateEmployeePayroll.mockResolvedValue({ net_pay: 100 });

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 7, preview: true })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.preview).toBe(true);
		expect(mocks.mockLoadPayrollRunRoster).toHaveBeenCalledWith(
			expect.anything(),
			'2026-08-01'
		);
		expect(mocks.mockResolvePayrollGenerationActivation).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			'2026-08-01'
		);
		expect(mocks.mockPreviewActivatedPayroll).not.toHaveBeenCalled();
		expect(mocks.mockCalculateEmployeePayroll).toHaveBeenCalledWith(
			7,
			'2026-08-01',
			expect.objectContaining({
				salaryProfile: ELIGIBLE_MEMBER.salary_profile,
			})
		);
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(false);
	});

	it('refuses a preview for someone the roster does not cover, naming the reason', async () => {
		grant('payroll:create');
		const reviewMember = {
			...ELIGIBLE_MEMBER,
			employee_id: 8,
			employee_code: 'EMP008',
			name: 'Future Hire',
			employment_start: null,
			profile_date: '2026-08-01',
			issue: 'employment_dates_missing',
		};
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster(
				[reviewMember],
				[
					{
						employee_id: 99,
						employee_code: 'EMP099',
						name: 'Other',
						reason: 'no_evidence',
					},
				]
			)
		);
		mocks.mockPayrollGenerationRefusal.mockReturnValue(
			new PayrollGenerationError(
				'Future Hire (EMP008) cannot be paid for 2026-08-01: employment dates are missing.',
				{
					status: 422,
					code: 'payroll_employment_review',
					reviewReason: 'employment_dates_missing',
				}
			)
		);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 8, preview: true })
		);

		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.error).toContain('Future Hire (EMP008)');
		expect(body.code).toBe('payroll_employment_review');
		expect(body.review_reason).toBe('employment_dates_missing');
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
	});

	it('previews through the shared stored-evidence seam when calculator=frappe, ignoring caller pricing overrides', async () => {
		grant('payroll:create');
		const calculated = {
			kind: 'calculated',
			employeeId: 7,
			month: '2026-08-01',
			preview: {
				kind: 'calculated',
				pipeline: {
					kind: 'calculated',
					slip: { grossPay: '100000' },
					provenance: { filingReadiness: { ready: false } },
				},
				evidence: {
					period: { startDate: '2026-08-01', endDate: '2026-08-31' },
					componentNames: { BASIC: 'Basic' },
				},
			},
		};
		mocks.mockPreviewActivatedPayroll.mockResolvedValue(calculated);

		const res = await POST(
			jsonRequest(
				frappeBody({
					companyKey: 42,
					incomeTax: { kind: 'bogus' },
					componentNames: { BASIC: 123 },
				})
			)
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBe('frappe');
		expect(body.data).toEqual(calculated);
		expect(body.data.preview).toEqual(calculated.preview);
		expect(mocks.mockWithDb).toHaveBeenCalledTimes(1);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		// The explicit preview is not activation-gated in the route: the
		// seam runs on stored evidence before rollout too.
		expect(mocks.mockResolvePayrollGenerationActivation).not.toHaveBeenCalled();
		expect(mocks.mockPreviewActivatedPayroll).toHaveBeenCalledTimes(1);
		expect(mocks.mockPreviewActivatedPayroll).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			7,
			'2026-08'
		);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
		expect(runStatements()).toEqual([]);
	});

	it('returns stored-evidence preview blocks as structured 422, writing nothing', async () => {
		grant('payroll:create');
		const entries = [
			{
				employee_id: 7,
				employee_code: 'EMP007',
				stage: 'statutory-selection',
				code: 'payroll_company_missing',
				message: 'No statutory company evidence covers 2026-08.',
			},
			{
				employee_id: 7,
				employee_code: 'EMP007',
				stage: 'calculation-inputs',
				code: 'agreement_missing',
				message: 'No payroll agreement covers 2026-08-01.',
			},
		];
		const blocked = {
			kind: 'blocked',
			employeeId: 7,
			month: '2026-08-01',
			blocked: entries,
		};
		mocks.mockPreviewActivatedPayroll.mockResolvedValue(blocked);

		const res = await POST(jsonRequest(frappeBody()));

		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBe('frappe');
		expect(body.code).toBe('payroll_preview_blocked');
		expect(body.error).toBe(entries[0]?.message);
		expect(body.data).toEqual(blocked);
		expect(body.blocked).toEqual(entries);
		expect(mocks.mockPreviewActivatedPayroll).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			7,
			'2026-08'
		);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('returns 404 when the employee is not a stored-evidence preview candidate', async () => {
		grant('payroll:create');
		const notCandidate = { kind: 'not_candidate', employeeId: 7 };
		mocks.mockPreviewActivatedPayroll.mockResolvedValue(notCandidate);

		const res = await POST(jsonRequest(frappeBody()));

		expect(res.status).toBe(404);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBe('frappe');
		expect(body.code).toBe('payroll_preview_not_candidate');
		expect(body.error).toContain('not a payroll candidate');
		expect(body.data).toEqual(notCandidate);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('denies the Frappe preview without payroll:create and reads nothing', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest(frappeBody()));

		expect(res.status).toBe(403);
		expect(mocks.mockPreviewActivatedPayroll).not.toHaveBeenCalled();
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
		expect(mocks.mockDbConnect).not.toHaveBeenCalled();
		expect(mocks.mockExecute).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('keeps the legacy preview unchanged when the calculator flag is absent, even with Frappe fields present', async () => {
		grant('payroll:create');
		mocks.mockCalculateEmployeePayroll.mockResolvedValue({ net_pay: 100 });

		const res = await POST(
			jsonRequest({
				month: '2026-08-01',
				employee_id: 7,
				preview: true,
				companyKey: 'Accent Techno Solutions Pvt Ltd',
				incomeTax: { kind: 'none' },
				componentNames: { BASIC: 'Basic' },
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.preview).toBe(true);
		expect(body.calculator).toBeUndefined();
		expect(body.data).toEqual({ net_pay: 100 });
		expect(mocks.mockCalculateEmployeePayroll).toHaveBeenCalled();
		expect(mocks.mockPreviewActivatedPayroll).not.toHaveBeenCalled();
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
	});

	it('routes the existing preview to the stored-evidence preview when activation applies, so preview and draft agree', async () => {
		grant('payroll:create');
		mocks.mockResolvePayrollGenerationActivation.mockResolvedValue({
			kind: 'found',
			startMonth: '2026-08',
		});
		const calculated = {
			kind: 'calculated',
			employeeId: 7,
			month: '2026-08-01',
			preview: {
				kind: 'calculated',
				pipeline: { kind: 'calculated', slip: { grossPay: '100000' } },
				evidence: {
					period: { startDate: '2026-08-01', endDate: '2026-08-31' },
					componentNames: {},
				},
			},
		};
		mocks.mockPreviewActivatedPayroll.mockResolvedValue(calculated);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 7, preview: true })
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBeUndefined();
		expect(body.data).toEqual(calculated);
		expect(mocks.mockResolvePayrollGenerationActivation).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			'2026-08-01'
		);
		expect(mocks.mockPreviewActivatedPayroll).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			7,
			'2026-08-01'
		);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('returns activated legacy preview blocks as structured 422 without the legacy calculator', async () => {
		grant('payroll:create');
		mocks.mockResolvePayrollGenerationActivation.mockResolvedValue({
			kind: 'found',
			startMonth: '2026-08',
		});
		const entries = [
			{
				employee_id: 7,
				employee_code: 'EMP007',
				stage: 'payroll-calculation-settings',
				code: 'payroll_settings_missing',
				message: 'No payroll calculation settings cover 2026-08-01.',
			},
		];
		const blocked = {
			kind: 'blocked',
			employeeId: 7,
			month: '2026-08-01',
			blocked: entries,
		};
		mocks.mockPreviewActivatedPayroll.mockResolvedValue(blocked);

		const res = await POST(
			jsonRequest({ month: '2026-08-01', employee_id: 7, preview: true })
		);

		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBeUndefined();
		expect(body.code).toBe('payroll_preview_blocked');
		expect(body.error).toBe(entries[0]?.message);
		expect(body.data).toEqual(blocked);
		expect(body.blocked).toEqual(entries);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('rejects Frappe months that are not strictly YYYY-MM with 400, never reaching the service', async () => {
		grant('payroll:create');

		for (const month of ['2026-13', '2026-08-01', '2026-8', '202608', 202608]) {
			const body = await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ month })))
			);
			expect(body.error).toContain('month');
		}
	});

	it('rejects an employee_id that is not a positive integer for the Frappe path', async () => {
		grant('payroll:create');

		for (const employee_id of [undefined, 0, -7, 7.5, '7']) {
			const body = await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ employee_id })))
			);
			expect(body.error).toContain('employeeId');
		}
	});

	it('rejects an unsupported calculator value without touching the database', async () => {
		grant('payroll:create');

		const body = await expectRejectedFrappePreview(
			await POST(jsonRequest(frappeBody({ calculator: 'legacy' })))
		);
		expect(body.error).toContain('calculator');
	});

	it('rejects calculator=frappe without preview:true and never falls through to generation', async () => {
		grant('payroll:create');

		for (const preview of [undefined, false]) {
			await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ preview })))
			);
		}
	});

	it('previews the whole month with recorded Pay Basis and proration, without writing', async () => {
		grant('payroll:create');
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				{
					...ELIGIBLE_MEMBER,
					salary_profile: {
						employer_cost: 26_000,
						pay_basis: 'monthly',
						agreed_monthly_gross: '52000.00',
					},
					salary_issue: null,
				},
				{
					...ELIGIBLE_MEMBER,
					employee_id: 8,
					employee_code: 'EMP008',
					name: 'No Agreement',
					salary_profile: null,
					profile_id: null,
					profile_source: null,
					salary_issue: 'salary_profile_missing',
				},
			])
		);
		mocks.mockCalculateEmployeePayroll.mockResolvedValue({
			employee_id: 7,
			pay_basis: 'monthly',
			agreed_monthly_gross: 52_000,
			agreed_hourly_wage: null,
			proration: {
				month_working_days: 24,
				employment_working_days: 24,
				unpaid_leave_days: 0,
				paid_working_days: 24,
			},
			gross: 52_000,
			total_earnings: 52_000,
			total_deductions: 0,
			net_pay: 52_000,
			ctc_used: 0,
			basis_hours: 0,
			hourly_rate: 0,
			logged_hours: 0,
		});

		const res = await POST(jsonRequest({ month: '2026-08-01', preview: true }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.preview).toBe(true);
		expect(body.payrolls).toHaveLength(1);
		expect(body.payrolls[0]).toMatchObject({
			employee_id: 7,
			pay_basis: 'monthly',
			agreed_monthly_gross: 52_000,
			gross: 52_000,
			proration: { paid_working_days: 24 },
		});
		expect(body.already_existing).toEqual([]);
		expect(body.excluded).toEqual([
			expect.objectContaining({
				employee_id: 8,
				reason: 'salary_profile_missing',
			}),
		]);
		expect(body.created).toEqual([]);
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(false);
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_slips'))
		).toBe(false);
	});

	it('previews an hourly Employee’s Payable Hours and Timesheet version', async () => {
		grant('payroll:create');
		mocks.mockLoadPayrollRunRoster.mockResolvedValue(
			roster([
				{
					...ELIGIBLE_MEMBER,
					salary_profile: {
						pay_basis: 'hourly',
						agreed_hourly_wage: 300,
					},
					salary_issue: null,
				},
			])
		);
		mocks.mockCalculateEmployeePayroll.mockResolvedValue({
			employee_id: 7,
			pay_basis: 'hourly',
			agreed_monthly_gross: null,
			agreed_hourly_wage: 300,
			proration: null,
			payable_hours: '104.3333',
			timesheet_submission_id: 51,
			timesheet_submission_version: 2,
			gross: 31_299.99,
			total_earnings: 31_299.99,
			total_deductions: 0,
			net_pay: 31_299.99,
			ctc_used: 0,
			basis_hours: 0,
			hourly_rate: 0,
			logged_hours: 0,
		});

		const res = await POST(jsonRequest({ month: '2026-08-01', preview: true }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.payrolls[0]).toMatchObject({
			employee_id: 7,
			pay_basis: 'hourly',
			agreed_hourly_wage: 300,
			payable_hours: '104.3333',
			timesheet_submission_id: 51,
			timesheet_submission_version: 2,
			gross: 31_299.99,
		});
		expect(
			runStatements().some((sql) => sql.includes('INSERT INTO payroll_slips'))
		).toBe(false);
	});

	it('refuses draft creation before the month ends in IST but still previews it', async () => {
		grant('payroll:create');
		mocks.mockCalculateEmployeePayroll.mockResolvedValue({
			employee_id: 7,
			net_pay: 100,
		});
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-08-15T00:00:00.000Z'));
		try {
			const write = await POST(
				jsonRequest({ month: '2026-08-01', employee_id: 7 })
			);
			expect(write.status).toBe(422);
			const refused = await write.json();
			expect(refused.code).toBe('payroll_month_not_ended');
			expect(refused.error).toMatch(/after the month ends in IST/i);
			expect(mocks.mockGeneratePayrollSlip).not.toHaveBeenCalled();

			const preview = await POST(
				jsonRequest({ month: '2026-08-01', employee_id: 7, preview: true })
			);
			expect(preview.status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns created, already-existing, excluded and failed lists from an all-employee run', async () => {
		grant('payroll:create');
		mocks.mockExecute.mockResolvedValue([[DRAFT_RUN], undefined]);
		mocks.mockGenerateMonthlyPayroll.mockResolvedValue({
			month: '2026-08-01',
			total: 3,
			success: 1,
			failed: 1,
			skipped: 1,
			errors: [{ employee_id: 9, error: 'boom' }],
			created: [{ employee_id: 7, name: 'Asha Rao', gross: 52_000 }],
			already_existing: [{ employee_id: 8, name: 'Existing' }],
			excluded: [
				{
					employee_id: 9,
					name: 'Blocked',
					reason: 'salary_profile_missing',
				},
			],
		});

		const res = await POST(jsonRequest({ month: '2026-08-01', all: true }));

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.results).toMatchObject({
			success: 1,
			skipped: 1,
			failed: 1,
			created: [expect.objectContaining({ employee_id: 7 })],
			already_existing: [expect.objectContaining({ employee_id: 8 })],
			excluded: [
				expect.objectContaining({
					employee_id: 9,
					reason: 'salary_profile_missing',
				}),
			],
		});
	});
});
