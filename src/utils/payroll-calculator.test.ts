import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock database module before importing payroll-calculator
vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn(),
	withTransaction: vi.fn(),
}));
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: vi.fn(),
	loadFrozenPayrollRunRoster: vi.fn(),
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
vi.mock('@/lib/salary-profile-store', () => ({
	lockSalaryEmployees: vi.fn(),
	recordSalaryAgreementUse: vi.fn(),
}));
vi.mock('@/server/payroll/generation-wiring', () => ({
	resolvePayrollGenerationActivation: vi.fn(),
	payrollGenerationPeriodStart: (month: unknown) => {
		const text = String(month).slice(0, 10);
		return /^\d{4}-\d{2}$/.test(text) ? `${text}-01` : text;
	},
	generateActivatedMonthlyPayroll: vi.fn(),
	generateActivatedPayrollBatch: vi.fn(),
	generateActivatedPayrollSlip: vi.fn(),
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	loadLatestTimesheetSubmission: vi.fn(),
	loadMonthTimesheetSubmissions: vi.fn(),
}));

// Static imports after mock
import { dbConnect, withTransaction } from '@/utils/database';
import {
	generateActivatedMonthlyPayroll,
	generateActivatedPayrollBatch,
	generateActivatedPayrollSlip,
	resolvePayrollGenerationActivation,
} from '@/server/payroll/generation-wiring';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	loadLatestTimesheetSubmission,
	loadMonthTimesheetSubmissions,
} from '@/server/timesheet-submission/store';
import {
	lockSalaryEmployees,
	recordSalaryAgreementUse,
} from '@/lib/salary-profile-store';
import {
	PayrollGenerationError,
	calculateEmployeePayroll,
	computePayroll,
	generateMonthlyPayroll,
	generatePayrollSlip,
	generatePayrollSlipsBatch,
	getEffectivePayrollSchedule,
	payrollGenerationRefusal,
} from '@/utils/payroll-calculator';
import PAYROLL_CONFIG from '@/utils/payroll-config';

/**
 * Every generation write path takes the shared Employee mutex before reading
 * terms. Default stubs keep unrelated generation tests focused: all requested
 * ids exist and use evidence records successfully unless a test overrides it.
 */
const stubEmployeeLocks = () => {
	vi.mocked(lockSalaryEmployees).mockImplementation(
		async (_db, employeeIds) => ({
			locks: employeeIds.map((employee_id) => ({
				employee_id,
				timeline_version: 0,
				timeline_exists: false,
				joining_date: null,
				hire_date: null,
				is_delete: false,
			})),
			missing_employee_ids: [],
		})
	);
};
const stubRecordedUse = () => {
	vi.mocked(recordSalaryAgreementUse).mockResolvedValue({
		recorded: true,
		ambiguous_prior: false,
		timeline_version: 1,
	});
};
stubEmployeeLocks();
stubRecordedUse();
// Every pre-existing generation test exercises the legacy path: the
// activation gate defaults to missing (PAYROLL_FRAPPE_START_MONTH unset).
vi.mocked(resolvePayrollGenerationActivation).mockResolvedValue({
	kind: 'missing',
} as never);

// A month with no hourly members never reads the submission store; these
// defaults keep that true for the legacy/monthly suites.
beforeEach(() => {
	vi.mocked(loadLatestTimesheetSubmission).mockReset();
	vi.mocked(loadMonthTimesheetSubmissions).mockReset();
	vi.mocked(loadLatestTimesheetSubmission).mockResolvedValue(null);
	vi.mocked(loadMonthTimesheetSubmissions).mockResolvedValue([]);
});

/** Default attendance record matching the expected shape. */
function defaultAttendance(overrides = {}) {
	return {
		standardWorkingDays: 26,
		daysPresent: 26,
		daysAbsent: 0,
		daysLeave: 0,
		weeklyOff: 4,
		holidays: 0,
		halfDays: 0,
		payableDays: 26,
		lopDays: 0,
		totalOvertimeHours: 0,
		hasAttendanceData: true,
		...overrides,
	};
}

/** Minimal salary profile for a given gross, no deductions, no saved breakdown. */
function makeProfile(gross: number, overrides: Record<string, unknown> = {}) {
	return {
		gross_salary: gross,
		other_allowances: 0,
		pf_applicable: 0,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		retention_applicable: 0,
		bonus_applicable: 0,
		monthly_bonus: 0,
		incentive_applicable: 0,
		insurance_applicable: 0,
		// No saved breakdown — falls back to percentage calc
		basic: null,
		da: null,
		hra: null,
		conveyance: null,
		call_allowance: null,
		bonus: null,
		incentive: null,
		mlwf: null,
		retention: null,
		insurance: null,
		mlwf_employer: null,
		pl_total: 21,
		pl_used: 0,
		pl_balance: 21,
		...overrides,
	};
}

describe('computePayroll', () => {
	it('produces exact integer outputs for R30,000 gross with no deductions', () => {
		const gross = 30_000;
		const profile = makeProfile(gross);
		const daAmount = 0;
		const attendance = defaultAttendance();

		const result = computePayroll(
			'EMP001',
			'2026-01-01',
			profile,
			daAmount,
			attendance,
			false
		);

		// Salary heads: BASIC_DA=60%, HRA=20%, CONVEYANCE=10%, CALL_ALLOWANCE=10%
		// basic+da = 18000, da=0 → basic=18000
		expect(result.basic).toBe(18_000);
		expect(result.da).toBe(0);
		expect(result.hra).toBe(6_000);
		expect(result.conveyance).toBe(3_000);
		expect(result.call_allowance).toBe(3_000);

		// total_earnings = basic + da + hra + conveyance + call_allowance + others(0)
		expect(result.total_earnings).toBe(30_000);

		// All deductions disabled
		expect(result.pf_employee).toBe(0);
		expect(result.esic_employee).toBe(0);
		expect(result.pt).toBe(0);
		expect(result.mlwf).toBe(0);
		expect(result.retention).toBe(0);
		expect(result.total_deductions).toBe(0);

		// Net pay
		expect(result.net_pay).toBe(30_000);

		// Cross-check invariant: earnings - deductions === net_pay
		expect(result.total_earnings - result.total_deductions).toBe(
			result.net_pay
		);

		// Gratuity is always calculated (4.81% of basic)
		// basic=18000, gratuity=18000*4.81/100=865.8→866
		expect(result.gratuity).toBe(866);
		expect(result.total_employer_contributions).toBe(866);
		expect(result.employer_cost).toBe(30_866);
	});

	it('pays the logged hours at the CTC rate and drops the attendance OT premium', () => {
		const profile = makeProfile(30_000, { employer_cost: 30_000 });
		const daAmount = 0;
		const attendance = defaultAttendance({
			totalOvertimeHours: 8,
			loggedHours: 104,
		});

		const result = computePayroll(
			'EMP001',
			'2026-01-01',
			profile,
			daAmount,
			attendance,
			false
		);

		// rate = 30000 / (26 × 8) = 144.23; 104h logged → 15000 for the month.
		expect(result.basis_hours).toBe(208);
		expect(result.hourly_rate).toBe(144.23);
		expect(result.logged_hours).toBe(104);
		expect(result.gross).toBe(15_000);
		expect(result.ot_rate).toBe(0);
		expect(result.total_earnings).toBe(15_000);
		expect(result.net_pay).toBe(15_000);
	});

	it('uses saved profile values when available', () => {
		const profile = makeProfile(30_000, {
			basic: 15_000,
			da: 3_000,
			hra: 5_000,
			conveyance: 2_000,
			call_allowance: 2_000,
			bonus: 500,
			incentive: 1_000,
			monthly_bonus: 1,
			incentive_applicable: 1,
		});
		const daAmount = 0;
		const attendance = defaultAttendance();

		const result = computePayroll(
			'EMP001',
			'2026-01-01',
			profile,
			daAmount,
			attendance,
			true
		);

		expect(result.basic).toBe(15_000);
		expect(result.da).toBe(3_000);
		expect(result.hra).toBe(5_000);
		expect(result.conveyance).toBe(2_000);
		expect(result.call_allowance).toBe(2_000);
		expect(result.bonus).toBe(500);
		expect(result.incentive).toBe(1_000);
	});

	it('calculates gratuity on full basic when no saved basic', () => {
		const gross = 50_000;
		const profile = makeProfile(gross);
		const daAmount = 0;
		const attendance = defaultAttendance();

		const result = computePayroll(
			'EMP001',
			'2026-01-01',
			profile,
			daAmount,
			attendance,
			false
		);

		// fullBasic = 60% of 50000 - daAmount = 30000
		// gratuity = 4.81% of 30000 = 1443
		expect(result.gratuity).toBe(1_443);
		expect(result.basic).toBe(30_000);
	});
});

/** Minimal db stub whose execute routes by SQL so call order never matters. */
function scheduleDb(
	canonicalRows: Record<string, unknown>[],
	legacyRows: Record<string, unknown>[] = []
) {
	const executed: string[] = [];
	return {
		executed,
		execute: vi.fn(async (sql: string) => {
			executed.push(sql);
			if (sql.includes('FROM payroll_schedules'))
				return [canonicalRows, undefined];
			if (sql.includes('FROM da_schedule')) return [legacyRows, undefined];
			return [[], undefined];
		}),
		release: vi.fn(),
	};
}

describe('getEffectivePayrollSchedule DA resolution (canonical Component Rates only)', () => {
	beforeEach(() => {
		vi.mocked(dbConnect).mockReset();
	});

	it('resolves DA from a payroll_schedules Component Rate row', async () => {
		const db = scheduleDb([
			{
				component_type: 'da',
				value_type: 'fixed',
				value: 2500,
				min_salary: null,
				max_salary: null,
				id: 7,
			},
		]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);

		const { components } = await getEffectivePayrollSchedule('2026-06-01');

		expect(components.da).toMatchObject({ value_type: 'fixed', value: 2500 });
	});

	it('never queries the legacy da_schedule table', async () => {
		// Canonical table has other components but no DA row — the case where the
		// legacy fallback used to fire.
		const db = scheduleDb([
			{
				component_type: 'pt',
				value_type: 'fixed',
				value: 200,
				min_salary: null,
				max_salary: null,
				id: 1,
			},
		]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);

		const { components } = await getEffectivePayrollSchedule('2026-06-01');

		expect(db.executed.some((sql) => sql.includes('da_schedule'))).toBe(false);
	});

	it('falls back to the frozen config default when no Component Rate DA row exists', async () => {
		const db = scheduleDb([]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);

		const { components } = await getEffectivePayrollSchedule('2026-06-01');

		expect(components.da).toEqual({
			value_type: 'fixed',
			value: PAYROLL_CONFIG.DA_FIXED_AMOUNT,
		});
		expect(db.executed.some((sql) => sql.includes('da_schedule'))).toBe(false);
	});
});

describe('calculateEmployeePayroll — hours-based pay', () => {
	beforeEach(() => {
		vi.mocked(dbConnect).mockReset();
		vi.mocked(loadPayrollRunRoster).mockReset();
	});

	/** DB stub routing by SQL so call order never matters. */
	function payrollDb() {
		return {
			executed: [] as string[],
			execute: vi.fn(async (sql: string) => {
				if (sql.includes('FROM logged_activity_assignments')) {
					return [
						[
							{
								employee_id: null,
								user_employee_id: 7,
								user_email: null,
								user_username: null,
								daily_entries: JSON.stringify([
									{ date: '2026-06-01', hours: 8 },
									{ date: '2026-06-15', hours: 4 },
									// Another month's entry never counts.
									{ date: '2026-05-30', hours: 8 },
								]),
							},
							{
								// Nothing links this row to a pay agreement — dropped.
								employee_id: null,
								user_employee_id: null,
								user_email: 'ghost@example.com',
								user_username: null,
								daily_entries: JSON.stringify([
									{ date: '2026-06-02', hours: 8 },
								]),
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
			release: vi.fn(),
		};
	}

	it('prices the month from the logged assignment hours and the roster profile', async () => {
		const db = payrollDb();
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-06-01',
			members: [
				{
					employee_id: 7,
					employee_code: 'EMP007',
					name: 'Asha Rao',
					employee_type: 'Payroll',
					employment_start: '2026-01-01',
					employment_end: null,
					profile_date: '2026-06-01',
					salary_profile: {
						...makeProfile(20_000),
						employer_cost: 26_000,
					},
					profile_source: 'employee_salary_profile',
					profile_id: 3,
					salary_type: 'monthly',
					issue: null,
				},
			],
			excluded: [],
		} as never);

		const payroll = await calculateEmployeePayroll(7, '2026-06-01');

		// June 2026 has 26 working days (Sundays excluded) → 208 payable hours.
		expect(payroll?.basis_hours).toBe(208);
		expect(payroll?.ctc_used).toBe(26_000);
		expect(payroll?.hourly_rate).toBe(125);
		expect(payroll?.logged_hours).toBe(12);
		expect(payroll?.gross).toBe(1_500);
		expect(payroll?.total_earnings).toBe(1_500);
	});

	it('returns null for an employee the roster does not cover', async () => {
		const db = payrollDb();
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-06-01',
			members: [],
			excluded: [],
		} as never);

		expect(await calculateEmployeePayroll(7, '2026-06-01')).toBeNull();
	});
});

describe('payrollGenerationRefusal — one eligibility rule for every generation path', () => {
	const member = (overrides: Record<string, unknown> = {}) => ({
		employee_id: 7,
		employee_code: 'EMP007',
		name: 'Asha Rao',
		employee_type: 'Payroll',
		employment_start: '2026-01-01',
		employment_end: null,
		profile_date: '2026-08-01',
		salary_profile: makeProfile(30_000),
		profile_source: 'employee_salary_profile',
		profile_id: 3,
		salary_type: 'monthly',
		issue: null,
		...overrides,
	});

	it('allows an eligible member', () => {
		expect(payrollGenerationRefusal(member(), 7, '2026-08-01')).toBeNull();
	});

	it('refuses an employee the roster does not contain', () => {
		const refusal = payrollGenerationRefusal(null, 99, '2026-08-01');
		expect(refusal).toBeInstanceOf(PayrollGenerationError);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'payroll_member_not_found',
			employeeId: 99,
		});
	});

	it('refuses an employment-date review with the named reason', () => {
		const refusal = payrollGenerationRefusal(
			member({ issue: 'employment_dates_missing' }),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'payroll_employment_review',
			reviewReason: 'employment_dates_missing',
		});
		expect(refusal?.message).toMatch(/employment dates are missing/);
	});

	it('refuses a member without a Salary Profile', () => {
		const refusal = payrollGenerationRefusal(
			member({ salary_profile: null }),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 400,
			code: 'payroll_profile_missing',
		});
		expect(refusal?.message).toContain('No active salary profile');
	});

	it('refuses overlapping covering agreements as ambiguous, naming the competitors', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: null,
				profile_source: null,
				profile_id: null,
				salary_type: null,
				salary_issue: 'salary_profile_ambiguous',
				salary_conflict_ids: [3, 5],
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'payroll_salary_ambiguous',
			reviewReason: 'salary_profile_ambiguous',
		});
		expect(refusal?.message).toMatch(/overlapping Salary Profiles/i);
		expect(refusal?.message).toContain('3, 5');
	});

	it('refuses an agreement with no CTC instead of pricing it as zero', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: makeProfile(0, {
					gross_salary: null,
					employer_cost: null,
				}),
				salary_issue: 'salary_ctc_missing',
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'payroll_ctc_missing',
			reviewReason: 'salary_ctc_missing',
		});
		expect(refusal?.message).toMatch(/no monthly CTC/i);
	});

	it('refuses a present-but-invalid CTC separately from missing', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: { employer_cost: -1 },
				salary_issue: 'salary_ctc_invalid',
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'payroll_ctc_invalid',
			reviewReason: 'salary_ctc_invalid',
		});
		expect(refusal?.message).toMatch(/CTC is invalid/i);
	});

	it('allows an explicitly zero canonical CTC', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: { employer_cost: 0 },
				salary_issue: null,
				salary_ctc_source: 'employer_cost',
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toBeNull();
	});
});

describe('payroll generation — the shared roster is the only population', () => {
	beforeEach(() => {
		vi.mocked(dbConnect).mockReset();
		vi.mocked(withTransaction).mockReset();
		vi.mocked(loadPayrollRunRoster).mockReset();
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
		salary_profile: makeProfile(30_000),
		profile_source: 'employee_salary_profile',
		profile_id: employeeId,
		salary_type: 'monthly',
		issue: null,
		...overrides,
	});

	/** One connection for the insert writes and for the holiday read. */
	function generationDb(existingSlipIds: number[] = []) {
		const inserted: unknown[][] = [];
		const db = {
			execute: vi.fn(async (sql: string, params: unknown[] = []) => {
				const text = String(sql);
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push(params);
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				if (text.includes('FROM payroll_slips')) {
					return [
						existingSlipIds.map((employee_id) => ({ employee_id })),
						undefined,
					];
				}
				if (text.includes('FROM payroll_schedules')) {
					return [[], undefined];
				}
				return [[], undefined];
			}),
			query: vi.fn(async (sql: unknown, params: unknown[]) => {
				const text =
					typeof sql === 'string'
						? sql
						: String((sql as { sql?: unknown })?.sql ?? '');
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push(params);
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				return [[], undefined];
			}),
			release: vi.fn(),
		};
		return { db, inserted };
	}

	it('generates for an eligible leaver and skips an employee who already has a slip', async () => {
		const { db, inserted } = generationDb([11]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(11),
				// Inactive leaver with a mid-month exit: still employed this month.
				member(12, {
					employment_end: '2026-08-15',
					employee_type: 'Contract',
					salary_type: 'contract',
				}),
				// Payroll/Contract candidates with gaps never generate; Finalize names them.
				member(13, { salary_profile: null }),
				member(14, {
					employment_start: null,
					issue: 'employment_dates_missing',
				}),
			],
			excluded: [],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			null,
			false,
			null,
			{ db: db as never }
		);

		expect(results).toMatchObject({
			total: 2,
			success: 1,
			failed: 0,
			skipped: 1,
		});
		expect(inserted).toHaveLength(1);
		// SLIP_INSERT_COLUMNS: month first, employee_id second.
		expect(inserted[0][1]).toBe(12);
	});

	it('records the priced agreement, employment and attendance evidence on the draft', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: makeProfile(30_000, {
						effective_from: '2026-01-01',
						pay_basis: 'monthly',
						agreed_monthly_gross: 30_000,
					}),
				}),
			],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		// `priced_from` is the last SLIP_INSERT_COLUMNS binding.
		const priced = JSON.parse(String(inserted[0][inserted[0].length - 1]));
		expect(priced).toMatchObject({
			version: 1,
			pay_basis: 'monthly',
			salary: {
				agreement_id: 7,
				agreement_source: 'employee_salary_profile',
				effective_from: '2026-01-01',
				pay_basis: 'monthly',
				agreed_monthly_gross: '30000.00',
			},
			employment: { start: '2026-01-01', end: null },
			timesheet: null,
			attendance: {
				unpaid_leave: [],
				holiday_dates: [],
			},
		});
		expect(priced.proration).toMatchObject({
			month_working_days: expect.any(String),
			paid_working_days: expect.any(String),
		});
	});

	it('refuses a directly requested employee the roster does not cover', async () => {
		const { db, inserted } = generationDb([]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(11)],
			excluded: [
				{
					employee_id: 99,
					employee_code: 'EMP099',
					name: 'Off Roster',
					reason: 'not_employed',
				},
			],
		} as never);

		const results = await generatePayrollSlipsBatch(
			[11, 99],
			'2026-08-01',
			false,
			null,
			{ db: db as never }
		);

		expect(results.success).toBe(1);
		expect(results.failed).toBe(1);
		expect(results.errors[0]).toMatchObject({
			employee_id: 99,
			reason: 'payroll_member_not_found',
		});
		expect(inserted).toHaveLength(1);
		expect(inserted[0][1]).toBe(11);
	});

	it('refuses a single slip for an employee the roster does not cover', async () => {
		const { db, inserted } = generationDb([]);
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [],
			excluded: [],
		} as never);

		await expect(
			generatePayrollSlip(99, '2026-08-01', { db: db as never })
		).rejects.toMatchObject({
			code: 'payroll_member_not_found',
			status: 422,
		});
		expect(inserted).toHaveLength(0);
	});

	it('allows a processing run to generate only missing drafts when called without a caller transaction', async () => {
		const inserted: unknown[][] = [];
		const db = {
			execute: vi.fn(async (sql: string, params: unknown[] = []) => {
				const text = String(sql);
				if (text.includes('FROM payroll_runs')) {
					return [
						[
							{
								id: 7,
								month: 8,
								year: 2026,
								run_number: 1,
								status: 'processing',
							},
						],
						undefined,
					];
				}
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push(params);
					return [{ insertId: 1, affectedRows: 1 }, undefined];
				}
				return [[], undefined];
			}),
			query: vi.fn(async (sql: unknown, params: unknown[] = []) => {
				const text =
					typeof sql === 'string'
						? sql
						: String((sql as { sql?: unknown })?.sql ?? '');
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push(params);
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				return [[], undefined];
			}),
			release: vi.fn(),
		};
		vi.mocked(withTransaction).mockImplementation(async (fn) =>
			fn(db as never)
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(11)],
			excluded: [],
		} as never);

		const results = await generateMonthlyPayroll('2026-08-01');

		expect(results).toMatchObject({ success: 1, skipped: 0 });
		expect(inserted).toHaveLength(1);
		// The run row was locked before the generator read the roster.
		const statements = db.execute.mock.calls.map(([sql]) => String(sql));
		expect(statements[0]).toContain('FOR UPDATE');
		expect(
			statements.some((sql) => sql.includes('INSERT INTO payroll_runs'))
		).toBe(false);
	});

	it('takes the run row lock when called without a caller transaction', async () => {
		const db = {
			execute: vi.fn(async (sql: string) =>
				String(sql).includes('FROM payroll_runs')
					? [
							[
								{
									id: 7,
									month: 8,
									year: 2026,
									run_number: 1,
									status: 'finalized',
								},
							],
							undefined,
						]
					: [[], undefined]
			),
			query: vi.fn(),
			release: vi.fn(),
		};
		vi.mocked(withTransaction).mockImplementation(async (fn) =>
			fn(db as never)
		);

		await expect(generateMonthlyPayroll('2026-08-01')).rejects.toMatchObject({
			code: 'payroll_run_locked',
			status: 409,
		});
		expect(db.query).not.toHaveBeenCalled();
	});
});

describe('payroll generation — locked terms, recorded provenance and durable use (issue #438)', () => {
	beforeEach(() => {
		vi.mocked(dbConnect).mockReset();
		vi.mocked(withTransaction).mockReset();
		vi.mocked(loadPayrollRunRoster).mockReset();
		vi.mocked(lockSalaryEmployees).mockReset();
		vi.mocked(recordSalaryAgreementUse).mockReset();
		stubEmployeeLocks();
		stubRecordedUse();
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

	/** One connection for the slip writes, holiday reads and existing-slip check. */
	function generationDb(
		existingSlipIds: number[] = [],
		attendanceRows: unknown[] = []
	) {
		const inserted: Array<{ sql: string; params: unknown[] }> = [];
		const db = {
			execute: vi.fn(async (sql: string, params: unknown[] = []) => {
				const text = String(sql);
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push({ sql: text, params });
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				if (text.includes('FROM payroll_slips')) {
					return [
						existingSlipIds.map((employee_id) => ({
							id: employee_id + 100,
							employee_id,
						})),
						undefined,
					];
				}
				if (text.includes('FROM employee_attendance')) {
					return [attendanceRows, undefined];
				}
				if (text.includes('FROM payroll_schedules')) return [[], undefined];
				return [[], undefined];
			}),
			query: vi.fn(async (sql: unknown, params: unknown[] = []) => {
				const text =
					typeof sql === 'string'
						? sql
						: String((sql as { sql?: unknown })?.sql ?? '');
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push({ sql: text, params });
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				return [[], undefined];
			}),
			release: vi.fn(),
		};
		return { db, inserted };
	}

	/** Map one generated slip's parameter list back to its column names. */
	function slipValues(insert: { sql: string; params: unknown[] }) {
		const match = /INSERT INTO payroll_slips \(([\s\S]*?)\)\s*VALUES/.exec(
			insert.sql
		);
		if (!match) throw new Error('not a slip insert');
		const columns = match[1].split(',').map((column) => column.trim());
		return Object.fromEntries(
			columns.map((column, index) => [column, insert.params[index]])
		);
	}

	it('locks the Employee, records the exact agreement on the slip and durable use in the same transaction', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', {
			db: db as never,
			payrollRunId: 42,
			actorId: 9,
		});

		// Current terms are re-read under the sorted Employee lock, not the run
		// row's snapshot.
		expect(loadPayrollRunRoster).toHaveBeenCalledWith(db, '2026-08-01', {
			employeeIds: [7],
			forUpdate: true,
		});
		// The Employee mutex is taken before the agreement terms are re-read.
		expect(
			vi.mocked(lockSalaryEmployees).mock.invocationCallOrder[0]
		).toBeLessThan(vi.mocked(loadPayrollRunRoster).mock.invocationCallOrder[0]);
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			month: '2026-08-01',
			employee_id: 7,
			salary_profile_id: 7,
			salary_profile_source: 'employee_salary_profile',
			salary_type: 'monthly',
		});
		// Source-qualified agreement/month use on the caller's transaction, so
		// the insert and the protection commit or roll back together.
		expect(recordSalaryAgreementUse).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				employeeId: 7,
				agreementId: 7,
				agreementSource: 'employee_salary_profile',
				month: '2026-08-01',
				evidence: 'payroll_generation',
				evidenceContext: { payroll_run_id: 42 },
				actorId: 9,
			})
		);
	});

	it('prices an agreed monthly agreement from its gross and records the proration evidence', async () => {
		const { db, inserted } = generationDb(
			[],
			[
				// August 2026 has 24 HR working days (five Sundays and the 2nd/4th
				// Saturdays); from the 17th the employee has 12. This confirmed
				// unpaid half day leaves 11.5.
				{
					employee_id: 7,
					status: 'UL',
					leave_days: '0.50',
					attendance_date: '2026-08-19',
				},
				{
					employee_id: 7,
					status: 'P',
					leave_days: null,
					attendance_date: '2026-08-20',
				},
			]
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					employment_start: '2026-08-17',
					salary_profile: {
						...makeProfile(0),
						pay_basis: 'monthly',
						agreed_monthly_gross: 40_000,
					},
				}),
			],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			pay_basis: 'monthly',
			agreed_monthly_gross: 40_000,
			month_working_days: 24,
			employment_working_days: 12,
			unpaid_leave_days: 0.5,
			paid_working_days: 11.5,
			gross: 19_166.67,
			// No Project hours are needed for a monthly agreement.
			ctc_used: 0,
			basis_hours: 0,
			hourly_rate: 0,
			logged_hours: 0,
		});
	});

	it('prorates the batch and all-employee paths through the same monthly calculation', async () => {
		const { db, inserted } = generationDb(
			[],
			[
				{
					employee_id: 8,
					status: 'HD',
					leave_days: '0.50',
					attendance_date: '2026-08-24',
				},
			]
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(8, {
					employment_start: '2026-08-01',
					employment_end: '2026-08-31',
					salary_profile: {
						...makeProfile(0),
						pay_basis: 'monthly',
						agreed_monthly_gross: 26_000,
					},
				}),
			],
			excluded: [],
		} as never);

		await generatePayrollSlipsBatch([8], '2026-08-01', false, null, {
			db: db as never,
		});

		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			pay_basis: 'monthly',
			agreed_monthly_gross: 26_000,
			month_working_days: 24,
			employment_working_days: 24,
			unpaid_leave_days: 0.5,
			paid_working_days: 23.5,
			gross: 25_458.33,
		});
	});

	it('prices an hourly agreement from the submitted Timesheet and records its version on the draft', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: {
						...makeProfile(0),
						// CTC and live logged hours are never the hourly price.
						employer_cost: 26_000,
						pay_basis: 'hourly',
						agreed_hourly_wage: 300,
					},
				}),
			],
			excluded: [],
		} as never);
		vi.mocked(loadLatestTimesheetSubmission).mockResolvedValue({
			id: 51,
			employee_id: 7,
			month: '2026-08-01',
			version: 2,
			status: 'submitted',
			payable_hours: '104.3333',
			evidence: null,
			submitted_by: 3,
			submitted_at: '2026-09-01 04:00:00',
			payroll_slip_id: null,
			payrolled_at: null,
		});

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(loadLatestTimesheetSubmission).toHaveBeenCalledWith(7, '2026-08', {
			db,
		});
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			pay_basis: 'hourly',
			agreed_hourly_wage: 300,
			payable_hours: '104.3333',
			timesheet_submission_id: 51,
			timesheet_submission_version: 2,
			gross: 31_299.99,
			total_earnings: 31_299.99,
			ctc_used: 0,
			basis_hours: 0,
			hourly_rate: 0,
			logged_hours: 0,
		});
	});

	it('creates a zero-wage hourly draft without a submitted Timesheet and consumes none', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: {
						...makeProfile(0),
						employer_cost: 26_000,
						pay_basis: 'hourly',
						agreed_hourly_wage: 300,
					},
				}),
			],
			excluded: [],
		} as never);
		vi.mocked(loadLatestTimesheetSubmission).mockResolvedValue(null);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			pay_basis: 'hourly',
			agreed_hourly_wage: 300,
			gross: 0,
			payable_hours: '0.0000',
			timesheet_submission_id: null,
			timesheet_submission_version: null,
		});
	});

	it('prices the batch path from the same submitted Timesheet the single path reads', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(8, {
					salary_profile: {
						...makeProfile(0),
						pay_basis: 'hourly',
						agreed_hourly_wage: 275.5,
					},
				}),
			],
			excluded: [],
		} as never);
		vi.mocked(loadMonthTimesheetSubmissions).mockResolvedValue([
			{
				id: 61,
				employee_id: 8,
				month: '2026-08-01',
				version: 1,
				status: 'submitted',
				payable_hours: '12.7500',
				evidence: null,
				submitted_by: 3,
				submitted_at: '2026-09-01 04:00:00',
				payroll_slip_id: null,
				payrolled_at: null,
			},
		] as never);

		await generatePayrollSlipsBatch([8], '2026-08-01', false, null, {
			db: db as never,
		});

		expect(loadMonthTimesheetSubmissions).toHaveBeenCalledWith('2026-08', {
			db,
		});
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			pay_basis: 'hourly',
			agreed_hourly_wage: 275.5,
			payable_hours: '12.7500',
			timesheet_submission_id: 61,
			timesheet_submission_version: 1,
			gross: 3_512.63,
		});
	});

	it('refuses an hourly Employee whose current Timesheet is already payrolled', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: {
						...makeProfile(0),
						pay_basis: 'hourly',
						agreed_hourly_wage: 300,
					},
				}),
			],
			excluded: [],
		} as never);
		const payrolled = {
			id: 51,
			employee_id: 7,
			month: '2026-08-01',
			version: 2,
			status: 'payrolled' as const,
			payable_hours: '104.3333',
			evidence: null,
			submitted_by: 3,
			submitted_at: '2026-09-01 04:00:00',
			payroll_slip_id: 88,
			payrolled_at: '2026-09-02 04:00:00',
		};
		vi.mocked(loadLatestTimesheetSubmission).mockResolvedValue(payrolled);
		vi.mocked(loadMonthTimesheetSubmissions).mockResolvedValue([payrolled]);

		await expect(
			generatePayrollSlip(7, '2026-08-01', { db: db as never })
		).rejects.toMatchObject({
			code: 'payroll_timesheet_payrolled',
			status: 422,
		});
		expect(inserted).toHaveLength(0);

		const results = await generatePayrollSlipsBatch(
			[7],
			'2026-08-01',
			false,
			null,
			{
				db: db as never,
			}
		);
		expect(results.failed).toBe(1);
		expect(results.errors[0]).toMatchObject({
			employee_id: 7,
			reason: 'payroll_timesheet_payrolled',
		});
		expect(inserted).toHaveLength(0);
	});

	it('records application leave fractions on the slip without double-counting an unpaid HD half', async () => {
		const { db, inserted } = generationDb(
			[],
			[
				{ employee_id: 7, status: 'CL', leave_days: '0.50' },
				{ employee_id: 7, status: 'PL', leave_days: '1.00' },
				{ employee_id: 7, status: 'UL', leave_days: '0.50' },
				// Application-backed unpaid half day: its .5 is LWP, not a second deduction.
				{ employee_id: 7, status: 'HD', leave_days: '0.50' },
				// Historical HD: null keeps the original half-day deduction.
				{ employee_id: 7, status: 'HD', leave_days: null },
			]
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		const slip = slipValues(inserted[0]);
		const standardDays = Number(slip.standard_working_days);
		// Paid CL .5 + PL 1 + the two HD present halves.
		expect(slip.days_present).toBe(2.5);
		expect(slip.days_leave).toBe(1.5);
		// UL .5 + the application HD .5; the historical HD is not LWP.
		expect(slip.days_absent).toBe(1);
		expect(slip.lop_days).toBe(1);
		// Days absent already deducts the application HD; only the historical HD
		// half is deducted through the half-day path, so neither counts twice.
		expect(slip.payable_days).toBeCloseTo(standardDays - 1.5);
	});

	it('records the same leave fractions from the batch attendance read', async () => {
		const { db, inserted } = generationDb(
			[],
			[
				{ employee_id: 8, status: 'SL', leave_days: '0.50' },
				{ employee_id: 8, status: 'LWP', leave_days: '1.00' },
				{ employee_id: 8, status: 'HD', leave_days: '0.50' },
			]
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(8)],
			excluded: [],
		} as never);

		await generatePayrollSlipsBatch([8], '2026-08-01', false, null, {
			db: db as never,
		});

		expect(inserted).toHaveLength(1);
		const slip = slipValues(inserted[0]);
		const standardDays = Number(slip.standard_working_days);
		expect(slip.days_present).toBe(1);
		expect(slip.days_leave).toBe(0.5);
		// LWP 1 + the application HD .5; the HD half is deducted once.
		expect(slip.days_absent).toBe(1.5);
		expect(slip.lop_days).toBe(1.5);
		expect(slip.payable_days).toBeCloseTo(standardDays - 1.5);
	});

	it('locks the candidate population before pricing an all-employee run and records use only for new slips', async () => {
		const { db, inserted } = generationDb([11]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(11), member(12)],
			excluded: [],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			null,
			false,
			null,
			{ db: db as never, payrollRunId: 42 }
		);

		expect(loadPayrollRunRoster).toHaveBeenCalledWith(db, '2026-08-01', {
			forUpdate: true,
		});
		expect(results).toMatchObject({ total: 2, success: 1, skipped: 1 });
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0])).toMatchObject({
			employee_id: 12,
			salary_profile_id: 12,
		});
		// The skipped existing slip is never repriced and never re-used.
		expect(recordSalaryAgreementUse).toHaveBeenCalledTimes(1);
		expect(recordSalaryAgreementUse).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				employeeId: 12,
				agreementId: 12,
				evidence: 'payroll_generation',
			})
		);
	});

	it('scopes a batch lock to the requested Employees and records each inserted agreement', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7), member(8)],
			excluded: [],
		} as never);

		await generatePayrollSlipsBatch([8, 7], '2026-08-01', false, null, {
			db: db as never,
		});

		expect(lockSalaryEmployees).toHaveBeenCalledWith(db, [7, 8]);
		expect(loadPayrollRunRoster).toHaveBeenCalledWith(db, '2026-08-01', {
			employeeIds: [7, 8],
			forUpdate: true,
		});
		expect(inserted.map((insert) => slipValues(insert).employee_id)).toEqual([
			7, 8,
		]);
		expect(
			vi
				.mocked(recordSalaryAgreementUse)
				.mock.calls.map(([, input]) => input.employeeId)
		).toEqual([7, 8]);
	});

	it('refuses a batch member with missing CTC with a distinct reason and writes nothing', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: { employer_cost: null, gross_salary: null },
					salary_issue: 'salary_ctc_missing',
					salary_ctc_source: 'none',
				}),
			],
			excluded: [],
		} as never);

		const results = await generatePayrollSlipsBatch(
			[7],
			'2026-08-01',
			false,
			null,
			{ db: db as never }
		);

		expect(results).toMatchObject({ success: 0, failed: 1 });
		expect(results.errors[0]).toMatchObject({
			employee_id: 7,
			reason: 'payroll_ctc_missing',
			review_reason: 'salary_ctc_missing',
		});
		expect(inserted).toHaveLength(0);
		expect(recordSalaryAgreementUse).not.toHaveBeenCalled();
	});

	it('prices an explicitly zero canonical CTC and marks it used', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: { employer_cost: 0 },
					salary_ctc_source: 'employer_cost',
				}),
			],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		expect(Number(slipValues(inserted[0]).ctc_used)).toBe(0);
		expect(recordSalaryAgreementUse).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				employeeId: 7,
				agreementId: 7,
				evidence: 'payroll_generation',
			})
		);
	});

	it('refuses a requested Employee who no longer exists instead of pricing nothing', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(lockSalaryEmployees).mockResolvedValueOnce({
			locks: [],
			missing_employee_ids: [99],
		});

		await expect(
			generatePayrollSlip(99, '2026-08-01', { db: db as never })
		).rejects.toMatchObject({
			code: 'payroll_member_not_found',
			status: 422,
		});
		expect(inserted).toHaveLength(0);
		expect(recordSalaryAgreementUse).not.toHaveBeenCalled();
	});

	it('skips an existing single Employee slip without pricing or marking new use', async () => {
		const { db, inserted } = generationDb([7]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await expect(
			generatePayrollSlip(7, '2026-08-01', { db: db as never })
		).rejects.toThrow(/already exists/i);
		expect(inserted).toHaveLength(0);
		expect(recordSalaryAgreementUse).not.toHaveBeenCalled();
	});

	it('propagates a failed use write so the same transaction rolls the slip back', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);
		vi.mocked(recordSalaryAgreementUse).mockRejectedValueOnce(
			new Error('use evidence write failed')
		);

		await expect(
			generatePayrollSlip(7, '2026-08-01', { db: db as never })
		).rejects.toThrow('use evidence write failed');
		// The insert ran first; the caller's transaction is what removes it.
		expect(inserted).toHaveLength(1);
	});

	it('never prices a roster member with missing CTC during an all-employee run', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7),
				member(8, {
					salary_profile: { employer_cost: null, gross_salary: null },
					salary_issue: 'salary_ctc_missing',
					salary_ctc_source: 'none',
				}),
			],
			excluded: [],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			null,
			false,
			null,
			{ db: db as never }
		);

		expect(results).toMatchObject({ total: 1, success: 1, failed: 0 });
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0]).employee_id).toBe(7);
		expect(recordSalaryAgreementUse).toHaveBeenCalledTimes(1);
		expect(recordSalaryAgreementUse).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ employeeId: 7 })
		);
	});

	it('aborts an all-employee run instead of committing slips without use evidence', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);
		vi.mocked(recordSalaryAgreementUse).mockRejectedValueOnce(
			new Error('use evidence write failed')
		);

		await expect(
			generateMonthlyPayroll('2026-08-01', null, false, null, {
				db: db as never,
			})
		).rejects.toThrow('use evidence write failed');
		expect(inserted).toHaveLength(1);
	});

	it('aborts a batch instead of committing a slip it could not protect', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);
		vi.mocked(recordSalaryAgreementUse).mockRejectedValueOnce(
			new Error('use evidence write failed')
		);

		await expect(
			generatePayrollSlipsBatch([7], '2026-08-01', false, null, {
				db: db as never,
			})
		).rejects.toThrow('use evidence write failed');
		expect(inserted).toHaveLength(1);
	});
});

describe('payroll generation — #501 activation gate delegates on the same connection', () => {
	const gateDb = () =>
		({
			execute: vi.fn(async () => [[], undefined]),
			query: vi.fn(async () => [{ affectedRows: 1 }, undefined]),
			release: vi.fn(),
		}) as never;

	beforeEach(() => {
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValue({
			kind: 'missing',
		} as never);
		vi.mocked(loadPayrollRunRoster).mockClear();
	});

	it('hands a monthly run to the activated wiring on the same connection when activation resolves found', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'found',
			startMonth: '2026-08',
		} as never);
		vi.mocked(generateActivatedMonthlyPayroll).mockResolvedValue({
			month: '2026-08-01',
			total: 2,
			success: 1,
			failed: 1,
			skipped: 0,
			errors: [],
			blocked: [
				{
					employee_id: 8,
					stage: 'statutory-selection',
					code: 'selection_missing',
					message: 'No statutory selection covers 2026-08-01.',
				},
			],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			'contract',
			true,
			[7],
			{ db, actorId: 9, payrollRunId: 42, companyKey: 'Accent Co' }
		);

		expect(results).toMatchObject({ total: 2, success: 1, failed: 1 });
		expect(results.blocked).toHaveLength(1);
		// Exact options object: no caller companyKey/payrollPeriod is
		// forwarded to the activated wiring (stored evidence only), even
		// though the legacy options above still carry a companyKey.
		expect(generateActivatedMonthlyPayroll).toHaveBeenCalledWith(
			db,
			'2026-08-01',
			'contract',
			{
				activation: { kind: 'found', startMonth: '2026-08' },
				actorId: 9,
			}
		);
		expect(vi.mocked(loadPayrollRunRoster)).not.toHaveBeenCalled();
	});

	it('delegates a blocked activation to the wiring instead of falling back to legacy pricing', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'blocked',
			code: 'payroll_activation_invalid',
			message:
				'PAYROLL_FRAPPE_START_MONTH "2026-8" is not a valid YYYY-MM start month.',
		} as never);
		vi.mocked(generateActivatedMonthlyPayroll).mockResolvedValue({
			month: '2026-08-01',
			total: 1,
			success: 0,
			failed: 1,
			skipped: 0,
			errors: [],
			blocked: [
				{
					employee_id: 7,
					stage: 'calculation-settings',
					code: 'payroll_activation_invalid',
					message:
						'PAYROLL_FRAPPE_START_MONTH "2026-8" is not a valid YYYY-MM start month.',
				},
			],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			null,
			false,
			null,
			{
				db,
				actorId: 9,
			}
		);

		expect(results).toMatchObject({ total: 1, success: 0, failed: 1 });
		expect(results.blocked).toEqual([
			expect.objectContaining({ code: 'payroll_activation_invalid' }),
		]);
		expect(vi.mocked(loadPayrollRunRoster)).not.toHaveBeenCalled();
	});

	it('hands a batch to the activated wiring on the same connection', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'found',
			startMonth: '2026-08',
		} as never);
		vi.mocked(generateActivatedPayrollBatch).mockResolvedValue({
			success: 1,
			failed: 1,
			skipped: 0,
			errors: [],
			blocked: [
				{
					employee_id: 8,
					stage: 'calculation-inputs',
					code: 'agreement_missing',
					message: 'No payroll agreement covers 2026-08-01.',
				},
			],
		} as never);

		const results = await generatePayrollSlipsBatch(
			[7, 8],
			'2026-08-01',
			false,
			null,
			{
				db,
				actorId: 9,
			}
		);

		expect(results).toMatchObject({ success: 1, failed: 1 });
		expect(results.blocked).toHaveLength(1);
		expect(generateActivatedPayrollBatch).toHaveBeenCalledWith(
			db,
			[7, 8],
			'2026-08-01',
			expect.objectContaining({
				activation: { kind: 'found', startMonth: '2026-08' },
				actorId: 9,
			})
		);
	});

	it('returns the created slip identity for an activated single generation', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'found',
			startMonth: '2026-08',
		} as never);
		vi.mocked(generateActivatedPayrollSlip).mockResolvedValue({
			kind: 'created',
			slipId: 55,
			employeeId: 7,
			month: '2026-08-01',
		} as never);

		const slip = await generatePayrollSlip(7, '2026-08-01', { db, actorId: 9 });

		expect(slip).toMatchObject({
			id: 55,
			employee_id: 7,
			month: '2026-08-01',
		});
	});

	it('refuses an activated single generation with the first named blocker', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'found',
			startMonth: '2026-08',
		} as never);
		vi.mocked(generateActivatedPayrollSlip).mockResolvedValue({
			kind: 'blocked',
			employeeId: 7,
			blocked: [
				{
					employee_id: 7,
					stage: 'statutory-selection',
					code: 'selection_missing',
					message: 'No statutory selection covers 2026-08-01.',
				},
			],
		} as never);

		await expect(
			generatePayrollSlip(7, '2026-08-01', { db, actorId: 9 })
		).rejects.toMatchObject({
			status: 422,
			code: 'selection_missing',
			reviewReason: 'statutory-selection',
		});
	});

	it('keeps the legacy already-exists refusal for an activated single duplicate', async () => {
		const db = gateDb();
		vi.mocked(resolvePayrollGenerationActivation).mockResolvedValueOnce({
			kind: 'found',
			startMonth: '2026-08',
		} as never);
		vi.mocked(generateActivatedPayrollSlip).mockResolvedValue({
			kind: 'already_exists',
			employeeId: 7,
			month: '2026-08-01',
		} as never);

		await expect(
			generatePayrollSlip(7, '2026-08-01', { db, actorId: 9 })
		).rejects.toThrow(/already exists/i);
	});
});
