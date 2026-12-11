import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantFor } from '../test-perms';
import { PayrollGenerationError } from '@/utils/payroll-calculator';
import { SALARY_WRITE_ISOLATION } from '@/lib/salary-write-isolation';

const mocks = vi.hoisted(() => ({
	mockDbConnect: vi.fn(),
	mockWithDb: vi.fn(),
	mockWithTransaction: vi.fn(),
	mockPreviewPayrollCalculation: vi.fn(),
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
vi.mock('@/server/payroll/payroll-preview', () => ({
	previewPayrollCalculation: mocks.mockPreviewPayrollCalculation,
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
	companyKey: 'Accent Techno Solutions Pvt Ltd',
	incomeTax: { kind: 'none' },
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
	expect(mocks.mockPreviewPayrollCalculation).not.toHaveBeenCalled();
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
		// The lookup is the month's mutex, held for the whole generation.
		expect(runStatements()[0]).toContain('FOR UPDATE');
		expect(mocks.mockGenerateMonthlyPayroll).toHaveBeenCalled();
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
		expect(body.error).toMatch(/finalized/i);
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

	it('previews through the Frappe calculator when calculator=frappe, passing the result through', async () => {
		grant('payroll:create');
		const incomeTax = {
			kind: 'configured',
			taxSlab: {
				name: 'New Tax Regime: 2025-2026',
				effectiveFrom: '2025-04-01',
				allowTaxExemption: false,
				standardTaxExemptionAmount: '75000',
				taxReliefLimit: '1200000',
				marginalReliefLimit: '1275000',
				slabs: [{ fromAmount: '0', toAmount: '400000', percent: '0' }],
				surchargeSlabs: [],
				otherTaxesAndCharges: [
					{
						description: 'Health & Education Cess',
						percent: '4',
						minTaxableIncome: '0',
						maxTaxableIncome: '0',
					},
				],
			},
			remainingSubPeriods: { state: 'explicit', amount: '6' },
			taxableEarningCodes: ['BASIC'],
			tdsComponentCode: 'INCOME_TAX',
			tdsPrecision: 2,
		};
		const calculated = {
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
		};
		mocks.mockPreviewPayrollCalculation.mockResolvedValue(calculated);

		const res = await POST(
			jsonRequest({
				month: '2026-08',
				employee_id: 7,
				preview: true,
				calculator: 'frappe',
				companyKey: 'Accent Techno Solutions Pvt Ltd',
				incomeTax,
				componentNames: { BASIC: 'Basic' },
			})
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBe('frappe');
		expect(body.data).toEqual(calculated);
		expect(mocks.mockWithDb).toHaveBeenCalledTimes(1);
		expect(mocks.mockWithTransaction).not.toHaveBeenCalled();
		expect(mocks.mockPreviewPayrollCalculation).toHaveBeenCalledTimes(1);
		expect(mocks.mockPreviewPayrollCalculation).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 7,
				month: '2026-08',
				companyKey: 'Accent Techno Solutions Pvt Ltd',
				incomeTax,
				componentNames: { BASIC: 'Basic' },
			}
		);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expect(mocks.mockLoadPayrollRunRoster).not.toHaveBeenCalled();
		expect(runStatements()).toEqual([]);
	});

	it('returns Frappe preview blockers as 422 with stages and evidence, writing nothing', async () => {
		grant('payroll:create');
		const blocked = {
			kind: 'blocked',
			blockers: [
				{
					stage: 'calculation-inputs',
					code: 'agreement_missing',
					message: 'No payroll agreement covers 2026-08-01.',
				},
				{
					stage: 'statutory-inputs',
					code: 'opening_gap',
					message: 'No evidence covers taxDeducted for 2026-07.',
					figure: 'taxDeducted',
				},
			],
			evidence: {
				period: { startDate: '2026-08-01', endDate: '2026-08-31' },
				componentNames: {},
			},
		};
		mocks.mockPreviewPayrollCalculation.mockResolvedValue(blocked);

		const res = await POST(jsonRequest(frappeBody()));

		expect(res.status).toBe(422);
		const body = await res.json();
		expect(body.success).toBe(false);
		expect(body.preview).toBe(true);
		expect(body.calculator).toBe('frappe');
		expect(body.code).toBe('payroll_preview_blocked');
		expect(body.error).toBe('No payroll agreement covers 2026-08-01.');
		expect(body.data).toEqual(blocked);
		expect(body.blockers).toEqual(blocked.blockers);
		expect(body.evidence).toEqual(blocked.evidence);
		expect(mocks.mockPreviewPayrollCalculation).toHaveBeenCalledTimes(1);
		expect(mocks.mockPreviewPayrollCalculation).toHaveBeenCalledWith(
			expect.objectContaining({ execute: mocks.mockExecute }),
			{
				employeeId: 7,
				month: '2026-08',
				companyKey: 'Accent Techno Solutions Pvt Ltd',
				incomeTax: { kind: 'none' },
			}
		);
		expect(mocks.mockCalculateEmployeePayroll).not.toHaveBeenCalled();
		expectNoWrites();
	});

	it('denies the Frappe preview without payroll:create and reads nothing', async () => {
		grant('payroll:read');

		const res = await POST(jsonRequest(frappeBody()));

		expect(res.status).toBe(403);
		expect(mocks.mockPreviewPayrollCalculation).not.toHaveBeenCalled();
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
		expect(mocks.mockPreviewPayrollCalculation).not.toHaveBeenCalled();
		expect(mocks.mockWithDb).not.toHaveBeenCalled();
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

	it('rejects a missing, blank, or non-string companyKey for the Frappe path', async () => {
		grant('payroll:create');

		for (const companyKey of [undefined, '', '   ', 42]) {
			const body = await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ companyKey })))
			);
			expect(body.error).toContain('companyKey');
		}
	});

	it('rejects a missing incomeTax stage for the Frappe path', async () => {
		grant('payroll:create');

		const body = await expectRejectedFrappePreview(
			await POST(jsonRequest(frappeBody({ incomeTax: undefined })))
		);
		expect(body.error).toContain('incomeTax');
	});

	it('rejects malformed incomeTax shapes instead of inventing defaults', async () => {
		grant('payroll:create');

		for (const incomeTax of [
			{ kind: 'bogus' },
			{ kind: 'none', taxSlab: {} },
			{ kind: 'configured' },
			{ kind: 'configured', taxSlab: { name: 'Partial' } },
			'none',
		]) {
			await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ incomeTax })))
			);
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

	it('rejects componentNames that are not a strict string map', async () => {
		grant('payroll:create');

		for (const componentNames of [
			{ BASIC: 123 },
			{ BASIC: null },
			['Basic'],
			'Basic',
		]) {
			const body = await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ componentNames })))
			);
			expect(body.error).toContain('componentNames');
		}
	});

	it('rejects an unsupported calculator value without touching the database', async () => {
		grant('payroll:create');

		const body = await expectRejectedFrappePreview(
			await POST(jsonRequest(frappeBody({ calculator: 'legacy' })))
		);
		expect(body.error).toContain('calculator');
	});

	it('ignores unknown top-level fields on the Frappe path, matching the existing convention of this route', async () => {
		grant('payroll:create');
		mocks.mockPreviewPayrollCalculation.mockResolvedValue({
			kind: 'calculated',
			pipeline: { kind: 'calculated' },
			evidence: { componentNames: {} },
		});

		const res = await POST(
			jsonRequest(frappeBody({ unknown_field: 'ignored' }))
		);

		expect(res.status).toBe(200);
		expect(mocks.mockPreviewPayrollCalculation).toHaveBeenCalledTimes(1);
	});

	it('rejects calculator=frappe without preview:true and never falls through to generation', async () => {
		grant('payroll:create');

		for (const preview of [undefined, false]) {
			await expectRejectedFrappePreview(
				await POST(jsonRequest(frappeBody({ preview })))
			);
		}
	});
});
