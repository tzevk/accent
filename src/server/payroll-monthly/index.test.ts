import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	dbConnect: vi.fn(),
	loadPayrollRunRoster: vi.fn(),
	loadPayrollTime: vi.fn(),
}));

vi.mock('@/utils/database', () => ({ dbConnect: mocks.dbConnect }));
vi.mock('@/lib/payroll-run-roster', () => ({
	loadPayrollRunRoster: mocks.loadPayrollRunRoster,
}));
vi.mock('@/server/payroll-time', () => ({
	loadPayrollTime: mocks.loadPayrollTime,
}));

// Dynamic import after vi.mock hoisting, so the loader sees the mocked
// roster/time seams (same pattern as the payroll route suites).
const {
	loadMonthlyPayrollPreview,
	monthlyEarningComponentsOf,
	MonthlyPreviewError,
} = await import('./index');

function day(date: string, overrides: Record<string, unknown> = {}) {
	const weekend = [
		'2026-02-01',
		'2026-02-08',
		'2026-02-15',
		'2026-02-22',
	].includes(date);
	return {
		date,
		day_type: weekend
			? 'weekly_off'
			: date === '2026-02-10'
				? 'holiday'
				: 'working',
		attendance_status: weekend || date === '2026-02-10' ? null : 'P',
		leave_days: 0,
		minutes: 480,
		candidate_minutes: null,
		regular_minutes: 480,
		overtime_minutes: 0,
		evidence: { projects: [{ minutes: 480 }] },
		...overrides,
	};
}

function februaryDays() {
	return Array.from({ length: 28 }, (_, index) =>
		day(`2026-02-${String(index + 1).padStart(2, '0')}`)
	);
}

function member(overrides: Record<string, unknown> = {}) {
	return {
		employee_id: 11,
		employee_code: 'EMP-1',
		name: 'Asha Rao',
		employment_start: '2026-01-01',
		employment_end: null,
		salary_profile: {
			pay_basis: 'monthly',
			monthly_earnings: '31500.00',
			overtime_rate: '300.00',
			is_manual_override: 0,
		},
		salary_issue: null,
		issue: null,
		...overrides,
	};
}

describe('loadMonthlyPayrollPreview', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.dbConnect.mockResolvedValue({ release: vi.fn() });
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [member()],
			excluded: [],
		});
		mocks.loadPayrollTime.mockResolvedValue({
			days: februaryDays(),
			employment: { start: '2026-01-01', end: null, invalid: false },
		});
	});

	it('previews explicit monthly earnings for the roster member covering the month', async () => {
		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(mocks.loadPayrollRunRoster).toHaveBeenCalledWith(
			expect.anything(),
			'2026-02-01',
			{ employeeIds: [11] }
		);
		expect(preview.status).toBe('ready');
		expect(preview.month).toBe('2026-02-01');
		expect(preview.payable_days).toBe(23);
		expect(preview.monthly_earnings_prorated).toBe(31500);
		expect(preview.components).toEqual([
			expect.objectContaining({
				code: 'monthly_earnings',
				prorated_amount: 31500,
			}),
		]);
	});

	it('uses explicit override earning heads from the dated profile in payroll order', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: '30000.00',
						overtime_rate: '300.00',
						is_manual_override: 1,
						basic: '20000.00',
						hra: '10000.00',
					},
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02-01');

		expect(preview.components.map((c) => c.code)).toEqual(['basic', 'hra']);
		expect(preview.monthly_earnings_prorated).toBe(30000);
	});

	it('keeps ordinary monthly pricing attendance-based with no coverage (#518 does not apply)', async () => {
		mocks.loadPayrollTime.mockResolvedValue({
			days: februaryDays().map((d) =>
				d.date === '2026-02-03' ? { ...d, attendance_status: 'A' } : d
			),
			employment: { start: '2026-01-01', end: null, invalid: false },
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(preview.status).toBe('ready');
		expect(preview.coverage).toBeNull();
		// February 2026 has 28 calendar days; one absence leaves 27 paid
		// calendar days. 31500 × 27 / 28 = 30375.
		expect(preview.payable_days).toBe(22);
		expect(preview.calendar_payable_days).toBe(27);
		expect(preview.days_in_month).toBe(28);
		expect(preview.monthly_earnings_prorated).toBe(30375);
	});

	it('prices office Contract monthly by covered calendar days, not payable attendance (#518)', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					employment_start: '2026-02-15',
					salary_type: 'contract',
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: '31500.00',
						overtime_rate: '300.00',
						is_manual_override: 0,
						effective_from: '2026-02-15',
					},
				}),
			],
			excluded: [],
		});
		// Every working day authored absent: payment-days pricing would pay
		// nothing, calendar coverage pays Feb 15–28 inclusive (14 of 28 days).
		mocks.loadPayrollTime.mockResolvedValue({
			days: februaryDays().map((d) =>
				d.day_type === 'working' ? { ...d, attendance_status: 'A' } : d
			),
			employment: { start: '2026-02-15', end: null, invalid: false },
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(preview.status).toBe('ready');
		expect(preview.blockers).toEqual([]);
		expect(preview.coverage).toEqual({
			basis: 'calendar_days',
			covered_days: 14,
			days_in_month: 28,
			cover_start: '2026-02-15',
			cover_end: '2026-02-28',
		});
		expect(preview.monthly_earnings_prorated).toBe(15750);
		expect(preview.components).toEqual([
			expect.objectContaining({
				code: 'monthly_earnings',
				prorated_amount: 15750,
			}),
		]);
	});

	it('does not block office Contract monthly on missing attendance and pays full calendar coverage (#518)', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_type: 'contract',
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: '31500.00',
						overtime_rate: '300.00',
						is_manual_override: 0,
					},
				}),
			],
			excluded: [],
		});
		mocks.loadPayrollTime.mockResolvedValue({
			days: februaryDays().map((d) =>
				d.date === '2026-02-03' ? { ...d, attendance_status: null } : d
			),
			employment: { start: '2026-01-01', end: null, invalid: false },
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(preview.status).toBe('ready');
		expect(preview.blockers.map((b) => b.code)).not.toContain(
			'missing_attendance'
		);
		expect(preview.coverage).toEqual(
			expect.objectContaining({ covered_days: 28, days_in_month: 28 })
		);
		expect(preview.monthly_earnings_prorated).toBe(31500);
		// Canonical fallback: attendance evidence is untrusted, so the
		// helper reports the covered calendar days in payable_days.
		expect(preview.payable_days).toBe(28);
	});

	it('skips the payroll-time load entirely for office Contract monthly, so a broken time source cannot block it (#518)', async () => {
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_type: 'contract',
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: '31500.00',
						overtime_rate: '300.00',
						is_manual_override: 0,
					},
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(preview.status).toBe('ready');
		expect(preview.coverage).toEqual(
			expect.objectContaining({ covered_days: 28, days_in_month: 28 })
		);
		expect(preview.monthly_earnings_prorated).toBe(31500);
	});

	it('blocks office Contract monthly on invalid agreement dates and prices nothing (#518)', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_type: 'contract',
					salary_profile: {
						pay_basis: 'monthly',
						monthly_earnings: '31500.00',
						overtime_rate: '300.00',
						is_manual_override: 0,
						effective_from: '2026-03-01',
						effective_to: '2026-02-01',
					},
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(preview.status).toBe('blocked');
		expect(preview.blockers.map((b) => b.code)).toContain(
			'agreement_dates_invalid'
		);
		expect(preview.monthly_earnings_prorated).toBeNull();
		expect(preview.components.every((c) => c.prorated_amount === null)).toBe(
			true
		);
		expect(preview.coverage).toEqual({
			basis: 'calendar_days',
			covered_days: 0,
			days_in_month: 28,
			cover_start: null,
			cover_end: null,
		});
	});

	it('keeps an hourly Contract agreement on the hourly rules, not office Contract monthly (#518)', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_type: 'contract',
					salary_profile: {
						pay_basis: 'hourly',
						hourly_wage: '200.00',
						overtime_rate: '300.00',
					},
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');

		expect(preview.status).toBe('blocked');
		expect(preview.coverage).toBeNull();
		expect(preview.blockers.map((b) => b.code)).toContain(
			'pay_basis_not_monthly'
		);
		expect(preview.monthly_earnings_prorated).toBeNull();
	});

	it('blocks an hourly agreement instead of pricing monthly earnings', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_profile: {
						pay_basis: 'hourly',
						hourly_wage: '200.00',
						overtime_rate: '300.00',
					},
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');
		expect(preview.status).toBe('blocked');
		expect(preview.blockers.map((b) => b.code)).toContain(
			'pay_basis_not_monthly'
		);
	});

	it('names an ambiguous dated profile instead of picking one', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [
				member({
					salary_profile: null,
					salary_issue: 'salary_profile_ambiguous',
				}),
			],
			excluded: [],
		});

		const preview = await loadMonthlyPayrollPreview(11, '2026-02');
		expect(preview.blockers.map((b) => b.code)).toContain(
			'salary_profile_ambiguous'
		);
		expect(preview.monthly_earnings_prorated).toBeNull();
	});

	it('refuses an employee outside the month roster', async () => {
		mocks.loadPayrollRunRoster.mockResolvedValue({
			month: '2026-02-01',
			members: [],
			excluded: [],
		});

		await expect(
			loadMonthlyPayrollPreview(99, '2026-02')
		).rejects.toMatchObject({
			status: 404,
			code: 'employee_not_in_month_roster',
		});
		await expect(
			loadMonthlyPayrollPreview(99, '2026-02')
		).rejects.toBeInstanceOf(MonthlyPreviewError);
	});

	it('rejects invalid employee and month before reading the database', async () => {
		await expect(loadMonthlyPayrollPreview(0, '2026-02')).rejects.toMatchObject(
			{
				code: 'invalid_input',
			}
		);
		await expect(
			loadMonthlyPayrollPreview(11, '2026-13')
		).rejects.toMatchObject({
			code: 'invalid_month',
		});
		expect(mocks.dbConnect).not.toHaveBeenCalled();
	});
});

describe('monthlyEarningComponentsOf', () => {
	it('falls back to the single explicit Monthly earnings component', () => {
		expect(
			monthlyEarningComponentsOf({ monthly_earnings: '31500.00' })
		).toEqual([
			{
				code: 'monthly_earnings',
				label: 'Monthly earnings',
				amount: 31500,
				depends_on_payment_days: true,
			},
		]);
	});

	it('ignores zero-only override heads so a TDS-only manual override keeps the agreed amount', () => {
		// HR sets is_manual_override for TDS% alone; the other_allowances
		// DB default 0.00 must not flip the basis to a sole ₹0 head.
		expect(
			monthlyEarningComponentsOf({
				is_manual_override: 1,
				other_allowances: '0.00',
				monthly_earnings: '44000.00',
			})
		).toEqual([
			{
				code: 'monthly_earnings',
				label: 'Monthly earnings',
				amount: 44000,
				depends_on_payment_days: true,
			},
		]);
	});

	it('returns no components for a legacy profile with no explicit amount', () => {
		expect(monthlyEarningComponentsOf({})).toEqual([]);
		expect(monthlyEarningComponentsOf(null)).toEqual([]);
	});
});
