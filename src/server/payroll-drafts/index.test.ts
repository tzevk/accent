import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	loadPayrollTime: vi.fn(),
	readClientDeploymentForMonth: vi.fn(),
}));

vi.mock('@/server/payroll-time', () => ({
	loadPayrollTime: mocks.loadPayrollTime,
}));

vi.mock('@/server/client-deployments', () => ({
	readClientDeploymentForMonth: mocks.readClientDeploymentForMonth,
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

const deployedMember = {
	...monthlyMember,
	salary_type: 'hourly',
	salary_profile: {
		pay_basis: 'hourly',
		hourly_wage: '250.00',
		tds_percentage: '0.00',
	},
};

/** One #519 contract-read month view for employee 7 in February 2026. */
function deploymentMonth(overrides: Record<string, unknown> = {}) {
	return {
		employee_id: 7,
		project_id: 9,
		deployment_id: 5,
		start_month: '2026-01-01',
		end_month: null,
		work_year: 2026,
		work_month: 2,
		month_key: '2026-02',
		state: 'confirmed',
		hours: 160,
		explicit_zero: false,
		report_id: 21,
		revision: 1,
		version: 1,
		fingerprint: 'fp-report-21',
		entered_by: 3,
		entered_at: '2026-03-01 10:00:00',
		confirmed_by: 2,
		confirmed_at: '2026-03-02 10:00:00',
		updated_at: '2026-03-02 10:00:00',
		...overrides,
	};
}

const executor = { query: vi.fn(async () => [[], undefined]) };

describe('loadPayrollDraftCalculation', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.loadPayrollTime.mockResolvedValue(februaryTime());
		// No deployment by default: existing regular drafts price unchanged.
		mocks.readClientDeploymentForMonth.mockResolvedValue(null);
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

	it('keeps actual logged hours and pays every overtime minute', async () => {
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
		// 119 excess minutes are paid; the retired ₹900 Overtime rate is
		// ignored in favour of ₹200/hour.
		expect(draft.slip).toMatchObject({
			total_earnings: 38797,
			hourly_rate: 200,
			ot_rate: 200,
			basis_hours: 193.9833,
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
			adjustmentExecutor.execute.mock.calls.some((call) =>
				String(call[0]).includes('payroll_adjustments')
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

	it('prices a confirmed deployment month without loading classified time (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		// The classified-time source is down: deputation must neither fail
		// nor consult it.
		mocks.loadPayrollTime.mockRejectedValue(new Error('timesheet down'));

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(mocks.readClientDeploymentForMonth).toHaveBeenCalledWith(
			executor,
			7,
			'2026-02'
		);
		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('ready');
		// 160 confirmed hours × ₹250 hourly wage.
		expect(draft.slip).toMatchObject({
			total_earnings: 40000,
			net_pay: 40000,
			hourly_rate: 250,
			ot_rate: 250,
			logged_hours: 160,
		});
		expect(draft.calculation_snapshot?.deputation).toEqual({
			deployment_id: 5,
			project_id: 9,
			report_id: 21,
			report_fingerprint: 'fp-report-21',
			confirmed_hours: 160,
			work_month: '2026-02-01',
		});
	});

	it('keeps normal payroll when only Project Manhours rows exist and no Client Deployment covers the month', async () => {
		const projectExecutor = {
			query: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM projects')) {
					return [
						[
							{
								project_id: 13,
								project_manhours_list: JSON.stringify([
									{
										employee_id: '7',
										source_employee_id: 7,
										monthly_hours: { feb: 160 },
									},
								]),
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
		};

		const draft = await loadPayrollDraftCalculation(
			projectExecutor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(mocks.readClientDeploymentForMonth).toHaveBeenCalledWith(
			projectExecutor,
			7,
			'2026-02'
		);
		expect(mocks.loadPayrollTime).toHaveBeenCalledWith(
			7,
			'2026-02',
			projectExecutor
		);
		expect(
			projectExecutor.query.mock.calls.some((call) =>
				String(call[0]).includes('FROM projects')
			)
		).toBe(false);
		expect(draft.status).toBe('ready');
		expect(draft.calculation_snapshot?.deputation).toBeUndefined();
		// 24 working days × 8h × ₹250 per hour.
		expect(draft.slip).toMatchObject({
			total_earnings: 48000,
			hourly_rate: 250,
			logged_hours: 192,
		});
	});

	it('blocks a deployed month with no client report instead of pricing time (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({
				state: 'missing',
				hours: null,
				report_id: null,
				revision: null,
				version: null,
				fingerprint: null,
				entered_by: null,
				entered_at: null,
				confirmed_by: null,
				confirmed_at: null,
			})
		);

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'client_deployment_report_missing',
				}),
			])
		);
	});

	it('blocks a deployed month whose client hours are unconfirmed (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({ state: 'unconfirmed', confirmed_at: null })
		);

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'client_deployment_report_unconfirmed',
				}),
			])
		);
	});

	it('prices an explicit confirmed zero as a deputation slip (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({ hours: 0, explicit_zero: true })
		);

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({ total_earnings: 0, net_pay: 0 });
		expect(draft.calculation_snapshot?.deputation).toMatchObject({
			report_id: 21,
			confirmed_hours: 0,
		});
	});

	it('blocks a deployed monthly agreement with no hourly wage by name (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'hourly_wage_missing' }),
			])
		);
	});

	it('blocks by name when the deployment read itself fails (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockRejectedValue(
			new Error('deployments down')
		);

		const draft = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual([
			expect.objectContaining({ code: 'client_deployment_unavailable' }),
		]);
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
		mocks.readClientDeploymentForMonth.mockResolvedValue(null);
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

	it('stales a regular draft when a deployment newly covers the month (#520)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');

		// A deployment now covers the month: the regular-priced draft is
		// stale, and classified time is not consulted to decide it.
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));
		mocks.loadPayrollTime.mockClear();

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

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(stale).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);
	});

	it('keeps a deputation draft current while the confirmed report is unchanged (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		const current = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');

		// Same confirmed report: current, and no classified time is loaded
		// even though the time source is now failing.
		mocks.loadPayrollTime.mockRejectedValue(new Error('time unavailable'));
		mocks.loadPayrollTime.mockClear();

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			[deployedMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: current.calculation_snapshot,
				},
			]
		);

		expect(mocks.loadPayrollTime).not.toHaveBeenCalled();
		expect(stale).toEqual([]);
	});

	it('stales a deputation draft when the confirmed report changes (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		const current = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');

		// The report was edited and reconfirmed: new fingerprint, new hours.
		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({
				hours: 161,
				revision: 2,
				version: 2,
				fingerprint: 'fp-report-21-revised',
			})
		);

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			[deployedMember],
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
				reason: 'deputation_changed',
			},
		]);
	});

	it('stales a deputation draft fail-closed when the deployment read fails (#520)', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		const current = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');

		mocks.readClientDeploymentForMonth.mockRejectedValue(
			new Error('deployments down')
		);

		const stale = await loadStalePayrollEmployees(
			executor as never,
			'2026-02-01',
			[deployedMember],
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
				reason: 'deputation_changed',
			},
		]);
	});

	it('stales a regular draft fail-closed when the deployment read fails (#520)', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');

		// A failed deployment read is unavailable evidence, never the
		// explicit no-deployment `null` that keeps a regular draft current.
		mocks.readClientDeploymentForMonth.mockRejectedValue(
			new Error('deployments down')
		);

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
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);
	});

	it('keeps a regular draft current when only Project Manhours rows exist and never reads projects', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');
		const projectExecutor = {
			query: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM projects')) {
					return [
						[
							{
								project_id: 13,
								project_manhours_list: JSON.stringify([
									{
										employee_id: '7',
										source_employee_id: 7,
										monthly_hours: { feb: 160 },
									},
								]),
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
		};

		const stale = await loadStalePayrollEmployees(
			projectExecutor as never,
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

		expect(
			projectExecutor.query.mock.calls.some((call) =>
				String(call[0]).includes('FROM projects')
			)
		).toBe(false);
		expect(stale).toEqual([]);
	});

	it('stales a historical Project Manhours-stamped draft when no Client Deployment covers the month', async () => {
		const current = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		expect(current.status).toBe('ready');
		const snapshot = current.calculation_snapshot as unknown as Record<
			string,
			unknown
		>;
		const oldFallbackSlip = {
			...snapshot,
			deputation: {
				deployment_id: 13,
				project_id: 13,
				report_id: 13,
				report_fingerprint: `project-manhours:${'a'.repeat(64)}`,
				confirmed_hours: 160,
				work_month: '2026-02-01',
			},
		};
		const projectExecutor = {
			query: vi.fn(async (sql: string) => {
				if (String(sql).includes('FROM projects')) {
					return [
						[
							{
								project_id: 13,
								project_manhours_list: JSON.stringify([
									{
										employee_id: '7',
										source_employee_id: 7,
										monthly_hours: { feb: 160 },
									},
								]),
							},
						],
						undefined,
					];
				}
				return [[], undefined];
			}),
		};

		const stale = await loadStalePayrollEmployees(
			projectExecutor as never,
			'2026-02-01',
			[monthlyMember],
			[
				{
					employee_id: 7,
					name: 'Asha Rao',
					calculation_snapshot: oldFallbackSlip,
				},
			]
		);

		expect(
			projectExecutor.query.mock.calls.some((call) =>
				String(call[0]).includes('FROM projects')
			)
		).toBe(false);
		expect(stale).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);
	});

	it('stales regular and confirmed deputation drafts when client hours are only recorded, not confirmed', async () => {
		mocks.readClientDeploymentForMonth.mockResolvedValue(deploymentMonth());
		const deputation = await loadPayrollDraftCalculation(
			executor as never,
			deployedMember,
			'2026-02-01'
		);
		expect(deputation.status).toBe('ready');
		mocks.readClientDeploymentForMonth.mockResolvedValue(null);
		const regular = await loadPayrollDraftCalculation(
			executor as never,
			monthlyMember,
			'2026-02-01'
		);
		expect(regular.status).toBe('ready');

		// Recorded but not HR-confirmed: neither a stamped deputation slip nor
		// a regular slip may pass the stale check and publish.
		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({ state: 'unconfirmed', confirmed_at: null })
		);

		expect(
			await loadStalePayrollEmployees(
				executor as never,
				'2026-02-01',
				[deployedMember],
				[
					{
						employee_id: 7,
						name: 'Asha Rao',
						calculation_snapshot: deputation.calculation_snapshot,
					},
				]
			)
		).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);

		mocks.readClientDeploymentForMonth.mockResolvedValue(
			deploymentMonth({ state: 'unconfirmed', confirmed_at: null })
		);
		expect(
			await loadStalePayrollEmployees(
				executor as never,
				'2026-02-01',
				[monthlyMember],
				[
					{
						employee_id: 7,
						name: 'Asha Rao',
						calculation_snapshot: regular.calculation_snapshot,
					},
				]
			)
		).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);
	});
});
