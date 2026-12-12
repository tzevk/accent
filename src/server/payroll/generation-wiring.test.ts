import type { PoolConnection } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollDraftGenerationError } from './draft-generation';
import {
	generateActivatedMonthlyPayroll,
	generateActivatedPayrollBatch,
	generateActivatedPayrollSlip,
	previewActivatedPayroll,
	resolvePayrollFrappeStartMonth,
	resolvePayrollGenerationActivation,
} from './generation-wiring';

const mocks = vi.hoisted(() => ({
	selection: vi.fn(),
	draft: vi.fn(),
	preview: vi.fn(),
	loadRoster: vi.fn(),
	lockEmployees: vi.fn(),
}));

vi.mock('@/server/payroll/statutory-selection', () => ({
	readPayrollStatutorySelection: mocks.selection,
}));
vi.mock('@/server/payroll/payroll-preview', () => ({
	previewPayrollCalculation: mocks.preview,
}));
vi.mock('@/server/payroll/draft-generation', () => {
	class PayrollDraftGenerationError extends Error {
		readonly code: string;
		readonly cause: unknown;
		constructor(code: string, message: string, options?: { cause?: unknown }) {
			super(message);
			this.name = 'PayrollDraftGenerationError';
			this.code = code;
			this.cause = options?.cause;
		}
	}
	return {
		generatePayrollDraft: mocks.draft,
		PayrollDraftGenerationError,
	};
});
vi.mock('@/lib/payroll-run-roster', async (importOriginal) => {
	const original =
		await importOriginal<typeof import('@/lib/payroll-run-roster')>();
	return { ...original, loadPayrollRunRoster: mocks.loadRoster };
});
vi.mock('@/lib/salary-profile-store', () => ({
	lockSalaryEmployees: mocks.lockEmployees,
}));

const settingsRow = (overrides: Record<string, unknown> = {}) => ({
	id: 3,
	version: 1,
	effective_from: '2026-01-01',
	effective_to: null,
	payroll_based_on: 'Leave',
	include_holidays_in_total_working_days: 0,
	consider_marked_attendance_on_holidays: 1,
	consider_unmarked_attendance_as: 'Present',
	daily_wages_fraction_for_half_day: '0.500000000',
	rounding: 'commercial',
	...overrides,
});

const member = (
	employeeId: number,
	overrides: Record<string, unknown> = {}
) => ({
	employee_id: employeeId,
	employee_code: `EMP00${employeeId}`,
	name: `Employee ${employeeId}`,
	employee_type: 'Payroll',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	salary_profile: { employer_cost: 30_000 },
	profile_source: 'employee_salary_profile',
	profile_id: employeeId,
	salary_type: 'monthly',
	salary_issue: null,
	salary_conflict_ids: [],
	salary_ctc_source: 'employer_cost',
	issue: null,
	...overrides,
});

const agreementRow = (overrides: Record<string, unknown> = {}) => ({
	employee_pk: 21,
	employee_code: 'EMP021',
	name: 'Agreement Only',
	employee_type: 'Payroll',
	status: 'Active',
	joining_date: '2024-01-01',
	hire_date: null,
	exit_date: null,
	terms: JSON.stringify({
		payBasis: 'monthly',
		payStream: 'payroll',
		components: [
			{
				code: 'basic',
				kind: 'earning',
				amount: '10000.00',
				proration: 'fixed',
			},
		],
	}),
	...overrides,
});

function fakeDb(
	options: {
		settingsRows?: unknown[];
		settingsError?: Error & { code?: string };
		provenanceEarliestMonth?: string | null;
		provenanceError?: Error & { code?: string };
		agreementRows?: unknown[];
		existingSlipIds?: number[];
		employmentById?: Record<number, Record<string, unknown>>;
	} = {}
) {
	const execute = vi.fn(async (sql: unknown, params: unknown[] = []) => {
		const text = String(sql);
		if (text.includes('FROM payroll_calculation_settings')) {
			if (options.settingsError) throw options.settingsError;
			return [options.settingsRows ?? [], undefined];
		}
		if (text.includes('FROM payroll_agreements')) {
			return [options.agreementRows ?? [], undefined];
		}
		if (text.includes('FROM payroll_slip_provenance')) {
			if (options.provenanceError) throw options.provenanceError;
			return [
				[{ earliest_month: options.provenanceEarliestMonth ?? null }],
				undefined,
			];
		}
		if (text.includes('FROM payroll_slips')) {
			return [
				(options.existingSlipIds ?? []).map((employee_id) => ({
					employee_id,
				})),
				undefined,
			];
		}
		if (text.includes('FROM employees')) {
			const row = options.employmentById?.[Number(params[0])];
			return [row ? [row] : [], undefined];
		}
		return [[], undefined];
	});
	return { execute, release: vi.fn() } as unknown as PoolConnection;
}

const employmentRow = (joining = '2020-01-01') => ({
	joining_date: joining,
	hire_date: null,
	exit_date: null,
});

const FOUND = { kind: 'found', startMonth: '2026-08' } as const;

const setStartMonth = (value: string | undefined) => {
	if (value === undefined) {
		delete process.env.PAYROLL_FRAPPE_START_MONTH;
	} else {
		vi.stubEnv('PAYROLL_FRAPPE_START_MONTH', value);
	}
};

afterEach(() => {
	vi.unstubAllEnvs();
	delete process.env.PAYROLL_FRAPPE_START_MONTH;
});

beforeEach(() => {
	vi.resetAllMocks();
	delete process.env.PAYROLL_FRAPPE_START_MONTH;
	mocks.lockEmployees.mockImplementation(
		async (_db: unknown, ids: number[]) => ({
			locks: ids.map((employee_id) => ({ employee_id })),
			missing_employee_ids: [],
		})
	);
	mocks.selection.mockResolvedValue({
		kind: 'ready',
		companyKey: 'Accent Co',
		incomeTax: { kind: 'configured' },
		componentNames: { basic: 'Basic' },
	});
	mocks.draft.mockResolvedValue({
		kind: 'created',
		slipId: 501,
		provenance: {},
	});
	mocks.preview.mockResolvedValue({
		kind: 'calculated',
		pipeline: { kind: 'calculated', slip: {}, provenance: {} },
		evidence: { period: { startDate: '2026-08-01', endDate: '2026-08-31' } },
	});
	mocks.loadRoster.mockResolvedValue({
		month: '2026-08-01',
		members: [],
		excluded: [],
	});
});

describe('resolvePayrollFrappeStartMonth', () => {
	it('reads unset, strict YYYY-MM set, and malformed values fail-closed', () => {
		setStartMonth(undefined);
		expect(resolvePayrollFrappeStartMonth()).toEqual({ state: 'unset' });
		setStartMonth('');
		expect(resolvePayrollFrappeStartMonth()).toEqual({ state: 'unset' });
		setStartMonth('2026-08');
		expect(resolvePayrollFrappeStartMonth()).toEqual({
			state: 'set',
			month: '2026-08',
		});
		for (const bad of ['2026-8', '2026-13', '2026-08-01', 'Aug 2026']) {
			setStartMonth(bad);
			expect(resolvePayrollFrappeStartMonth()).toEqual({
				state: 'invalid',
				value: bad,
			});
		}
	});
});

describe('resolvePayrollGenerationActivation', () => {
	it('stays missing (legacy) while unset — a settings row alone never activates', async () => {
		setStartMonth(undefined);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsRows: [settingsRow()] }),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'missing' });
	});

	it('activates at/after the start month only with a covering settings row', async () => {
		setStartMonth('2026-08');
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsRows: [settingsRow()] }),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'found', startMonth: '2026-08' });
		// No covering row in an active period blocks, never legacy.
		await expect(
			resolvePayrollGenerationActivation(fakeDb(), '2026-08-01')
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_settings_missing',
		});
		// A row ending before the period does not cover it.
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({
					settingsRows: [settingsRow({ effective_to: '2026-07-31' })],
				}),
				'2026-08-01'
			)
		).resolves.toMatchObject({ code: 'payroll_settings_missing' });
	});

	it('keeps periods before the start month legacy even with a covering row', async () => {
		setStartMonth('2026-09');
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsRows: [settingsRow()] }),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'missing' });
	});

	it('fails closed named on a malformed start month for every period', async () => {
		setStartMonth('2026-8');
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsRows: [settingsRow()] }),
				'2026-08-01'
			)
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_activation_invalid',
		});
	});

	it('fails closed named on ambiguous covering settings instead of falling back', async () => {
		setStartMonth('2026-08');
		const result = await resolvePayrollGenerationActivation(
			fakeDb({ settingsRows: [settingsRow(), settingsRow({ id: 4 })] }),
			'2026-08-01'
		);
		expect(result.kind).toBe('blocked');
		expect(result).toMatchObject({
			code: 'payroll_settings_ambiguous',
		});
	});

	it('does not turn an absent settings table into legacy for an active period', async () => {
		setStartMonth('2026-08');
		const absent = Object.assign(
			new Error("Table 'payroll_calculation_settings' doesn't exist"),
			{ code: 'ER_NO_SUCH_TABLE' }
		);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsError: absent }),
				'2026-08-01'
			)
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_settings_unavailable',
		});
		// Unset activation never reads the table at all.
		setStartMonth(undefined);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ settingsError: absent }),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'missing' });
	});

	it('refuses legacy fallback at/after the earliest recorded provenance month when env is removed or moved', async () => {
		// Env removed entirely after rollout.
		setStartMonth(undefined);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ provenanceEarliestMonth: '2026-08-01' }),
				'2026-08-01'
			)
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_activation_removed',
		});
		// Env moved later still leaves the recorded period blocked.
		setStartMonth('2026-09');
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ provenanceEarliestMonth: '2026-08-01' }),
				'2026-08-01'
			)
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_activation_removed',
		});
		// Strictly historical periods before the earliest recorded
		// activated month stay legacy.
		setStartMonth(undefined);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ provenanceEarliestMonth: '2026-08-01' }),
				'2026-07-01'
			)
		).resolves.toEqual({ kind: 'missing' });
	});

	it('counts an absent provenance table as no recorded activation, other failures fail closed', async () => {
		setStartMonth(undefined);
		const absent = Object.assign(
			new Error("Table 'payroll_slip_provenance' doesn't exist"),
			{ code: 'ER_NO_SUCH_TABLE' }
		);
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ provenanceError: absent }),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'missing' });

		const refused = Object.assign(new Error('connection lost'), {
			code: 'PROTOCOL_CONNECTION_LOST',
		});
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({ provenanceError: refused }),
				'2026-08-01'
			)
		).resolves.toMatchObject({
			kind: 'blocked',
			code: 'payroll_activation_unavailable',
		});
	});

	it('does not read provenance on the normal at/after-start path', async () => {
		setStartMonth('2026-08');
		const refused = Object.assign(new Error('connection lost'), {
			code: 'PROTOCOL_CONNECTION_LOST',
		});
		await expect(
			resolvePayrollGenerationActivation(
				fakeDb({
					settingsRows: [settingsRow()],
					provenanceError: refused,
				}),
				'2026-08-01'
			)
		).resolves.toEqual({ kind: 'found', startMonth: '2026-08' });
	});
});

describe('generateActivatedMonthlyPayroll', () => {
	it('creates a ready monthly slip through selection and the draft adapter', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND, actorId: 9 }
		);

		expect(summary).toMatchObject({
			month: '2026-08-01',
			total: 1,
			success: 1,
			failed: 0,
			skipped: 0,
			blocked: [],
			errors: [],
		});
		// Joining/relieving evidence is read from the employee row. The
		// selection call carries no caller company key and no caller
		// Payroll Period: stored selection evidence only (its persisted
		// inline period), never a derived Apr–Mar window.
		const selectionInput = mocks.selection.mock.calls[0][1];
		expect(selectionInput).toMatchObject({
			month: '2026-08',
			joiningDate: { state: 'explicit', date: '2020-01-01' },
			relievingDate: { state: 'explicit_none' },
		});
		expect(selectionInput).not.toHaveProperty('companyKey');
		expect(selectionInput).not.toHaveProperty('payrollPeriod');
		expect(mocks.draft).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				employeeId: 7,
				month: '2026-08',
				companyKey: 'Accent Co',
				incomeTax: { kind: 'configured' },
				componentNames: { basic: 'Basic' },
				recordedBy: 9,
			})
		);
	});

	it('names blocked employees per blocker and still creates ready colleagues', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7), member(8), member(9), member(10)],
			excluded: [],
		});
		mocks.draft.mockImplementation(
			async (_db: unknown, input: { employeeId: number }) => {
				if (input.employeeId === 7) {
					return {
						kind: 'blocked',
						blockers: [
							{
								stage: 'calculation-inputs',
								code: 'agreement_missing',
								message: 'No payroll agreement covers 2026-08-01.',
							},
						],
					};
				}
				if (input.employeeId === 8) {
					return {
						kind: 'blocked',
						blockers: [
							{
								stage: 'calculation-inputs',
								code: 'submitted_timesheet_missing',
								message:
									'Hourly pay needs a submitted Timesheet: no submission exists for this period.',
							},
						],
					};
				}
				if (input.employeeId === 9) {
					return {
						kind: 'blocked',
						blockers: [
							{
								stage: 'statutory-inputs',
								code: 'opening_gap',
								message: 'No evidence covers taxDeducted for 2026-07.',
							},
						],
					};
				}
				return { kind: 'created', slipId: 777, provenance: {} };
			}
		);
		const db = fakeDb({
			employmentById: {
				7: employmentRow(),
				8: employmentRow(),
				9: employmentRow(),
				10: employmentRow(),
			},
		});

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({
			total: 4,
			success: 1,
			failed: 3,
			skipped: 0,
		});
		expect(summary.blocked).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					employee_id: 7,
					employee_code: 'EMP007',
					stage: 'calculation-inputs',
					code: 'agreement_missing',
				}),
				expect.objectContaining({
					employee_id: 8,
					code: 'submitted_timesheet_missing',
				}),
				expect.objectContaining({
					employee_id: 9,
					code: 'opening_gap',
					stage: 'statutory-inputs',
				}),
			])
		);
		expect(summary.errors).toHaveLength(3);
	});

	it('names statutory-selection blockers and writes no draft for them', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		mocks.selection.mockResolvedValue({
			kind: 'blocked',
			blockers: [
				{
					code: 'payroll_period_missing',
					message: 'No explicit Payroll Period evidence was supplied.',
				},
				{
					code: 'selection_missing',
					message: 'No statutory selection covers 2026-08-01.',
				},
			],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({ total: 1, success: 0, failed: 1 });
		expect(summary.blocked.map((entry) => entry.code)).toEqual([
			'payroll_period_missing',
			'selection_missing',
		]);
		expect(summary.blocked[0]).toMatchObject({
			employee_id: 7,
			stage: 'statutory-selection',
		});
		expect(mocks.draft).not.toHaveBeenCalled();
	});

	it('creates an agreement-only candidate and excludes it under a contract filter', async () => {
		const db = fakeDb({
			agreementRows: [agreementRow()],
			employmentById: { 21: employmentRow('2024-01-01') },
		});

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);
		expect(summary).toMatchObject({ total: 1, success: 1, failed: 0 });
		expect(mocks.draft).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ employeeId: 21 })
		);

		vi.clearAllMocks();
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [],
			excluded: [],
		});
		const filtered = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			'contract',
			{ activation: FOUND }
		);
		expect(filtered).toMatchObject({ total: 0, success: 0 });
		expect(mocks.draft).not.toHaveBeenCalled();
	});

	it('reports an existing slip as named already-existing without pricing or writing', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({
			existingSlipIds: [7],
			employmentById: { 7: employmentRow() },
		});

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({
			total: 1,
			success: 0,
			skipped: 1,
			failed: 0,
		});
		expect(summary.blocked).toEqual([
			expect.objectContaining({
				employee_id: 7,
				stage: 'existing-slip',
				code: 'slip_already_exists',
			}),
		]);
		expect(mocks.selection).not.toHaveBeenCalled();
		expect(mocks.draft).not.toHaveBeenCalled();
	});

	it('maps an insert-time duplicate to already-existing without rolling back colleagues', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7), member(8)],
			excluded: [],
		});
		mocks.draft.mockImplementation(
			async (_db: unknown, input: { employeeId: number }) => {
				if (input.employeeId === 7) {
					throw new PayrollDraftGenerationError(
						'duplicate_payroll_slip',
						'Payroll slip already exists for employee 7 for month 2026-08.'
					);
				}
				return { kind: 'created', slipId: 778, provenance: {} };
			}
		);
		const db = fakeDb({
			employmentById: { 7: employmentRow(), 8: employmentRow() },
		});

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({
			total: 2,
			success: 1,
			skipped: 1,
			failed: 0,
		});
		expect(summary.blocked).toEqual([
			expect.objectContaining({ employee_id: 7, code: 'slip_already_exists' }),
		]);
	});

	it('blocks employment-date review members by name before pricing', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7, { issue: 'employment_dates_missing' })],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({ total: 1, success: 0, failed: 1 });
		expect(summary.blocked).toEqual([
			expect.objectContaining({
				employee_id: 7,
				stage: 'eligibility',
				code: 'employment_dates_missing',
			}),
		]);
		expect(mocks.selection).not.toHaveBeenCalled();
		expect(mocks.draft).not.toHaveBeenCalled();
	});

	it('fails every candidate closed on ambiguous settings, naming the blocker', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7), member(8)],
			excluded: [],
		});
		const db = fakeDb();

		const summary = await generateActivatedMonthlyPayroll(
			db,
			'2026-08-01',
			null,
			{
				activation: {
					kind: 'blocked',
					code: 'payroll_settings_ambiguous',
					message: 'Multiple payroll calculation settings cover 2026-08-01.',
				},
			}
		);

		expect(summary).toMatchObject({ total: 2, success: 0, failed: 2 });
		expect(summary.blocked).toEqual([
			expect.objectContaining({
				employee_id: 7,
				stage: 'calculation-settings',
				code: 'payroll_settings_ambiguous',
			}),
			expect.objectContaining({
				employee_id: 8,
				stage: 'calculation-settings',
				code: 'payroll_settings_ambiguous',
			}),
		]);
		expect(mocks.selection).not.toHaveBeenCalled();
		expect(mocks.draft).not.toHaveBeenCalled();
	});
});

describe('generateActivatedPayrollBatch and Slip', () => {
	it('names requested employees who are not candidates alongside created colleagues', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const summary = await generateActivatedPayrollBatch(
			db,
			[7, 99, 'x'],
			'2026-08-01',
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({ success: 1, failed: 2, skipped: 0 });
		expect(summary.blocked).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					employee_id: 99,
					code: 'payroll_member_not_found',
					stage: 'eligibility',
				}),
				expect.objectContaining({
					employee_id: 'x',
					code: 'payroll_member_not_found',
				}),
			])
		);
	});

	it('creates an agreement-only single slip and reports not-candidate otherwise', async () => {
		const db = fakeDb({
			agreementRows: [agreementRow()],
			employmentById: { 21: employmentRow('2024-01-01') },
		});

		await expect(
			generateActivatedPayrollSlip(db, 21, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toMatchObject({ kind: 'created', employeeId: 21 });

		await expect(
			generateActivatedPayrollSlip(db, 99, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toEqual({ kind: 'not_candidate', employeeId: 99 });
	});

	it('dedupes repeated requested ids so each employee is priced once', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7), member(8)],
			excluded: [],
		});
		const db = fakeDb({
			employmentById: { 7: employmentRow(), 8: employmentRow() },
		});

		const summary = await generateActivatedPayrollBatch(
			db,
			[7, 7, 8, 7],
			'2026-08-01',
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({ success: 2, failed: 0, skipped: 0 });
		expect(mocks.draft).toHaveBeenCalledTimes(2);
		expect(mocks.draft).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ employeeId: 7 })
		);
		expect(mocks.draft).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ employeeId: 8 })
		);
	});

	it('names every invalid id and reads nothing when all supplied ids are invalid', async () => {
		const db = fakeDb();

		const summary = await generateActivatedPayrollBatch(
			db,
			['x', -1, null],
			'2026-08-01',
			{ activation: FOUND }
		);

		expect(summary).toMatchObject({ success: 0, failed: 3, skipped: 0 });
		expect(summary.blocked).toEqual([
			expect.objectContaining({
				employee_id: 'x',
				code: 'payroll_member_not_found',
			}),
			expect.objectContaining({
				employee_id: -1,
				code: 'payroll_member_not_found',
			}),
			expect.objectContaining({ code: 'payroll_member_not_found' }),
		]);
		expect(summary.errors).toHaveLength(3);
		// Empty scope returns before any roster/agreement read (no IN ()).
		expect(mocks.loadRoster).not.toHaveBeenCalled();
		expect(mocks.lockEmployees).not.toHaveBeenCalled();
		expect(mocks.selection).not.toHaveBeenCalled();
		expect(mocks.draft).not.toHaveBeenCalled();
	});
});

describe('previewActivatedPayroll', () => {
	it('projects stored selection evidence through the preview service, locking and writing nothing', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const result = await previewActivatedPayroll(db, 7, '2026-08-01', {
			activation: FOUND,
		});

		expect(result).toMatchObject({
			kind: 'calculated',
			employeeId: 7,
			month: '2026-08-01',
		});
		expect(mocks.preview).toHaveBeenCalledWith(db, {
			employeeId: 7,
			month: '2026-08',
			companyKey: 'Accent Co',
			incomeTax: { kind: 'configured' },
			componentNames: { basic: 'Basic' },
		});
		const selectionInput = mocks.selection.mock.calls[0][1];
		expect(selectionInput).not.toHaveProperty('companyKey');
		expect(selectionInput).not.toHaveProperty('payrollPeriod');
		expect(mocks.draft).not.toHaveBeenCalled();
		expect(mocks.lockEmployees).not.toHaveBeenCalled();
		expect(mocks.loadRoster).toHaveBeenCalledWith(db, '2026-08-01', {
			employeeIds: [7],
		});
	});

	it('works before activation for explicit pre-rollout comparison', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		await expect(
			previewActivatedPayroll(db, 7, '2026-08', {
				activation: { kind: 'missing' },
			})
		).resolves.toMatchObject({ kind: 'calculated', employeeId: 7 });
	});

	it('blocks on blocked activation without selection or pricing', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });

		const result = await previewActivatedPayroll(db, 7, '2026-08-01', {
			activation: {
				kind: 'blocked',
				code: 'payroll_activation_invalid',
				message: 'PAYROLL_FRAPPE_START_MONTH "2026-8" is not valid.',
			},
		});

		expect(result).toMatchObject({
			kind: 'blocked',
			employeeId: 7,
			blocked: [
				{
					employee_id: 7,
					stage: 'calculation-settings',
					code: 'payroll_activation_invalid',
				},
			],
		});
		expect(mocks.selection).not.toHaveBeenCalled();
		expect(mocks.preview).not.toHaveBeenCalled();
	});

	it('surfaces statutory-selection and downstream preview blockers by name', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });
		mocks.selection.mockResolvedValue({
			kind: 'blocked',
			blockers: [
				{
					code: 'selection_missing',
					message: 'No stored statutory selection covers 2026-08.',
				},
			],
		});

		const selectionBlocked = await previewActivatedPayroll(
			db,
			7,
			'2026-08-01',
			{ activation: FOUND }
		);
		expect(selectionBlocked).toMatchObject({
			kind: 'blocked',
			blocked: [
				{
					employee_id: 7,
					stage: 'statutory-selection',
					code: 'selection_missing',
				},
			],
		});
		expect(mocks.preview).not.toHaveBeenCalled();

		mocks.selection.mockResolvedValue({
			kind: 'ready',
			companyKey: 'Accent Co',
			incomeTax: { kind: 'configured' },
			componentNames: { basic: 'Basic' },
		});
		mocks.preview.mockResolvedValue({
			kind: 'blocked',
			blockers: [
				{
					stage: 'calculation-inputs',
					code: 'submitted_timesheet_missing',
					message: 'Hourly pay needs a submitted Timesheet.',
				},
			],
			evidence: {},
		});
		const previewBlocked = await previewActivatedPayroll(db, 7, '2026-08-01', {
			activation: FOUND,
		});
		expect(previewBlocked).toMatchObject({
			kind: 'blocked',
			blocked: [
				{
					employee_id: 7,
					stage: 'calculation-inputs',
					code: 'submitted_timesheet_missing',
				},
			],
		});
		expect(mocks.draft).not.toHaveBeenCalled();
	});

	it('blocks existing slips and employment reviews, and reports agreement-only candidates', async () => {
		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		});
		const existingDb = fakeDb({
			existingSlipIds: [7],
			employmentById: { 7: employmentRow() },
		});
		await expect(
			previewActivatedPayroll(existingDb, 7, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toMatchObject({
			kind: 'blocked',
			blocked: [{ code: 'slip_already_exists', stage: 'existing-slip' }],
		});
		expect(mocks.selection).not.toHaveBeenCalled();

		mocks.loadRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [member(7, { issue: 'employment_dates_missing' })],
			excluded: [],
		});
		const db = fakeDb({ employmentById: { 7: employmentRow() } });
		await expect(
			previewActivatedPayroll(db, 7, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toMatchObject({
			kind: 'blocked',
			blocked: [{ code: 'employment_dates_missing', stage: 'eligibility' }],
		});

		const agreementDb = fakeDb({
			agreementRows: [agreementRow()],
			employmentById: { 21: employmentRow('2024-01-01') },
		});
		await expect(
			previewActivatedPayroll(agreementDb, 21, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toMatchObject({ kind: 'calculated', employeeId: 21 });
		expect(mocks.preview).toHaveBeenCalledWith(
			agreementDb,
			expect.objectContaining({ employeeId: 21 })
		);

		await expect(
			previewActivatedPayroll(db, 99, '2026-08-01', {
				activation: FOUND,
			})
		).resolves.toEqual({ kind: 'not_candidate', employeeId: 99 });
	});
});
