import { beforeEach, describe, expect, it, vi } from 'vitest';
import { payrollAuditRows } from '@/app/api/payroll/audit-rows';
import { PayrollGenerationError } from '@/utils/payroll-calculator';

const mocks = vi.hoisted(() => ({
	mockExecute: vi.fn(),
	mockLoadPayrollRunRoster: vi.fn(),
	mockLockSalaryEmployees: vi.fn(),
	mockRecordSalaryAgreementUse: vi.fn(),
	mockLoadMonthTimesheetSubmissions: vi.fn(),
	mockBatchGetAttendance: vi.fn(),
	mockCalculateEmployeePayroll: vi.fn(),
}));

vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.mockLoadPayrollRunRoster,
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
	lockSalaryEmployees: mocks.mockLockSalaryEmployees,
	recordSalaryAgreementUse: mocks.mockRecordSalaryAgreementUse,
}));
vi.mock('@/server/timesheet-submission/store', () => ({
	loadMonthTimesheetSubmissions: mocks.mockLoadMonthTimesheetSubmissions,
	loadLatestTimesheetSubmission: vi.fn(),
}));
vi.mock('@/utils/payroll-calculator', async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown>;
	return {
		...actual,
		batchGetAttendance: mocks.mockBatchGetAttendance,
		calculateEmployeePayroll: mocks.mockCalculateEmployeePayroll,
	};
});

const { editDraftSlip, loadDraftReview, recalculateDraftSlip } =
	await import('@/lib/payroll-draft-review');

const member = (overrides: Record<string, unknown> = {}) => ({
	employee_id: 7,
	employee_code: 'EMP007',
	name: 'Asha Rao',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_date: '2026-08-01',
	profile_id: 12,
	profile_source: 'employee_salary_profile',
	salary_type: 'monthly',
	issue: null,
	salary_profile: {
		effective_from: '2026-01-01',
		pay_basis: 'monthly',
		agreed_monthly_gross: 88000,
		employer_cost: 88000,
	},
	...overrides,
});

const slip = (overrides: Record<string, unknown> = {}) => ({
	id: 55,
	month: '2026-08-01',
	employee_id: 7,
	payment_status: 'pending',
	pay_basis: 'monthly',
	agreed_monthly_gross: '88000.00',
	agreed_hourly_wage: null,
	basic: '40000.00',
	da: '5000.00',
	hra: '20000.00',
	conveyance: '10000.00',
	call_allowance: '10000.00',
	other_allowances: '3000.00',
	bonus: '0.00',
	incentive: '0.00',
	pf_employee: '1800.00',
	esic_employee: '0.00',
	pt: '200.00',
	mlwf: '0.00',
	retention: '0.00',
	lwf: '0.00',
	tds: '0.00',
	other_deductions: '0.00',
	lop_deduction: '0.00',
	total_earnings: '88000.00',
	total_deductions: '2000.00',
	net_pay: '86000.00',
	total_employer_contributions: '3000.00',
	employer_cost: '91000.00',
	salary_profile_id: 12,
	salary_profile_source: 'employee_salary_profile',
	payable_hours: null,
	timesheet_submission_id: null,
	timesheet_submission_version: null,
	priced_from: null,
	...overrides,
});

const DRAFT_RUN = {
	id: 7,
	month: 8,
	year: 2026,
	run_number: 1,
	status: 'draft',
};

interface DbScript {
	slip: Record<string, unknown> | null;
	run?: Record<string, unknown> | null;
}

const recordedMonthly = (overrides: Record<string, unknown> = {}) =>
	JSON.stringify({
		version: 1,
		pay_basis: 'monthly',
		salary: {
			agreement_id: 12,
			agreement_source: 'employee_salary_profile',
			effective_from: '2026-01-01',
			pay_basis: 'monthly',
			agreed_monthly_gross: '88000.00',
			agreed_hourly_wage: null,
		},
		employment: { start: '2026-01-01', end: null },
		timesheet: null,
		proration: {
			month_working_days: '22.00',
			employment_working_days: '22.00',
			unpaid_leave_days: '0.00',
			paid_working_days: '22.00',
		},
		attendance: {
			standard_working_days: '22.00',
			unpaid_leave: [],
			holiday_dates: [],
		},
		logged_hours: null,
		...overrides,
	});

const dbHandle = () =>
	({ execute: mocks.mockExecute, query: mocks.mockExecute }) as never;

function scriptedDb({ slip: slipRow, run = DRAFT_RUN }: DbScript) {
	const execute = mocks.mockExecute;
	execute.mockImplementation(async (sql: string) => {
		const text = String(sql);
		if (text.includes('SELECT * FROM payroll_slips')) {
			return [slipRow ? [slipRow] : [], undefined];
		}
		if (text.includes('FROM payroll_runs')) {
			return [run ? [run] : [], undefined];
		}
		if (text.includes('INSERT INTO payroll_audit_logs')) {
			return [{ insertId: 99 }, undefined];
		}
		return [[], undefined];
	});
	return execute;
}

const updateStatements = () =>
	mocks.mockExecute.mock.calls.filter(([sql]) =>
		/^UPDATE payroll_slips\b/.test(String(sql).trim())
	);
const sourceMutations = () =>
	mocks.mockExecute.mock.calls.filter(([sql]) =>
		/(?:INSERT INTO|UPDATE|DELETE FROM) (?:employee_timesheet_submissions|employee_attendance|employee_salary_profile)\b/.test(
			String(sql)
		)
	);

const reason = 'Correct the reviewer-approved bonus';

beforeEach(() => {
	vi.resetAllMocks();
	mocks.mockLoadPayrollRunRoster.mockResolvedValue({
		month: '2026-08-01',
		members: [member()],
		excluded: [],
	});
	mocks.mockLockSalaryEmployees.mockResolvedValue({
		locks: [{ employee_id: 7, timeline_version: 0 }],
		missing_employee_ids: [],
	});
	mocks.mockRecordSalaryAgreementUse.mockResolvedValue({
		recorded: false,
		ambiguous_prior: false,
		timeline_version: 1,
	});
	mocks.mockLoadMonthTimesheetSubmissions.mockResolvedValue([]);
	mocks.mockBatchGetAttendance.mockResolvedValue(new Map());
});

describe('draft slip line edit (issue #493)', () => {
	it('writes one component and its totals, then audits before and after with the reason', async () => {
		scriptedDb({ slip: slip() });

		const outcome = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'bonus',
			amount: '5000',
			reason,
			performedBy: 9,
		});

		expect(outcome.ok).toBe(true);
		const updates = updateStatements();
		expect(updates).toHaveLength(1);
		expect(String(updates[0][0])).toContain('bonus = ?');
		expect(updates[0][1]).toEqual([
			'5000.00',
			'93000.00',
			'2000.00',
			'91000.00',
			'96000.00',
			55,
		]);

		const audits = payrollAuditRows(mocks.mockExecute);
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			entityType: 'payroll_slip',
			entityId: 55,
			employeeId: 7,
			action: 'edit_component',
			performedBy: 9,
			oldValues: {
				component: 'bonus',
				kind: 'earning',
				amount: 0,
				total_earnings: 88000,
				net_pay: 86000,
			},
			newValues: {
				component: 'bonus',
				kind: 'earning',
				amount: 5000,
				total_earnings: 93000,
				net_pay: 91000,
				reason,
			},
		});
		expect(sourceMutations()).toHaveLength(0);
		// The run row is the month mutex and is locked before the slip row, so a
		// draft edit cannot invert the documented payroll lock order.
		const calls = mocks.mockExecute.mock.calls.map(([sql]) => String(sql));
		const runLock = calls.findIndex(
			(sql) => sql.includes('FROM payroll_runs') && sql.includes('FOR UPDATE')
		);
		const slipLock = calls.findIndex(
			(sql) =>
				sql.includes('SELECT * FROM payroll_slips') &&
				sql.includes('FOR UPDATE')
		);
		expect(runLock).toBeGreaterThanOrEqual(0);
		expect(slipLock).toBeGreaterThan(runLock);
	});

	it('refuses an edit on a stale draft and names why', async () => {
		scriptedDb({
			slip: slip({ priced_from: recordedMonthly() }),
			run: DRAFT_RUN,
		});
		// The current covering agreement is a different row: the draft's
		// recorded agreement no longer prices this month.
		mocks.mockLoadPayrollRunRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [
				member({
					profile_id: 13,
					salary_profile: {
						effective_from: '2026-08-01',
						pay_basis: 'monthly',
						agreed_monthly_gross: 99000,
					},
				}),
			],
			excluded: [],
		});
		mocks.mockBatchGetAttendance.mockResolvedValue(
			new Map([
				[
					7,
					{
						standardWorkingDays: 22,
						holidayList: [],
						unpaidLeave: [],
					},
				],
			])
		);

		const outcome = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'bonus',
			amount: '5000',
			reason,
			performedBy: 9,
		});

		expect(outcome).toMatchObject({
			ok: false,
			status: 409,
			code: 'payroll_slip_stale',
		});
		if (!outcome.ok) {
			expect(outcome.stale_reasons?.[0]?.code).toBe('salary_agreement_changed');
		}
		expect(updateStatements()).toHaveLength(0);
		expect(payrollAuditRows(mocks.mockExecute)).toHaveLength(0);
	});

	it('refuses a line edit on a locked month', async () => {
		scriptedDb({
			slip: slip(),
			run: { ...DRAFT_RUN, status: 'finalized' },
		});

		const outcome = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'bonus',
			amount: '5000',
			reason,
			performedBy: 9,
		});

		expect(outcome).toMatchObject({
			ok: false,
			status: 409,
			code: 'payroll_run_locked',
		});
		expect(updateStatements()).toHaveLength(0);
	});

	it('refuses a line edit once the slip is submitted', async () => {
		scriptedDb({
			slip: slip({ submitted_at: '2026-09-01 10:00:00' }),
		});

		const outcome = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'bonus',
			amount: '5000',
			reason,
			performedBy: 9,
		});

		expect(outcome).toMatchObject({
			ok: false,
			status: 409,
			code: 'payroll_slip_submitted',
		});
		expect(updateStatements()).toHaveLength(0);
	});

	it('rejects an unsupported component and a malformed amount before writing', async () => {
		scriptedDb({ slip: slip() });

		const component = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'loan_recovery',
			amount: '100',
			reason,
			performedBy: 9,
		});
		const amount = await editDraftSlip(dbHandle(), {
			slipId: 55,
			component: 'bonus',
			amount: '1.234',
			reason,
			performedBy: 9,
		});

		expect(component).toMatchObject({
			ok: false,
			status: 400,
			code: 'payroll_slip_invalid_amount',
		});
		expect(amount).toMatchObject({ ok: false, status: 400 });
		expect(updateStatements()).toHaveLength(0);
	});
});

describe('draft slip recalculation (issue #493)', () => {
	const payroll = {
		month: '2026-08-01',
		employee_id: 7,
		pay_basis: 'monthly',
		agreed_monthly_gross: 88000,
		agreed_hourly_wage: null,
		gross: 88000,
		basic: 40000,
		da: 5000,
		hra: 20000,
		conveyance: 10000,
		call_allowance: 10000,
		other_allowances: 3000,
		bonus: 0,
		incentive: 0,
		total_earnings: 88000,
		pf_employee: 1800,
		esic_employee: 0,
		pt: 200,
		mlwf: 0,
		retention: 0,
		lwf: 0,
		tds: 0,
		other_deductions: 0,
		lop_deduction: 0,
		total_deductions: 2000,
		net_pay: 86000,
		pf_employer: 1800,
		esic_employer: 0,
		mlwf_employer: 0,
		insurance: 0,
		gratuity: 1200,
		pf_admin: 0,
		edli: 0,
		total_employer_contributions: 3000,
		employer_cost: 91000,
		proration: {
			month_working_days: 22,
			employment_working_days: 22,
			unpaid_leave_days: 0,
			paid_working_days: 22,
		},
		attendance: {
			standard_working_days: 22,
			days_present: 22,
			days_absent: 0,
			days_leave: 0,
			payable_days: 22,
			lop_days: 0,
			overtime_hours: 0,
			unpaid_leave: [],
			holiday_dates: [],
		},
		payable_hours: null,
		timesheet_submission_id: null,
		timesheet_submission_version: null,
		logged_hours: 0,
		full_month: { gross: 88000, other_allowances: 0 },
		pl_total: 21,
		pl_used: 0,
		pl_balance: 21,
	};

	it('updates the existing draft in place and records a required recalculate audit', async () => {
		scriptedDb({
			slip: slip({
				priced_from: recordedMonthly({
					salary: {
						agreement_id: 11,
						agreement_source: 'employee_salary_profile',
						effective_from: '2026-01-01',
						pay_basis: 'monthly',
						agreed_monthly_gross: '87000.00',
						agreed_hourly_wage: null,
					},
				}),
			}),
		});
		mocks.mockBatchGetAttendance.mockResolvedValue(
			new Map([
				[7, { standardWorkingDays: 22, holidayList: [], unpaidLeave: [] }],
			])
		);
		mocks.mockCalculateEmployeePayroll.mockResolvedValue(payroll);

		const outcome = await recalculateDraftSlip(dbHandle(), {
			slipId: 55,
			reason: 'Agreed monthly gross was corrected',
			performedBy: 9,
		});

		expect(outcome.ok).toBe(true);
		expect(mocks.mockLockSalaryEmployees).toHaveBeenCalledWith(
			expect.anything(),
			[7]
		);
		expect(mocks.mockCalculateEmployeePayroll).toHaveBeenCalledWith(
			7,
			'2026-08-01',
			expect.objectContaining({ salaryProfile: expect.anything() })
		);
		const updates = updateStatements();
		expect(updates).toHaveLength(1);
		expect(String(updates[0][0])).toContain('total_earnings = ?');
		expect(String(updates[0][0])).toContain('priced_from = ?');
		expect(String(updates[0][0])).not.toContain('month = ?');
		// The update is an UPDATE of the existing slip, never a second INSERT.
		expect(
			mocks.mockExecute.mock.calls.some(([sql]) =>
				String(sql).includes('INSERT INTO payroll_slips')
			)
		).toBe(false);
		expect(sourceMutations()).toHaveLength(0);

		const audits = payrollAuditRows(mocks.mockExecute);
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			entityType: 'payroll_slip',
			entityId: 55,
			action: 'recalculate',
			performedBy: 9,
			newValues: {
				pay_basis: 'monthly',
				agreed_monthly_gross: 88000,
				total_earnings: 88000,
				net_pay: 86000,
				reason: 'Agreed monthly gross was corrected',
			},
		});
		expect(mocks.mockRecordSalaryAgreementUse).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				employeeId: 7,
				agreementId: 12,
				evidence: 'payroll_generation',
			})
		);
	});

	it('propagates a named generation refusal from the current sources', async () => {
		scriptedDb({ slip: slip() });
		mocks.mockCalculateEmployeePayroll.mockRejectedValue(
			new PayrollGenerationError('Timesheet version 2 is already payrolled.', {
				status: 422,
				code: 'payroll_timesheet_payrolled',
			})
		);
		mocks.mockBatchGetAttendance.mockResolvedValue(
			new Map([
				[7, { standardWorkingDays: 22, holidayList: [], unpaidLeave: [] }],
			])
		);

		const outcome = await recalculateDraftSlip(dbHandle(), {
			slipId: 55,
			reason: 'Refresh from current inputs',
			performedBy: 9,
		});

		expect(outcome).toMatchObject({
			ok: false,
			status: 422,
			code: 'payroll_timesheet_payrolled',
		});
		expect(updateStatements()).toHaveLength(0);
	});
});

describe('draft staleness isolation (issue #493)', () => {
	it('flags only the Employee whose Timesheet version moved', async () => {
		const hourlyRecorded = (employeeId: number, submissionId: number) =>
			JSON.stringify({
				version: 1,
				pay_basis: 'hourly',
				salary: {
					agreement_id: employeeId,
					agreement_source: 'employee_salary_profile',
					effective_from: '2026-01-01',
					pay_basis: 'hourly',
					agreed_monthly_gross: null,
					agreed_hourly_wage: '500.00',
				},
				employment: { start: '2026-01-01', end: null },
				timesheet: {
					submission_id: submissionId,
					version: 1,
					status: 'submitted',
					payable_hours: '160.0000',
				},
				proration: null,
				attendance: null,
				logged_hours: null,
			});
		const hourlyMember = (employeeId: number) =>
			member({
				employee_id: employeeId,
				employee_code: `EMP00${employeeId}`,
				name: `Employee ${employeeId}`,
				profile_id: employeeId,
				salary_profile: {
					effective_from: '2026-01-01',
					pay_basis: 'hourly',
					agreed_hourly_wage: 500,
					employer_cost: 80000,
				},
			});
		mocks.mockLoadPayrollRunRoster.mockResolvedValue({
			month: '2026-08-01',
			members: [hourlyMember(7), hourlyMember(8)],
			excluded: [],
		});
		mocks.mockLoadMonthTimesheetSubmissions.mockResolvedValue([
			{
				id: 32,
				employee_id: 7,
				version: 2,
				status: 'submitted',
				payable_hours: '170.0000',
			},
			{
				id: 41,
				employee_id: 8,
				version: 1,
				status: 'submitted',
				payable_hours: '160.0000',
			},
		]);

		mocks.mockExecute.mockResolvedValue([[], undefined]);
		const review = await loadDraftReview(dbHandle(), '2026-08-01', [
			{ id: 55, employee_id: 7, priced_from: hourlyRecorded(7, 31) },
			{ id: 56, employee_id: 8, priced_from: hourlyRecorded(8, 41) },
		]);

		expect(review.stale_count).toBe(1);
		expect(review.slips).toEqual([
			expect.objectContaining({
				slip_id: 55,
				employee_id: 7,
				stale: true,
				reasons: [expect.objectContaining({ code: 'timesheet_resubmitted' })],
			}),
			expect.objectContaining({
				slip_id: 56,
				employee_id: 8,
				stale: false,
				reasons: [],
			}),
		]);
	});
});
