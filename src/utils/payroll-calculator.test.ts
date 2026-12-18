import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock database module before importing payroll-calculator
vi.mock('@/utils/database', () => ({
	dbConnect: vi.fn(),
	withTransaction: vi.fn(),
}));
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: vi.fn(),
	loadFrozenPayrollRunRoster: vi.fn(),
	// payroll-run.js imports the roster-review builders; this suite never calls
	// them, but the module must still load under this mock.
	buildPayrollRunRosterReview: vi.fn(),
	buildFrozenPayrollRunRosterReview: vi.fn(),
}));
vi.mock('@/lib/salary-profile-store', () => ({
	lockSalaryEmployees: vi.fn(),
	recordSalaryAgreementUse: vi.fn(),
}));
vi.mock('@/server/payroll-time', () => ({
	loadPayrollTime: vi.fn(),
}));
vi.mock('@/server/client-deployments', () => ({
	readClientDeploymentForMonth: vi.fn(),
}));

// Static imports after mock
import { dbConnect, withTransaction } from '@/utils/database';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	lockSalaryEmployees,
	recordSalaryAgreementUse,
} from '@/lib/salary-profile-store';
import { loadPayrollTime } from '@/server/payroll-time';
import { readClientDeploymentForMonth } from '@/server/client-deployments';
import {
	PayrollGenerationError,
	calculateEmployeePayroll,
	computePayroll,
	generateMonthlyPayroll,
	generatePayrollSlip,
	generatePayrollSlipsBatch,
	getEffectivePayrollSchedule,
	payrollGenerationRefusal,
	payrollToParams,
} from '@/utils/payroll-calculator';
import PAYROLL_CONFIG from '@/utils/payroll-config';

/**
 * Classified payroll time for a whole month: Sundays are weekly offs and
 * every working day carries 480 project minutes with a present mark, the
 * same evidence the Timesheet Report loader returns for a reviewed month.
 */
function syntheticPayrollTime(
	month: string,
	overridesByDate: Record<string, Record<string, unknown>> = {}
) {
	const monthKey = month.slice(0, 7);
	const [year, monthNumber] = monthKey.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	const days = Array.from({ length: lastDay }, (_, index) => {
		const date = `${monthKey}-${String(index + 1).padStart(2, '0')}`;
		const weekday = new Date(
			Date.UTC(year, monthNumber - 1, index + 1)
		).getUTCDay();
		const working = weekday !== 0;
		return {
			date,
			weekday: String(weekday),
			day_type: working ? 'working' : 'weekly_off',
			attendance_status: working ? 'P' : null,
			leave_days: 0,
			source: working ? 'project' : 'non_working',
			minutes: working ? 480 : 0,
			candidate_minutes: null,
			regular_minutes: working ? 480 : 0,
			overtime_minutes: 0,
			evidence: {
				attendance: null,
				projects: working
					? [
							{
								project_code: 'P1',
								project_name: 'Project',
								activity_name: 'Work',
								minutes: 480,
							},
						]
					: [],
				employment_start: null,
				employment_end: null,
			},
			confirmation: null,
			confirmation_state: 'none',
			blocker: null,
			input_fingerprint: `fp-${date}`,
			...(overridesByDate[date] ?? {}),
		};
	});
	return {
		month: monthKey,
		days,
		employment: { start: '2026-01-01', end: null, invalid: false },
		blockers: [],
	};
}

beforeEach(() => {
	vi.mocked(loadPayrollTime).mockImplementation(
		async (_employeeId: unknown, month: string) => syntheticPayrollTime(month)
	);
	// No Client Deployment by default (#520): regular generation tests price
	// as regular months, and the read never reaches the db doubles below,
	// whose `query` spy would otherwise record it as a slip insert.
	vi.mocked(readClientDeploymentForMonth).mockResolvedValue(null);
});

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
		// Explicit zero TDS decision (#512): missing evidence blocks drafts.
		tds_percentage: 0,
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

describe('calculateEmployeePayroll — explicit monthly terms (#510)', () => {
	beforeEach(() => {
		vi.mocked(dbConnect).mockReset();
		vi.mocked(loadPayrollRunRoster).mockReset();
	});

	const payrollDb = () => ({
		execute: vi.fn(async () => [[], undefined]),
		query: vi.fn(async () => [[], undefined]),
		release: vi.fn(),
	});

	it('prices the agreed monthly earnings from the roster profile, never CTC', async () => {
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
						pay_basis: 'monthly',
						monthly_earnings: 26_000,
						overtime_rate: 300,
						employer_cost: 99_000,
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

		// June 2026: every working day present, so the full agreed monthly
		// earnings price regardless of project-minute volume or CTC.
		expect(payroll?.ctc_used).toBe(0);
		expect(payroll?.basis_hours).toBe(0);
		expect(payroll?.hourly_rate).toBe(0);
		expect(payroll?.logged_hours).toBe(208);
		expect(payroll?.total_earnings).toBe(26_000);
		expect(payroll?.net_pay).toBe(26_000);
		expect(payroll?.calculation_snapshot).toMatchObject({
			version: 1,
			pay_basis: 'monthly',
			pay_terms: { monthly_earnings: 26_000 },
		});
	});

	it('throws the named blockers when the draft cannot be priced', async () => {
		const db = payrollDb();
		vi.mocked(dbConnect).mockResolvedValue(db as never);
		vi.mocked(loadPayrollTime).mockImplementation(
			async (_employeeId: unknown, month: string) =>
				syntheticPayrollTime(month, {
					'2026-06-02': {
						source: 'attendance_fallback',
						minutes: null,
						candidate_minutes: 480,
						blocker: {
							code: 'fallback_unconfirmed',
							message: 'Fallback minutes need HR confirmation',
						},
					},
				})
		);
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
						pay_basis: 'monthly',
						monthly_earnings: 26_000,
						overtime_rate: 300,
						tds_percentage: 0,
					},
					profile_source: 'employee_salary_profile',
					profile_id: 3,
					salary_type: 'monthly',
					issue: null,
				},
			],
			excluded: [],
		} as never);

		await expect(
			calculateEmployeePayroll(7, '2026-06-01')
		).rejects.toMatchObject({
			code: 'payroll_draft_blocked',
			status: 422,
			employeeId: 7,
			blockers: [expect.objectContaining({ code: 'fallback_unconfirmed' })],
		});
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

describe('payrollToParams — recorded zeros are persisted verbatim (#510)', () => {
	it('keeps recorded zero payable/standard days and PL balance instead of rewriting defaults', () => {
		const params = payrollToParams({
			month: '2026-02-01',
			employee_id: 7,
			attendance: { standard_working_days: 0, payable_days: 0 },
			pl_total: 0,
			pl_balance: 0,
		});
		// Slip insert column order: standard_working_days, payable_days,
		// pl_total, pl_balance.
		expect(params[37]).toBe(0);
		expect(params[41]).toBe(0);
		expect(params[46]).toBe(0);
		expect(params[48]).toBe(0);
	});

	it('falls back to defaults only when the values are absent', () => {
		const params = payrollToParams({ month: '2026-02-01', employee_id: 7 });
		expect(params[37]).toBe(26);
		expect(params[41]).toBe(26);
		expect(params[46]).toBe(21);
		expect(params[48]).toBe(21);
	});
});

describe('payrollGenerationRefusal — one eligibility rule for every generation path', () => {
	const explicitProfile = {
		...makeProfile(30_000),
		pay_basis: 'monthly',
		monthly_earnings: 30_000,
		overtime_rate: 300,
	};
	const member = (overrides: Record<string, unknown> = {}) => ({
		employee_id: 7,
		employee_code: 'EMP007',
		name: 'Asha Rao',
		employee_type: 'Payroll',
		employment_start: '2026-01-01',
		employment_end: null,
		profile_date: '2026-08-01',
		salary_profile: explicitProfile,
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

	it('refuses a CTC-only agreement instead of pricing pay from CTC', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: makeProfile(30_000),
				salary_issue: null,
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toMatchObject({
			status: 422,
			code: 'pay_basis_missing',
			reviewReason: 'pay_basis_missing',
		});
		expect(refusal?.message).toMatch(/never infers pay from CTC/i);
	});

	it('allows explicit terms even when the legacy CTC fields are empty', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: {
					pay_basis: 'monthly',
					monthly_earnings: 30_000,
					overtime_rate: 300,
					employer_cost: null,
					gross_salary: null,
				},
				salary_issue: 'salary_ctc_missing',
				salary_ctc_source: 'none',
			}),
			7,
			'2026-08-01'
		);
		expect(refusal).toBeNull();
	});

	it('refuses conflicting pay terms and a basis without its amount', () => {
		const conflicting = payrollGenerationRefusal(
			member({
				salary_profile: {
					pay_basis: 'monthly',
					monthly_earnings: 30_000,
					hourly_wage: 200,
					overtime_rate: 300,
				},
			}),
			7,
			'2026-08-01'
		);
		expect(conflicting).toMatchObject({
			status: 422,
			code: 'pay_basis_conflicting',
		});
		expect(conflicting?.message).toMatch(/conflicting pay terms.*hourly_wage/i);

		const missingHourly = payrollGenerationRefusal(
			member({
				salary_profile: { pay_basis: 'hourly', overtime_rate: 300 },
			}),
			7,
			'2026-08-01'
		);
		expect(missingHourly).toMatchObject({
			status: 422,
			code: 'hourly_wage_missing',
			reviewReason: 'hourly_wage_missing',
		});
	});

	it('allows an explicitly zero monthly earnings amount', () => {
		const refusal = payrollGenerationRefusal(
			member({
				salary_profile: {
					pay_basis: 'monthly',
					monthly_earnings: 0,
					overtime_rate: 0,
				},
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
		salary_profile: {
			...makeProfile(30_000),
			pay_basis: 'monthly',
			monthly_earnings: 30_000,
			overtime_rate: 300,
		},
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
			query: vi.fn(async (_sql: string, params: unknown[]) => {
				inserted.push(params);
				return [{ affectedRows: 1 }, undefined];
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
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: 30_000,
						overtime_rate: 300,
						// Explicit zero income-tax evidence for the contract stream.
						tds_percentage: 0,
					},
				}),
				// Payroll/Contract candidates with gaps never generate here; the run names them as failures.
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

		// Every in-scope member is accounted for: the leaver generates, the
		// existing slip skips, and both gap members are named failures.
		expect(results).toMatchObject({
			total: 4,
			success: 1,
			failed: 2,
			skipped: 1,
		});
		expect(results.failures).toEqual([
			expect.objectContaining({
				employee_id: 13,
				employee_name: 'Employee 13',
				code: 'payroll_profile_missing',
			}),
			expect.objectContaining({
				employee_id: 14,
				employee_name: 'Employee 14',
				code: 'payroll_employment_review',
			}),
		]);
		expect(inserted).toHaveLength(1);
		// SLIP_INSERT_COLUMNS: month first, employee_id second.
		expect(inserted[0][1]).toBe(12);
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
		expect(results.failures[0]).toMatchObject({
			employee_id: 99,
			employee_name: null,
			code: 'payroll_member_not_found',
			reason: 'payroll_member_not_found',
		});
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
		salary_profile: {
			pay_basis: 'monthly',
			monthly_earnings: 30_000,
			overtime_rate: 300,
			is_manual_override: 0,
			pf_applicable: 0,
			esic_applicable: 0,
			pt_applicable: 0,
			mlwf_applicable: 0,
			retention_applicable: 0,
			insurance_applicable: 0,
			other_allowances: 0,
			tds_percentage: 0,
		},
		profile_source: 'employee_salary_profile',
		profile_id: employeeId,
		salary_type: 'monthly',
		salary_issue: null,
		salary_conflict_ids: [],
		salary_ctc_source: 'none',
		issue: null,
		...overrides,
	});

	/** One traced pending payroll adjustment row (#515). */
	const pendingAdjustment = (overrides: Record<string, unknown> = {}) => ({
		id: 41,
		original_slip_id: 99,
		target_month: '2026-08-01',
		amount: '1000.00',
		reason: 'July overtime missed',
		created_by: 9,
		...overrides,
	});

	/** One connection for the slip writes and existing-slip checks. */
	function generationDb(
		existingSlipIds: number[] = [],
		existingPaymentStatus = 'pending',
		pendingAdjustments: Array<Record<string, unknown>> = []
	) {
		const inserted: Array<{ sql: string; params: unknown[] }> = [];
		const deleted: unknown[][] = [];
		const adjustmentUpdates: Array<{ sql: string; params: unknown[] }> = [];
		const db = {
			execute: vi.fn(async (sql: string, params: unknown[] = []) => {
				const text = String(sql);
				if (text.includes('DELETE FROM payroll_slips')) {
					deleted.push(params);
					return [{ affectedRows: 1 }, undefined];
				}
				if (text.includes('INSERT INTO payroll_slips')) {
					inserted.push({ sql: text, params });
					return [{ insertId: inserted.length, affectedRows: 1 }, undefined];
				}
				if (text.includes('UPDATE payroll_adjustments')) {
					adjustmentUpdates.push({ sql: text, params });
					return [{ affectedRows: 1 }, undefined];
				}
				if (text.includes('FROM payroll_adjustments')) {
					return [pendingAdjustments, undefined];
				}
				if (text.includes('SELECT id, employee_id FROM payroll_slips')) {
					return [
						inserted.map((entry, index) => ({
							id: index + 1,
							employee_id: entry.params[1],
						})),
						undefined,
					];
				}
				if (text.includes('FROM payroll_slips')) {
					return [
						existingSlipIds.map((employee_id) => ({
							id: employee_id + 100,
							employee_id,
							payment_status: existingPaymentStatus,
						})),
						undefined,
					];
				}
				return [[], undefined];
			}),
			query: vi.fn(async (sql: string, params: unknown[] = []) => {
				inserted.push({ sql: String(sql), params });
				return [{ affectedRows: 1 }, undefined];
			}),
			release: vi.fn(),
		};
		return { db, inserted, deleted, adjustmentUpdates };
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
		const written = slipValues(inserted[0]);
		expect(written).toMatchObject({
			month: '2026-08-01',
			employee_id: 7,
			salary_profile_id: 7,
			salary_profile_source: 'employee_salary_profile',
			salary_type: 'monthly',
			total_earnings: 30_000,
			net_pay: 30_000,
		});
		// The version-1 calculation snapshot travels with the slip row.
		expect(JSON.parse(String(written.calculation_snapshot))).toMatchObject({
			version: 1,
			pay_basis: 'monthly',
			salary_profile: { id: 7, source: 'employee_salary_profile' },
			pay_terms: { monthly_earnings: 30_000 },
			totals: { total_earnings: 30_000, net_pay: 30_000 },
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

	it('prorates monthly earnings by payable days without double-counting leave', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollTime).mockImplementation(
			async (_employeeId: unknown, month: string) =>
				syntheticPayrollTime(month, {
					'2026-08-03': { attendance_status: 'CL', leave_days: 0.5 },
					'2026-08-04': { attendance_status: 'PL', leave_days: 1 },
					'2026-08-05': { attendance_status: 'UL', leave_days: 0.5 },
					'2026-08-06': { attendance_status: 'HD', leave_days: 0.5 },
					'2026-08-07': { attendance_status: 'HD', leave_days: 0 },
				})
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		const slip = slipValues(inserted[0]);
		// August 2026 has 26 working days. Payable: 21 present + CL 1 + PL 1
		// + UL half 0.5 + two HD halves 0.5 each = 24.5.
		expect(slip.standard_working_days).toBe(26);
		expect(slip.payable_days).toBe(24.5);
		expect(slip.days_leave).toBe(1.5);
		// UL 0.5 + each HD unpaid half 0.5, counted once.
		expect(slip.days_absent).toBe(1.5);
		expect(slip.lop_days).toBe(1.5);
		// August 2026 has 31 calendar days; working-day losses leave 29.5
		// paid calendar days. ₹30,000 × 29.5 / 31 = 28548.39 → whole-rupee
		// partial-month rounding = ₹28,548.
		expect(slip.total_earnings).toBe(28548);
	});

	it('records the same payable-day proration from batch generation', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollTime).mockImplementation(
			async (_employeeId: unknown, month: string) =>
				syntheticPayrollTime(month, {
					'2026-08-03': { attendance_status: 'SL', leave_days: 0.5 },
					'2026-08-04': { attendance_status: 'LWP', leave_days: 1 },
					'2026-08-05': { attendance_status: 'HD', leave_days: 0.5 },
				})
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
		// Payable: 23 present + SL 1 + LWP 0 + HD half 0.5 = 24.5 of 26.
		expect(slip.payable_days).toBe(24.5);
		expect(slip.days_leave).toBe(0.5);
		expect(slip.days_absent).toBe(1.5);
		expect(slip.lop_days).toBe(1.5);
		expect(slip.total_earnings).toBe(28548);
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

	it('refuses a CTC-only batch member by name and writes nothing for them', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: { employer_cost: null, gross_salary: null },
					salary_issue: 'salary_ctc_missing',
					salary_ctc_source: 'none',
				}),
				member(8),
			],
			excluded: [],
		} as never);

		const results = await generatePayrollSlipsBatch(
			[7, 8],
			'2026-08-01',
			false,
			null,
			{ db: db as never }
		);

		expect(results).toMatchObject({ success: 1, failed: 1 });
		expect(results.failures[0]).toMatchObject({
			employee_id: 7,
			employee_name: 'Employee 7',
			code: 'pay_basis_missing',
			reason: 'pay_basis_missing',
		});
		expect(results.failures[0].message).toMatch(/never infers pay from CTC/i);
		expect(results.errors[0]).toMatchObject({
			employee_id: 7,
			reason: 'pay_basis_missing',
		});
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0]).employee_id).toBe(8);
		expect(recordSalaryAgreementUse).toHaveBeenCalledTimes(1);
	});

	it('prices an explicitly zero monthly earnings amount and marks it used', async () => {
		const { db, inserted } = generationDb();
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [
				member(7, {
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: 0,
						overtime_rate: 0,
						is_manual_override: 0,
						tds_percentage: 0,
					},
				}),
			],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		const written = slipValues(inserted[0]);
		expect(Number(written.ctc_used)).toBe(0);
		expect(Number(written.total_earnings)).toBe(0);
		expect(
			JSON.parse(String(written.calculation_snapshot)).pay_terms
		).toMatchObject({ monthly_earnings: 0 });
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

	it('explicitly regenerates a draft slip once the replacement prices ready', async () => {
		const { db, inserted, deleted } = generationDb([7]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		const slip = await generatePayrollSlip(7, '2026-08-01', {
			db: db as never,
			regenerate: true,
		});

		expect(slip.regenerated).toBe(true);
		// The old slip (id 107 in this fixture) is deleted and replaced in
		// the same transaction, then the new agreement use is recorded.
		expect(deleted).toEqual([[107]]);
		expect(inserted).toHaveLength(1);
		expect(slipValues(inserted[0]).total_earnings).toBe(30_000);
		expect(recordSalaryAgreementUse).toHaveBeenCalledTimes(1);
	});

	it('preserves the existing slip when explicit regeneration is blocked', async () => {
		const { db, inserted, deleted } = generationDb([7]);
		vi.mocked(loadPayrollTime).mockImplementation(
			async (_employeeId: unknown, month: string) =>
				syntheticPayrollTime(month, {
					'2026-08-03': {
						source: 'attendance_fallback',
						minutes: null,
						candidate_minutes: 480,
						blocker: {
							code: 'fallback_unconfirmed',
							message: 'Fallback minutes need HR confirmation',
						},
					},
				})
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await expect(
			generatePayrollSlip(7, '2026-08-01', {
				db: db as never,
				regenerate: true,
			})
		).rejects.toMatchObject({
			code: 'payroll_draft_blocked',
			status: 422,
			blockers: [expect.objectContaining({ code: 'fallback_unconfirmed' })],
		});
		// Nothing was deleted or inserted: the saved draft survives intact.
		expect(deleted).toEqual([]);
		expect(inserted).toHaveLength(0);
		expect(recordSalaryAgreementUse).not.toHaveBeenCalled();
	});

	it('refuses to regenerate a paid slip', async () => {
		const { db, inserted, deleted } = generationDb([7], 'paid');
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await expect(
			generatePayrollSlip(7, '2026-08-01', {
				db: db as never,
				regenerate: true,
			})
		).rejects.toMatchObject({
			code: 'payroll_slip_paid',
			status: 422,
		});
		expect(deleted).toEqual([]);
		expect(inserted).toHaveLength(0);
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

	it('names a CTC-only roster member as a failure during an all-employee run', async () => {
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

		expect(results).toMatchObject({ total: 2, success: 1, failed: 1 });
		expect(results.failures).toEqual([
			expect.objectContaining({
				employee_id: 8,
				employee_name: 'Employee 8',
				code: 'pay_basis_missing',
			}),
		]);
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

	it('applies a pending traced adjustment once and marks it applied to the new slip (#515)', async () => {
		const { db, inserted, adjustmentUpdates } = generationDb([], 'pending', [
			pendingAdjustment(),
		]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', { db: db as never });

		expect(inserted).toHaveLength(1);
		const written = slipValues(inserted[0]);
		expect(written).toMatchObject({
			adjustment_amount: 1000,
			total_earnings: 31000,
			net_pay: 31000,
		});
		expect(JSON.parse(String(written.calculation_snapshot))).toMatchObject({
			adjustments: [
				{
					adjustment_id: 41,
					original_slip_id: 99,
					amount: 1000,
					reason: 'July overtime missed',
					created_by: 9,
				},
			],
			totals: { adjustment_amount: 1000 },
		});
		// Marked applied to the inserted slip (id 1) on the same connection,
		// so a later failure rolls the marking back with the slip.
		expect(adjustmentUpdates).toHaveLength(1);
		expect(adjustmentUpdates[0].sql).toContain('applied_slip_id = ?');
		expect(adjustmentUpdates[0].params).toEqual([1, 41]);
	});

	it('detaches then re-applies adjustments across explicit regeneration without duplicating them (#515)', async () => {
		const { db, inserted, deleted, adjustmentUpdates } = generationDb(
			[7],
			'pending',
			[pendingAdjustment({ amount: '-500.00' })]
		);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlip(7, '2026-08-01', {
			db: db as never,
			regenerate: true,
		});

		expect(deleted).toEqual([[107]]);
		const written = slipValues(inserted[0]);
		expect(written).toMatchObject({
			adjustment_amount: -500,
			total_earnings: 29500,
		});
		// Detached from the replaced slip first, then re-applied once to the
		// replacement: priced exactly once in the surviving slip.
		expect(adjustmentUpdates).toHaveLength(2);
		expect(adjustmentUpdates[0].sql).toContain('applied_slip_id = NULL');
		expect(adjustmentUpdates[0].params).toEqual([107]);
		expect(adjustmentUpdates[1].params).toEqual([1, 41]);
	});

	it('issues the adjustment marking on the generation transaction so a use failure rolls it back with the slip (#515)', async () => {
		const { db, inserted, adjustmentUpdates } = generationDb([], 'pending', [
			pendingAdjustment(),
		]);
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
		// Insert and marking both ran on this connection before the failure;
		// the caller's transaction removes them together.
		expect(inserted).toHaveLength(1);
		expect(adjustmentUpdates).toHaveLength(1);
		expect(adjustmentUpdates[0].params).toEqual([1, 41]);
	});

	it('marks pending adjustments applied for batch and all-employee generation (#515)', async () => {
		const batch = generationDb([], 'pending', [pendingAdjustment()]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		await generatePayrollSlipsBatch([7], '2026-08-01', false, null, {
			db: batch.db as never,
		});

		expect(slipValues(batch.inserted[0])).toMatchObject({
			adjustment_amount: 1000,
			total_earnings: 31000,
		});
		expect(batch.adjustmentUpdates[0].params).toEqual([1, 41]);

		const monthly = generationDb([], 'pending', [pendingAdjustment()]);
		vi.mocked(loadPayrollRunRoster).mockResolvedValue({
			month: '2026-08-01',
			members: [member(7)],
			excluded: [],
		} as never);

		const results = await generateMonthlyPayroll(
			'2026-08-01',
			null,
			false,
			null,
			{ db: monthly.db as never }
		);

		expect(results).toMatchObject({ success: 1, failed: 0 });
		expect(slipValues(monthly.inserted[0])).toMatchObject({
			adjustment_amount: 1000,
			total_earnings: 31000,
		});
		expect(monthly.adjustmentUpdates[0].params).toEqual([1, 41]);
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
