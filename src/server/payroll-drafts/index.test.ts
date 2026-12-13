import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	loadPayrollTime: vi.fn(),
}));

vi.mock('@/server/payroll-time', () => ({
	loadPayrollTime: mocks.loadPayrollTime,
}));

const { loadPayrollDraftCalculation, loadStalePayrollEmployees } =
	await import('./index');

function classifiedDay(
	date: string,
	overrides: Record<string, unknown> = {}
): Record<string, unknown> {
	const [year, month, day] = date.split('-').map(Number);
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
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
		...overrides,
	};
}

function februaryTime() {
	const days = Array.from({ length: 28 }, (_, index) =>
		classifiedDay(`2026-02-${String(index + 1).padStart(2, '0')}`)
	);
	return {
		month: '2026-02',
		days,
		employment: { start: '2026-01-01', end: null, invalid: false },
		blockers: [],
	};
}

const monthlyMember = {
	employee_id: 7,
	employee_code: 'EMP007',
	name: 'Asha Rao',
	employment_start: '2026-01-01',
	employment_end: null,
	profile_id: 3,
	profile_source: 'employee_salary_profile',
	salary_type: 'monthly',
	salary_profile: {
		pay_basis: 'monthly',
		monthly_earnings: '31500.00',
		overtime_rate: '300.00',
		is_manual_override: 0,
	},
};

const executor = { query: vi.fn(async () => [[], undefined]) };

describe('loadPayrollDraftCalculation', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.loadPayrollTime.mockResolvedValue(februaryTime());
	});

	it('loads classified time on the caller executor and prices a monthly draft', async () => {
		const draft = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).toHaveBeenCalledWith(
			7,
			'2026-02',
			executor
		);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.net_pay).toBe(31500);
		expect(draft.calculation_snapshot?.monthly_preview).not.toBeNull();
		expect(draft.calculation_snapshot?.overtime_preview).not.toBeNull();
	});

	it('prices an hourly member without a monthly preview', async () => {
		const draft = await loadPayrollDraftCalculation(
			executor as never,
			{
				...monthlyMember,
				salary_type: 'hourly',
				salary_profile: {
					pay_basis: 'hourly',
					hourly_wage: '200.00',
					overtime_rate: '300.00',
				},
			},
			'2026-02-01'
		);

		expect(draft.status).toBe('ready');
		// 24 working days x 8h at ₹200, no overtime.
		expect(draft.slip?.total_earnings).toBe(38400);
		expect(draft.calculation_snapshot?.monthly_preview).toBeNull();
	});

	it('resolves pending traced adjustments from the executor when none are supplied (#515)', async () => {
		const adjustmentExecutor = {
			execute: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM payroll_adjustments')) {
					return [
						[
							{
								id: 41,
								original_slip_id: 99,
								target_month: '2026-02-01',
								amount: '1000.00',
								reason: 'January overtime missed',
								created_by: 5,
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
			query: vi.fn(async () => [[], undefined]),
		};

		const draft = await loadPayrollDraftCalculation(
			adjustmentExecutor as never,
			monthlyMember,
			'2026-02-01'
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.adjustment_amount).toBe(1000);
		expect(draft.slip?.total_earnings).toBe(32500);
		expect(draft.calculation_snapshot?.adjustments).toEqual([
			{
				code: 'payroll_adjustment',
				label: 'Payroll adjustment',
				amount: 1000,
				adjustment_id: 41,
				original_slip_id: 99,
				target_month: '2026-02-01',
				reason: 'January overtime missed',
				created_by: 5,
			},
		]);
	});

	it('keeps explicitly supplied adjustments and never reads the table (#515)', async () => {
		const adjustmentExecutor = {
			execute: vi.fn(async () => [
				[
					{
						id: 41,
						original_slip_id: 99,
						target_month: '2026-02-01',
						amount: '1000.00',
						reason: 'January overtime missed',
						created_by: 5,
					},
				],
				undefined,
			]),
			query: vi.fn(async () => [[], undefined]),
		};

		const draft = await loadPayrollDraftCalculation(
			adjustmentExecutor as never,
			monthlyMember,
			'2026-02-01',
			{ adjustments: [] }
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.adjustment_amount).toBe(0);
		expect(
			adjustmentExecutor.execute.mock.calls.some(([sql]) =>
				String(sql).includes('payroll_adjustments')
			)
		).toBe(false);
	});

	it('turns an unavailable time load into a named draft blocker', async () => {
		mocks.loadPayrollTime.mockRejectedValue(new Error('timesheet down'));

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual([
			expect.objectContaining({ code: 'payroll_time_unavailable' }),
		]);
	});
});

describe('loadStalePayrollEmployees', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.loadPayrollTime.mockResolvedValue(februaryTime());
	});

	it('flags a legacy slip without a snapshot and leaves a current slip alone', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		const members = [
			monthlyMember,
			{ ...monthlyMember, employee_id: 8, name: 'Legacy Person', profile_id: 4 },
		];
		const slips = [
			{
				employee_id: 8,
				name: 'Legacy Person',
				calculation_snapshot: null,
			},
			{
				employee_id: 7,
				name: 'Asha Rao',
				calculation_snapshot: current.calculation_snapshot,
			},
		];

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			members,
			slips
		);

		expect(stale).toEqual([
			{ employee_id: 8, employee_name: 'Legacy Person', reason: 'missing_snapshot' },
		]);
	});

	it('flags a priced draft stale when a pending adjustment lands afterwards (#515)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01',
			{ adjustments: [] }
		);
		const adjustmentExecutor = {
			execute: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM payroll_adjustments')) {
					return [[{ id: 41 }], undefined];
				}
				return [[], undefined];
			}),
			query: vi.fn(async () => [[], undefined]),
		};

		const stale = await loadStalePayrollEmployees(
			adjustmentExecutor as never,
			'2026-02-01',
			[monthlyMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(stale).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'adjustments_changed' },
		]);
	});

	it('flags a slip after the agreed monthly earnings change', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		const changedMember = {
			...monthlyMember,
			salary_profile: {
				...monthlyMember.salary_profile,
				monthly_earnings: '32000.00',
			},
		};

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			[changedMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(stale).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'terms_changed' },
		]);
	});
});
