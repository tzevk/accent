import type { PoolConnection } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PayrollSettingsEvidence } from './calculation-inputs';
import {
	buildPayrollSlipProvenancePayload,
	FRAPPE_PAYROLL_BASELINE_REVISIONS,
	PAYROLL_SLIP_PROVENANCE_VERSION,
	PayrollSlipProvenanceError,
	readPayrollSlipProvenanceBySlipId,
	readPayrollSlipProvenanceForEmployeeMonth,
	recordPayrollSlipProvenance,
	type RecordPayrollSlipProvenanceInput,
} from './slip-provenance';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

const connection = {
	query: (query: unknown, values?: unknown) =>
		typeof query === 'string'
			? Promise.resolve()
			: mocks.execute(query, values),
	// The shared salary store writes through `execute(sql, params)`, like a
	// real PoolConnection.
	execute: (sql: unknown, values?: unknown) => mocks.execute(sql, values),
} as unknown as PoolConnection;

const settings: PayrollSettingsEvidence = {
	payrollBasedOn: 'Leave',
	includeHolidaysInTotalWorkingDays: false,
	considerMarkedAttendanceOnHolidays: false,
	considerUnmarkedAttendanceAs: 'Present',
	dailyWagesFractionForHalfDay: '0.5',
	rounding: 'commercial',
};

function monthlyInput(
	overrides: Partial<RecordPayrollSlipProvenanceInput> = {}
): RecordPayrollSlipProvenanceInput {
	return {
		slipId: 501,
		employeeId: 42,
		month: '2026-02',
		companyKey: 'Accent Techno Solutions Pvt Ltd',
		recordedBy: 7,
		calculator: {
			calculatorId: 'statutory-pipeline',
			calculatorVersion: 1,
			baseline: { ...FRAPPE_PAYROLL_BASELINE_REVISIONS },
		},
		settings,
		paymentDays: '20',
		totalWorkingDays: '21',
		payBasis: 'monthly',
		agreement: { agreementId: 11, agreementVersion: 3 },
		submittedTimesheet: { state: 'missing' },
		components: {
			earnings: [
				{
					code: 'basic',
					amount: '952.38',
					defaultAmount: '1000.00',
					excludeFromTotal: false,
					precision: 2,
				},
				{
					code: 'bonus',
					amount: '100',
					defaultAmount: '100.00',
					excludeFromTotal: false,
					precision: 2,
				},
			],
			deductions: [
				{
					code: 'pf',
					amount: '50.00',
					defaultAmount: '50.00',
					excludeFromTotal: false,
					precision: 2,
				},
			],
			employerContributions: [
				{
					code: 'pf_employer',
					amount: '50.00',
					defaultAmount: '50.00',
					excludeFromTotal: false,
					precision: 2,
				},
			],
			statistical: [{ code: 'gross_ref', amount: '1052.38' }],
		},
		totals: {
			grossPay: '1052.38',
			totalDeductions: '50.00',
			netPay: '1002.38',
			roundedNetPay: '1002',
			employerContributionTotal: '50.00',
			periodCtc: '1102.38',
		},
		...overrides,
	};
}

const slipRow = {
	id: 501,
	employee_id: 42,
	month: '2026-02-01',
	total_earnings: '1052.38',
	total_deductions: '50.00',
	net_pay: '1002.38',
	total_employer_contributions: '50.00',
};

function storedRow(payload: unknown, overrides: Record<string, unknown> = {}) {
	return {
		id: 9001,
		slip_id: 501,
		employee_id: 42,
		month: '2026-02-01',
		provenance_version: PAYROLL_SLIP_PROVENANCE_VERSION,
		calculator_id: 'statutory-pipeline',
		calculator_version: 1,
		agreement_id: 11,
		agreement_version: 3,
		timesheet_submission_id: null,
		timesheet_revision: null,
		payload,
		recorded_by: 7,
		created_at: '2026-02-03 10:00:00.000',
		...overrides,
	};
}

function allCallText(): string {
	return mocks.execute.mock.calls
		.map((call) => JSON.stringify(call) ?? '')
		.join('\n');
}

beforeEach(() => {
	mocks.execute.mockReset();
});

describe('buildPayrollSlipProvenancePayload', () => {
	it('normalizes amounts and totals into a version 1 payload', () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());

		expect(payload.schemaVersion).toBe(1);
		expect(payload.month).toBe('2026-02');
		expect(payload.companyKey).toBe('Accent Techno Solutions Pvt Ltd');
		expect(payload.components.earnings).toEqual([
			{
				code: 'basic',
				amount: '952.38',
				defaultAmount: '1000.00',
				excludeFromTotal: false,
				precision: 2,
			},
			{
				code: 'bonus',
				amount: '100.00',
				defaultAmount: '100.00',
				excludeFromTotal: false,
				precision: 2,
			},
		]);
		expect(payload.components.statistical).toEqual([
			{ code: 'gross_ref', amount: '1052.38' },
		]);
		expect(payload.totals).toEqual({
			grossPay: '1052.38',
			totalDeductions: '50',
			netPay: '1002.38',
			roundedNetPay: '1002',
			employerContributionTotal: '50',
			periodCtc: '1102.38',
		});
		expect(payload.settings).toEqual(settings);
		expect(payload.calculator.baseline).toEqual(
			FRAPPE_PAYROLL_BASELINE_REVISIONS
		);
		expect(payload.agreement).toEqual({
			agreementId: 11,
			agreementVersion: 3,
		});
		expect(payload.submittedTimesheet).toEqual({
			state: 'missing',
			submissionId: null,
			revision: null,
			payableHours: null,
		});
	});

	it('requires the frozen company key on new writes', () => {
		expect(() =>
			buildPayrollSlipProvenancePayload(monthlyInput({ companyKey: '  ' }))
		).toThrowError(expect.objectContaining({ code: 'invalid_input' }));
		expect(() =>
			buildPayrollSlipProvenancePayload(
				monthlyInput({
					companyKey: undefined as unknown as string,
				})
			)
		).toThrowError(expect.objectContaining({ code: 'invalid_input' }));
	});

	it('rejects totals that do not add up from the components', () => {
		const input = monthlyInput();
		input.totals.grossPay = '1052.39';

		expect(() => buildPayrollSlipProvenancePayload(input)).toThrowError(
			expect.objectContaining({ code: 'amounts_mismatch' })
		);
	});

	it('rejects a rounded net that does not follow the recorded rounding', () => {
		const input = monthlyInput();
		input.totals.roundedNetPay = '1003';

		expect(() => buildPayrollSlipProvenancePayload(input)).toThrowError(
			expect.objectContaining({ code: 'amounts_mismatch' })
		);
	});

	it('rejects duplicate, reserved and over-precise component amounts', () => {
		const duplicate = monthlyInput();
		duplicate.components.deductions = [
			{ ...duplicate.components.earnings[0]!, precision: 2 },
		];
		expect(() => buildPayrollSlipProvenancePayload(duplicate)).toThrowError(
			expect.objectContaining({ code: 'unsupported_amount' })
		);

		const reserved = monthlyInput();
		reserved.components.earnings = [
			{
				code: 'payment_days',
				amount: '1.00',
				defaultAmount: '1.00',
				excludeFromTotal: false,
				precision: 2,
			},
		];
		expect(() => buildPayrollSlipProvenancePayload(reserved)).toThrowError(
			expect.objectContaining({ code: 'unsupported_amount' })
		);

		const overPrecise = monthlyInput();
		overPrecise.components.earnings = [
			{
				code: 'basic',
				amount: '10.123',
				defaultAmount: '10.123',
				excludeFromTotal: false,
				precision: 2,
			},
		];
		expect(() => buildPayrollSlipProvenancePayload(overPrecise)).toThrowError(
			expect.objectContaining({ code: 'unsupported_amount' })
		);
	});

	it('rejects an unsupported calculator baseline instead of storing it', () => {
		const input = monthlyInput();
		input.calculator.baseline = {
			...input.calculator.baseline,
			hrms: '0000000000000000000000000000000000000000',
		};

		expect(() => buildPayrollSlipProvenancePayload(input)).toThrowError(
			expect.objectContaining({ code: 'unsupported_baseline' })
		);
	});

	it('requires a submitted Timesheet for hourly pay and keeps an explicit zero', () => {
		const missing = monthlyInput({ payBasis: 'hourly' });
		expect(() => buildPayrollSlipProvenancePayload(missing)).toThrowError(
			expect.objectContaining({ code: 'invalid_input' })
		);

		const zero = monthlyInput({
			payBasis: 'hourly',
			submittedTimesheet: {
				state: 'submitted',
				submissionId: '123e4567-e89b-42d3-a456-426614174000',
				revision: 'a'.repeat(64),
				payableHours: '0.000000000',
			},
		});
		const payload = buildPayrollSlipProvenancePayload(zero);
		expect(payload.payBasis).toBe('hourly');
		expect(payload.submittedTimesheet).toEqual({
			state: 'submitted',
			submissionId: '123e4567-e89b-42d3-a456-426614174000',
			revision: 'a'.repeat(64),
			payableHours: '0.000000000',
		});
	});
});

function mockRecorderDb(
	payload: unknown,
	options: { useExists: boolean; timelineVersion: number | null }
) {
	mocks.execute.mockImplementation(async (query: unknown, values?: unknown) => {
		const text =
			`${JSON.stringify(query ?? '')} ${JSON.stringify(values ?? [])}`.toLowerCase();
		// Direct store `execute(sql, params)` writes return a header object;
		// Drizzle writes ignore the result, so either shape is fine there.
		const writeResult =
			typeof query === 'string'
				? [{ affectedRows: 1 }]
				: [[{ affectedRows: 1 }]];
		if (text.includes('insert into employee_salary_payroll_use')) {
			return writeResult;
		}
		if (text.includes('insert into payroll_slip_provenance')) {
			return writeResult;
		}
		if (text.includes('from payroll_slips')) {
			return [[slipRow]];
		}
		if (text.includes('employee_salary_timelines')) {
			if (text.includes('update employee_salary_timelines')) {
				return writeResult;
			}
			if (text.includes('insert into employee_salary_timelines')) {
				return writeResult;
			}
			return [
				options.timelineVersion === null
					? []
					: [{ employee_id: 42, version: options.timelineVersion }],
			];
		}
		if (text.includes('from employees')) {
			return [
				[
					{
						id: 42,
						joining_date: null,
						hire_date: null,
						isDelete: 0,
					},
				],
			];
		}
		if (text.includes('from payroll_slip_provenance')) {
			return text.includes('for update') ? [[]] : [[storedRow(payload)]];
		}
		if (text.includes('from employee_salary_payroll_use')) {
			if (text.includes('select 1')) return [[]];
			return [options.useExists ? [{ id: 77 }] : []];
		}
		return [[]];
	});
}

describe('recordPayrollSlipProvenance', () => {
	it('records provenance and durable use in the caller transaction', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		mockRecorderDb({ ...payload }, { useExists: false, timelineVersion: 3 });

		const stored = await recordPayrollSlipProvenance(
			connection,
			monthlyInput()
		);

		expect(stored?.slipId).toBe(501);
		expect(stored?.agreement).toEqual({
			agreementId: 11,
			agreementVersion: 3,
		});
		expect(stored?.payload.totals.grossPay).toBe('1052.38');
		const text = allCallText();
		expect(text).toContain('payroll_slip_provenance');
		expect(text).toContain('employee_salary_payroll_use');
		expect(text).toContain('payroll_agreements');
		expect(text).toContain('agreement_version');
		// A newly recorded use row advances the legacy timeline version once,
		// under the Employee lock already held in this transaction (#501).
		expect(text).toContain('UPDATE employee_salary_timelines');
		expect(text).not.toContain('UPDATE payroll_slips');
		expect(text).not.toContain('INSERT INTO payroll_slips');
		expect(text).not.toContain('employee_salary_profile');
	});

	it('creates timeline version 1 when a new use row is recorded for an Employee with no timeline row', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		mockRecorderDb({ ...payload }, { useExists: false, timelineVersion: null });

		const stored = await recordPayrollSlipProvenance(
			connection,
			monthlyInput()
		);

		expect(stored?.id).toBe(9001);
		expect(allCallText()).toContain('INSERT INTO employee_salary_timelines');
	});

	it('skips the use ledger insert and timeline advance when durable use already exists', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		mockRecorderDb({ ...payload }, { useExists: true, timelineVersion: 3 });

		const stored = await recordPayrollSlipProvenance(
			connection,
			monthlyInput()
		);

		expect(stored?.id).toBe(9001);
		const text = allCallText();
		expect(text).not.toContain('INSERT INTO employee_salary_payroll_use');
		expect(text).not.toContain('UPDATE employee_salary_timelines');
		expect(text).not.toContain('INSERT INTO employee_salary_timelines');
	});

	it('rejects a slip whose legacy totals disagree with the calculation', async () => {
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[{ ...slipRow, total_earnings: '9999.00' }]]);

		await expect(
			recordPayrollSlipProvenance(connection, monthlyInput())
		).rejects.toThrowError(expect.objectContaining({ code: 'slip_mismatch' }));
		expect(mocks.execute).toHaveBeenCalledTimes(2);
	});

	it('rejects a missing slip', async () => {
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[]]);

		await expect(
			recordPayrollSlipProvenance(connection, monthlyInput())
		).rejects.toThrowError(expect.objectContaining({ code: 'slip_not_found' }));
	});

	it('rejects a second provenance row for the same slip', async () => {
		mocks.execute
			.mockResolvedValueOnce([[{ id: 42 }]])
			.mockResolvedValueOnce([[slipRow]])
			.mockResolvedValueOnce([[{ id: 9001 }]]);

		await expect(
			recordPayrollSlipProvenance(connection, monthlyInput())
		).rejects.toThrowError(
			expect.objectContaining({ code: 'duplicate_provenance' })
		);
		expect(mocks.execute).toHaveBeenCalledTimes(3);
	});
});

describe('read Payroll Slip provenance', () => {
	it('returns null for a historical slip with no provenance row', async () => {
		mocks.execute.mockResolvedValueOnce([[]]);

		await expect(
			readPayrollSlipProvenanceBySlipId(connection, 501)
		).resolves.toBeNull();
	});

	it('parses stored JSON text and rejects an unsupported version', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		mocks.execute.mockResolvedValueOnce([[storedRow(JSON.stringify(payload))]]);

		const stored = await readPayrollSlipProvenanceBySlipId(connection, 501);
		expect(stored?.payload.settings.rounding).toBe('commercial');
		expect(stored?.month).toBe('2026-02-01');

		mocks.execute.mockResolvedValueOnce([
			[storedRow({ ...payload, schemaVersion: 2 })],
		]);
		await expect(
			readPayrollSlipProvenanceBySlipId(connection, 501)
		).rejects.toThrowError(
			expect.objectContaining({ code: 'unsupported_version' })
		);
	});

	it('decodes a pre-field payload without a company key', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		delete payload.companyKey;
		mocks.execute.mockResolvedValueOnce([[storedRow(payload)]]);

		const stored = await readPayrollSlipProvenanceBySlipId(connection, 501);
		expect(stored?.payload.companyKey).toBeUndefined();
		expect(stored?.payload.month).toBe('2026-02');
	});

	it('reads by employee and month and returns an empty list when none', async () => {
		const payload = buildPayrollSlipProvenancePayload(monthlyInput());
		mocks.execute.mockResolvedValueOnce([[storedRow({ ...payload })]]);

		const rows = await readPayrollSlipProvenanceForEmployeeMonth(connection, {
			employeeId: 42,
			month: '2026-02',
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.slipId).toBe(501);

		mocks.execute.mockResolvedValueOnce([[]]);
		await expect(
			readPayrollSlipProvenanceForEmployeeMonth(connection, {
				employeeId: 42,
				month: '2026-02',
			})
		).resolves.toEqual([]);
	});

	it('exposes a named error type for callers', () => {
		const error = new PayrollSlipProvenanceError('invalid_input', 'example');
		expect(error).toBeInstanceOf(Error);
		expect(error.code).toBe('invalid_input');
	});
});
