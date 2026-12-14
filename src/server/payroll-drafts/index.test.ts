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
		// Explicit zero TDS decision (#512): missing evidence would block.
		tds_percentage: '0.00',
	},
};

const officeContractMember = {
	...monthlyMember,
	salary_type: 'contract',
	salary_profile: {
		pay_basis: 'monthly',
		monthly_earnings: '31500.00',
		is_manual_override: 0,
		// Explicit zero TDS decision (#512): missing evidence would block.
		tds_percentage: '0.00',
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

		expect(mocks.loadPayrollTime).toHaveBeenCalledWith(7, '2026-02', executor);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.net_pay).toBe(31500);
		expect(draft.calculation_snapshot?.monthly_preview).not.toBeNull();
		expect(draft.calculation_snapshot?.overtime_preview).not.toBeNull();
		// The stored legacy column is retired: the priced terms carry null.
		expect(
			draft.calculation_snapshot?.pay_terms.overtime_rate ?? null
		).toBeNull();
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
					tds_percentage: '0.00',
				},
			},
			'2026-02-01'
		);

		expect(draft.status).toBe('ready');
		// 24 working days x 8h at ₹200, no overtime.
		expect(draft.slip?.total_earnings).toBe(38400);
		expect(draft.calculation_snapshot?.monthly_preview).toBeNull();
	});

	it('keeps actual logged hours but pays only qualifying overtime', async () => {
		const time = februaryTime();
		mocks.loadPayrollTime.mockResolvedValue({
			...time,
			days: time.days.map((day) =>
				day.date === '2026-02-02' ? { ...day, minutes: 599 } : day
			),
		});
		const draft = await loadPayrollDraftCalculation(
			executor as never,
			{
				...monthlyMember,
				salary_type: 'hourly',
				salary_profile: {
					pay_basis: 'hourly',
					hourly_wage: '200.00',
					overtime_rate: '900.00',
					tds_percentage: '0.00',
				},
			},
			'2026-02-01'
		);

		expect(draft.status).toBe('ready');
		// 119 excess minutes stay recorded in Logged Hours but are unpaid;
		// the retired ₹900 Overtime rate is ignored in favour of ₹200.
		expect(draft.slip).toMatchObject({
			total_earnings: 38400,
			hourly_rate: 200,
			ot_rate: 200,
			basis_hours: 192,
			logged_hours: 193.98,
		});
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

	it('resolves period tax evidence from the executor and prices the slab (#512)', async () => {
		// HR opening through September 2026 plus ₹180000 monthly earnings
		// reproduces the pinned midyear case: TDS ₹23120 for October.
		mocks.loadPayrollTime.mockResolvedValue({
			month: '2026-10',
			days: Array.from({ length: 31 }, (_, index) =>
				classifiedDay(`2026-10-${String(index + 1).padStart(2, '0')}`)
			),
			employment: { start: '2026-04-01', end: null, invalid: false },
			blockers: [],
		});
		const taxExecutor = {
			query: vi.fn(async (sql: string) => {
				if (sql.includes('payroll_tax_openings')) {
					return [
						[
							{
								tax_slab_name: null,
								opening_taxable_earnings: '960000.00',
								opening_tax_deducted: '62000.00',
								other_incomes: '0.00',
								opening_through_month: '2026-09-01',
								note: null,
								recorded_by: 9,
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
		};
		const draft = await loadPayrollDraftCalculation(
			taxExecutor as never,
			{
				...monthlyMember,
				employment_start: '2026-04-01',
				salary_profile: {
					...monthlyMember.salary_profile,
					monthly_earnings: '180000.00',
					tds_percentage: null,
				},
			},
			'2026-10-01'
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(23120);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'slab',
			tax_period_start: '2026-04-01',
			opening_taxable_earnings: 960000,
			opening_tax_deducted: 62000,
			remaining_sub_periods: 6,
		});
	});

	it('blocks a monthly draft when no tax evidence or decision is recorded (#512)', async () => {
		const draft = await loadPayrollDraftCalculation(
			executor as never,
			{
				...monthlyMember,
				salary_profile: {
					...monthlyMember.salary_profile,
					tds_percentage: null,
				},
			},
			'2026-02-01'
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'income_tax_evidence_missing' }),
			])
		);
	});

	it('preserves a supplied income_tax alias without reading evidence tables', async () => {
		const taxExecutor = {
			query: vi.fn(async (sql: string) => {
				if (sql.includes('payroll_tax_openings')) {
					throw new Error('evidence tables must not be read');
				}
				return [[], undefined];
			}),
		};
		const draft = await loadPayrollDraftCalculation(
			taxExecutor as never,
			monthlyMember,
			'2026-02-01',
			{ income_tax: { tds: 4321, tds_percentage: 5 } }
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(4321);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'supplied',
			tds_percentage: 5,
		});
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

	it('prices office Contract pay by calendar coverage without classified time (#518)', async () => {
		// The time source is down: calendar-only office pay must neither
		// fail nor skip, and must not invent attendance to price itself.
		mocks.loadPayrollTime.mockRejectedValue(new Error('timesheet down'));

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			{ ...officeContractMember, employment_start: '2026-02-15' },
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('ready');
		// 14 of February's 28 calendar days covered: ₹31,500 × 14/28.
		expect(draft.slip?.total_earnings).toBe(15750);
		expect(draft.calculation_snapshot?.salary_profile).toMatchObject({
			salary_type: 'contract',
		});
		expect(draft.calculation_snapshot?.time_evidence.days).toEqual([]);
		// Covered days are payable, but no attendance was recorded.
		expect(draft.slip?.attendance).toMatchObject({
			days_present: 0,
			payable_days: 14,
			has_attendance_data: false,
		});
	});

	it('still blocks an hourly Contract draft when classified time is unavailable (#518/#520)', async () => {
		mocks.loadPayrollTime.mockRejectedValue(new Error('timesheet down'));

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			{
				...officeContractMember,
				salary_profile: {
					pay_basis: 'hourly',
					hourly_wage: '200.00',
					tds_percentage: '0.00',
				},
			},
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).toHaveBeenCalled();
		expect(draft.status).toBe('blocked');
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
			{
				...monthlyMember,
				employee_id: 8,
				name: 'Legacy Person',
				profile_id: 4,
			},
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
			{
				employee_id: 8,
				employee_name: 'Legacy Person',
				reason: 'missing_snapshot',
			},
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
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'adjustments_changed',
			},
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

	it('flags a draft priced with a legacy overtime rate', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		const snapshot = current.calculation_snapshot as unknown as Record<
			string,
			unknown
		>;
		const legacy = {
			...snapshot,
			pay_terms: {
				...((snapshot.pay_terms ?? {}) as Record<string, unknown>),
				overtime_rate: 300,
			},
		};

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			[monthlyMember],
			[{ employee_id: 7, name: 'Asha Rao', calculation_snapshot: legacy }]
		);

		expect(stale).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'terms_changed' },
		]);
	});

	it('flags a slip stale when tax evidence cannot be read (#512)', async () => {
		const opening = {
			tax_slab_name: null,
			opening_taxable_earnings: '0.00',
			opening_tax_deducted: '0.00',
			other_incomes: '0.00',
			tds_exempt: 0,
			opening_through_month: '2026-01-01',
			note: null,
			recorded_by: 9,
		};
		const okExecutor = {
			query: vi.fn(async (sql: string) =>
				sql.includes('payroll_tax_openings')
					? [[opening], undefined]
					: [[], undefined]
			),
		};
		const slabMember = {
			...monthlyMember,
			salary_profile: {
				...monthlyMember.salary_profile,
				tds_percentage: null,
			},
		};
		const current = await loadPayrollDraftCalculation(
			okExecutor as never,
			slabMember,
			'2026-02-01'
		);
		expect(current.calculation_snapshot?.income_tax).toMatchObject({
			method: 'slab',
		});

		const failingExecutor = {
			query: vi.fn(async (sql: string) => {
				if (sql.includes('payroll_tax_openings')) {
					throw new Error('evidence table unavailable');
				}
				return [[], undefined];
			}),
		};
		const stale = await loadStalePayrollEmployees(
			failingExecutor as never,
			'2026-02-01',
			[slabMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(stale).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'income_tax_changed',
			},
		]);
	});

	it('flags a slip stale when classified time cannot be loaded (#514)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));

		const stale = await loadStalePayrollEmployees(
			executor as never,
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
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'time_changed' },
		]);
	});

	it('flags a slip stale when pending adjustments cannot be loaded (#514)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01',
			{ adjustments: [] }
		);
		const failingExecutor = {
			execute: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM payroll_adjustments')) {
					throw new Error('adjustments unavailable');
				}
				return [[], undefined];
			}),
			query: vi.fn(async () => [[], undefined]),
		};

		const stale = await loadStalePayrollEmployees(
			failingExecutor as never,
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
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'adjustments_changed',
			},
		]);
	});

	it('flags a slip when the recorded tax opening figure changes (#512)', async () => {
		const opening = {
			tax_slab_name: null,
			opening_taxable_earnings: '0.00',
			opening_tax_deducted: '0.00',
			other_incomes: '0.00',
			opening_through_month: '2026-01-01',
			note: null,
			recorded_by: 9,
		};
		const taxExecutor = {
			query: vi.fn(async (sql: string) => {
				if (sql.includes('payroll_tax_openings')) {
					return [[opening], undefined];
				}
				return [[], undefined];
			}),
		};
		const slabMember = {
			...monthlyMember,
			salary_profile: {
				...monthlyMember.salary_profile,
				tds_percentage: null,
			},
		};
		const current = await loadPayrollDraftCalculation(
			taxExecutor as never,
			slabMember,
			'2026-02-01'
		);
		expect(current.calculation_snapshot?.income_tax).toMatchObject({
			method: 'slab',
		});

		opening.opening_tax_deducted = '500.00';
		const stale = await loadStalePayrollEmployees(
			taxExecutor as never,
			'2026-02-01',
			[slabMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(stale).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'income_tax_changed',
			},
		]);
	});

	it('keeps an office Contract draft current when classified time is unavailable, but flags a moved employment window (#518)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			officeContractMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');
		const slip = {
			employee_id: 7,
			name: 'Asha Rao',
			calculation_snapshot: current.calculation_snapshot,
		};

		// Time source down: readiness must not load it for this draft.
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));
		mocks.loadPayrollTime.mockClear();
		expect(
			await loadStalePayrollEmployees(
				executor as never,
				'2026-02-01',
				[officeContractMember],
				[slip]
			)
		).toEqual([]);
		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();

		// The employment window still decides calendar coverage.
		expect(
			await loadStalePayrollEmployees(
				executor as never,
				'2026-02-01',
				[{ ...officeContractMember, employment_start: '2026-02-15' }],
				[slip]
			)
		).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'time_changed' },
		]);
	});

	it('still flags an office Contract draft when a traced adjustment lands afterwards (#518)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			officeContractMember,
			'2026-02-01',
			{ adjustments: [] }
		);
		expect(current.status).toBe('ready');
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));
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
			[officeContractMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(stale).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'adjustments_changed',
			},
		]);
	});
});
