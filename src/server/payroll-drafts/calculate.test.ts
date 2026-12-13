import { describe, expect, it } from 'vitest';
import {
	calculatePayrollDraft,
	findStalePayrollEmployees,
	payrollTimeFingerprint,
	staleReasonForSlip,
	type PayrollDraftInput,
} from './calculate';

/** One classified Timesheet Report day, as `loadPayrollTime` returns it. */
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

function monthDays(
	monthKey: string,
	overridesByDate: Record<string, Record<string, unknown>> = {}
) {
	const [year, month] = monthKey.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return Array.from({ length: lastDay }, (_, index) => {
		const date = `${monthKey}-${String(index + 1).padStart(2, '0')}`;
		return classifiedDay(date, overridesByDate[date] ?? {});
	});
}

function baseInput(overrides: Partial<PayrollDraftInput> = {}): PayrollDraftInput {
	return {
		month: '2026-02-01',
		employee_id: 7,
		employee_name: 'Asha Rao',
		profile_id: 3,
		profile_source: 'employee_salary_profile',
		salary_type: 'monthly',
		employment_start: '2026-01-01',
		employment_end: null,
		profile: {
			pay_basis: 'monthly',
			monthly_earnings: 31500,
			overtime_rate: 300,
			is_manual_override: 0,
			pf_applicable: 0,
			esic_applicable: 0,
			pt_applicable: 0,
			mlwf_applicable: 0,
			retention_applicable: 0,
			bonus_applicable: 0,
			monthly_bonus: 0,
			incentive_applicable: 0,
			insurance_applicable: 0,
		},
		monthlyComponents: [
			{
				code: 'monthly_earnings',
				label: 'Monthly earnings',
				amount: 31500,
				depends_on_payment_days: true,
			},
		],
		days: monthDays('2026-02'),
		...overrides,
	} as PayrollDraftInput;
}

describe('calculatePayrollDraft — monthly basis', () => {
	it('prices the prorated monthly preview with no invented CTC amount', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					employer_cost: 999999,
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.blockers).toEqual([]);
		expect(draft.slip).toMatchObject({
			month: '2026-02-01',
			employee_id: 7,
			ctc_used: 0,
			total_earnings: 31500,
			total_deductions: 0,
			net_pay: 31500,
			payment_status: 'pending',
		});
		expect(draft.slip?.attendance).toMatchObject({
			standard_working_days: 24,
			payable_days: 24,
		});
		const snapshot = draft.calculation_snapshot;
		expect(snapshot).toMatchObject({
			version: 1,
			month: '2026-02-01',
			employee_id: 7,
			pay_basis: 'monthly',
			salary_profile: { id: 3, source: 'employee_salary_profile' },
			pay_terms: { pay_basis: 'monthly', monthly_earnings: 31500 },
			allowances: [],
			recoveries: [],
			adjustments: [],
			totals: { total_earnings: 31500, net_pay: 31500 },
		});
		expect(snapshot?.time_evidence.fingerprint).toEqual(
			expect.any(String)
		);
		expect(snapshot?.monthly_preview?.monthly_earnings_prorated).toBe(31500);
	});

	it('adds overtime on top of monthly earnings at the full overtime rate', () => {
		// 2026-02-02 is a Monday with 600 project minutes: 120 overtime minutes.
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 600,
				regular_minutes: 480,
				overtime_minutes: 120,
				evidence: {
					attendance: null,
					employment_start: null,
					employment_end: null,
					projects: [
						{
							project_code: 'P1',
							project_name: 'Project',
							activity_name: 'Work',
							minutes: 600,
						},
					],
				},
			}),
		});
		const draft = calculatePayrollDraft(baseInput({ days }));

		expect(draft.status).toBe('ready');
		// 2 overtime hours at ₹300 = ₹600 on top of ₹31,500.
		expect(draft.slip?.total_earnings).toBe(32100);
		expect(draft.slip?.ot_rate).toBe(300);
		expect(draft.calculation_snapshot?.earnings.overtime_amount).toBe(600);
	});

	it('blocks when overtime exists but no overtime rate is recorded', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 600,
				overtime_minutes: 120,
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				days,
				profile: { pay_basis: 'monthly', monthly_earnings: 31500 },
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'overtime_rate_missing' }),
			])
		);
	});

	it('blocks missing attendance instead of assuming a payable day', () => {
		const days = monthDays('2026-02', {
			'2026-02-03': classifiedDay('2026-02-03', {
				attendance_status: null,
			}),
		});
		const draft = calculatePayrollDraft(baseInput({ days }));

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'missing_attendance' }),
			])
		);
	});

	it('adds profile other allowances once, and never twice in override mode', () => {
		const withAllowance = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					is_manual_override: 0,
					other_allowances: 5000,
				},
			})
		);
		expect(withAllowance.slip?.total_earnings).toBe(36500);
		expect(withAllowance.calculation_snapshot?.allowances).toEqual([
			{ code: 'other_allowances', label: 'Other allowances', amount: 5000 },
		]);

		const override = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 30000,
					overtime_rate: 300,
					is_manual_override: 1,
					basic: 20000,
					other_allowances: 10000,
				},
				monthlyComponents: [
					{
						code: 'basic',
						label: 'Basic',
						amount: 20000,
						depends_on_payment_days: true,
					},
					{
						code: 'other_allowances',
						label: 'Other allowances',
						amount: 10000,
						depends_on_payment_days: true,
					},
				],
			})
		);
		expect(override.status).toBe('ready');
		expect(override.slip?.total_earnings).toBe(30000);
		expect(override.slip?.basic).toBe(20000);
		expect(override.slip?.other_allowances).toBe(10000);
		expect(override.calculation_snapshot?.allowances).toEqual([]);
	});
});

describe('calculatePayrollDraft — hourly basis', () => {
	it('prices regular and overtime minutes exactly once at the agreed rates', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 600,
				overtime_minutes: 120,
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: {
					pay_basis: 'hourly',
					hourly_wage: 200,
					overtime_rate: 300,
				},
				monthlyComponents: [],
				days,
			})
		);

		expect(draft.status).toBe('ready');
		// 24 working days x 8 regular hours at ₹200 = ₹38,400; 2 OT hours at ₹300 = ₹600.
		expect(draft.slip).toMatchObject({
			total_earnings: 39000,
			hourly_rate: 200,
			ot_rate: 300,
			net_pay: 39000,
		});
		expect(draft.calculation_snapshot).toMatchObject({
			pay_basis: 'hourly',
			monthly_preview: null,
			earnings: {
				hourly_regular_amount: 38400,
				hourly_overtime_amount: 600,
				hourly_total_amount: 39000,
			},
		});
	});

	it('blocks unconfirmed fallback time instead of pricing candidate minutes', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				source: 'attendance_fallback',
				minutes: null,
				candidate_minutes: 480,
				regular_minutes: null,
				overtime_minutes: null,
				blocker: {
					code: 'fallback_unconfirmed',
					message: 'Fallback minutes need HR confirmation',
				},
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: { pay_basis: 'hourly', hourly_wage: 200, overtime_rate: 300 },
				monthlyComponents: [],
				days,
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'fallback_unconfirmed' }),
			])
		);
	});
});

describe('calculatePayrollDraft — explicit terms, never CTC', () => {
	it('blocks a legacy CTC-only profile by name', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: { employer_cost: 30000, gross_salary: 30000 },
				monthlyComponents: [],
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pay_basis_missing' }),
			])
		);
	});

	it('blocks conflicting pay terms', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					hourly_wage: 200,
					overtime_rate: 300,
				},
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pay_basis_conflicting' }),
			])
		);
	});

	it('blocks a monthly basis with no monthly earnings amount', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: { pay_basis: 'monthly', overtime_rate: 300 },
				monthlyComponents: [],
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'missing_monthly_earnings' }),
			])
		);
	});
});

describe('calculatePayrollDraft — allowances, recoveries and adjustments', () => {
	it('adds an included bonus once and omits it when not included', () => {
		const profile = {
			pay_basis: 'monthly',
			monthly_earnings: 31500,
			overtime_rate: 300,
			bonus_applicable: 1,
			bonus: 2000,
		};
		const included = calculatePayrollDraft(
			baseInput({ profile, includeBonus: true })
		);
		const excluded = calculatePayrollDraft(
			baseInput({ profile, includeBonus: false })
		);

		expect(included.slip?.total_earnings).toBe(33500);
		expect(included.slip?.bonus).toBe(2000);
		expect(excluded.slip?.total_earnings).toBe(31500);
		expect(excluded.slip?.bonus).toBe(0);
	});

	it('deducts loan recovery, advance and other deductions once', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					loan_active: 1,
					loan_amount_per_month: 1000,
					advance_active: 1,
					advance_amount: 500,
					other_deductions: 200,
				},
			})
		);

		expect(draft.slip).toMatchObject({
			loan_recovery: 1000,
			advance_deduction: 500,
			other_deductions: 1700,
			total_deductions: 1700,
			net_pay: 29800,
		});
		expect(draft.calculation_snapshot?.recoveries).toEqual([
			{ code: 'loan_recovery', label: 'Loan recovery', amount: 1000 },
			{ code: 'advance_deduction', label: 'Advance deduction', amount: 500 },
			{ code: 'other_deductions', label: 'Other deductions', amount: 200 },
		]);
	});

	it('applies a signed adjustment once through the seam', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				adjustments: [{ code: 'correction', label: 'Correction', amount: -500 }],
			})
		);

		expect(draft.slip?.total_earnings).toBe(31000);
		expect(draft.slip?.net_pay).toBe(31000);
		expect(draft.slip?.adjustment_amount).toBe(-500);
		expect(draft.calculation_snapshot?.totals.adjustment_amount).toBe(-500);
		expect(draft.calculation_snapshot?.adjustments).toEqual([
			expect.objectContaining({
				code: 'correction',
				label: 'Correction',
				amount: -500,
			}),
		]);
	});

	it('prices traced adjustments of both signs once and keeps the trace on the snapshot (#515)', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				adjustments: [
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
					{
						code: 'payroll_adjustment',
						label: 'Payroll adjustment',
						amount: -250,
						adjustment_id: 42,
						original_slip_id: 98,
						target_month: '2026-02-01',
						reason: 'Advance recovered twice',
						created_by: 5,
					},
				],
			})
		);

		expect(draft.status).toBe('ready');
		// ₹31,500 agreed earnings + ₹1,000 − ₹250, each adjustment once.
		expect(draft.slip?.total_earnings).toBe(32250);
		expect(draft.slip?.adjustment_amount).toBe(750);
		expect(draft.slip?.other_deductions).toBe(0);
		expect(draft.calculation_snapshot?.totals.adjustment_amount).toBe(750);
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
			{
				code: 'payroll_adjustment',
				label: 'Payroll adjustment',
				amount: -250,
				adjustment_id: 42,
				original_slip_id: 98,
				target_month: '2026-02-01',
				reason: 'Advance recovered twice',
				created_by: 5,
			},
		]);
	});
});

describe('calculatePayrollDraft — statutory seam', () => {
	it('prices PF from the recorded Basic+DA wage base and PT from earnings, and ESIC only within its ceiling', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					is_manual_override: 1,
					da: 18900,
					hra: 6300,
					conveyance: 3150,
					call_allowance: 3150,
					pf_applicable: 1,
					esic_applicable: 1,
					pt_applicable: 1,
				},
				monthlyComponents: [
					{
						code: 'da',
						label: 'DA',
						amount: 18900,
						depends_on_payment_days: true,
					},
					{
						code: 'hra',
						label: 'HRA',
						amount: 6300,
						depends_on_payment_days: true,
					},
					{
						code: 'conveyance',
						label: 'Conveyance',
						amount: 3150,
						depends_on_payment_days: true,
					},
					{
						code: 'call_allowance',
						label: 'Call allowance',
						amount: 3150,
						depends_on_payment_days: true,
					},
				],
			})
		);

		// Recorded Basic+DA ₹18,900 capped at the ₹15,000 wage ceiling:
		// employee and employer PF are both 12% = ₹1,800 (the employer
		// total is rounded once, not as 551 + 1,250). ESIC: earnings
		// ₹31,500 exceed the ₹21,000 ceiling, so zero. PT above ₹10,000 = ₹200.
		expect(draft.slip).toMatchObject({
			pf_employee: 1800,
			esic_employee: 0,
			pt: 200,
			total_deductions: 2000,
			net_pay: 29500,
			pf_employer: 1800,
			pf_admin: 75,
			edli: 75,
			total_employer_contributions: 1950,
		});
		expect(draft.calculation_snapshot?.statutory).toMatchObject({
			pf_employee: 1800,
			pt: 200,
		});
	});

	it('prices PF from recorded Basic+DA and ESIC/PT from earnings on the override component basis', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 12000,
					overtime_rate: 300,
					is_manual_override: 1,
					basic: 9000,
					hra: 3000,
					pf_applicable: 1,
					esic_applicable: 1,
					pt_applicable: 1,
				},
				monthlyComponents: [
					{
						code: 'basic',
						label: 'Basic',
						amount: 9000,
						depends_on_payment_days: true,
					},
					{
						code: 'hra',
						label: 'HRA',
						amount: 3000,
						depends_on_payment_days: true,
					},
				],
			})
		);

		// PF wage base is the recorded Basic ₹9,000 (no DA recorded):
		// employee and employer PF are 12% = ₹1,080 — not 12% of the
		// ₹12,000 earnings. ESIC and PT price from earnings: ESIC is
		// within its ₹21,000 ceiling (employee 0.75% = ₹90, employer
		// 3.25% = ₹390) and PT is ₹200. Gratuity stays on Basic:
		// 4.81% of ₹9,000 = ₹433.
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			pf_employee: 1080,
			esic_employee: 90,
			pt: 200,
			total_deductions: 1370,
			net_pay: 10630,
			pf_employer: 1080,
			esic_employer: 390,
			pf_admin: 45,
			edli: 45,
			total_employer_contributions: 1993,
		});
	});

	it('blocks PF when no Basic or DA component is recorded instead of guessing a wage base', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pf_applicable: 1,
				},
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pf_wage_base_missing' }),
			])
		);
	});

	it('blocks PF on an unsupported wage ceiling instead of pricing it', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pf_applicable: 1,
					pf_wage_ceiling: '20000',
				},
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pf_wage_ceiling_unsupported' }),
			])
		);
	});

	it('uses a supplied statutory result instead of the built-in rules', () => {
		const statutory = {
			pf_employee: 123,
			esic_employee: 0,
			pt: 0,
			mlwf: 0,
			retention: 0,
			lwf: 0,
			pf_employer: 456,
			esic_employer: 0,
			mlwf_employer: 0,
			insurance: 0,
			gratuity: 0,
			pf_admin: 0,
			edli: 0,
		};
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pf_applicable: 1,
				},
				statutory,
			})
		);

		expect(draft.slip?.pf_employee).toBe(123);
		expect(draft.slip?.net_pay).toBe(31377);
	});

	it('blocks MLWF in June when no MLWF amount is recorded', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-06-01',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					mlwf_applicable: 1,
				},
				days: monthDays('2026-06'),
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'mlwf_amount_missing' }),
			])
		);
	});

	it('blocks a contract draft with no income-tax evidence instead of inventing a rate', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
				},
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'income_tax_evidence_missing' }),
			])
		);
	});

	it('prices an explicit TDS percentage for a contract draft', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					tds_percentage: 10,
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(3150);
		expect(draft.calculation_snapshot?.income_tax).toEqual({
			tds: 3150,
			tds_percentage: 10,
		});
	});
});

describe('stale draft detection', () => {
	const member = {
		employee_id: 7,
		name: 'Asha Rao',
		profile_id: 3,
		profile_source: 'employee_salary_profile',
		salary_profile: {
			pay_basis: 'monthly',
			monthly_earnings: 31500,
			overtime_rate: 300,
			effective_from: '2026-01-01',
			effective_to: null,
		},
	};

	it('reports no stale reason for a slip priced from the current inputs', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: member.salary_profile,
			})
		);
		const fingerprint = payrollTimeFingerprint(draft.calculation_snapshot?.time_evidence.days ?? [], {
			month: '2026-02-01',
			employmentStart: '2026-01-01',
			employmentEnd: null,
		});

		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: draft.calculation_snapshot },
				currentTimeFingerprint: fingerprint,
			})
		).toBeNull();
	});

	it('names missing, unsupported, agreement, terms and time changes in priority order', () => {
		const draft = calculatePayrollDraft(baseInput({ profile: member.salary_profile }));
		const snapshot = draft.calculation_snapshot as Record<string, unknown>;

		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: null },
			})
		).toBe('missing_snapshot');
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: 'not json' },
			})
		).toBe('missing_snapshot');
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: { ...snapshot, version: 2 } },
			})
		).toBe('snapshot_version_unsupported');
		expect(
			staleReasonForSlip({
				member: { ...member, profile_id: 99 },
				slip: { calculation_snapshot: snapshot },
			})
		).toBe('agreement_changed');
		expect(
			staleReasonForSlip({
				member: {
					...member,
					salary_profile: { ...member.salary_profile, monthly_earnings: 32000 },
				},
				slip: { calculation_snapshot: snapshot },
			})
		).toBe('terms_changed');
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: snapshot },
				currentTimeFingerprint: 'a-different-fingerprint',
			})
		).toBe('time_changed');
	});

	it('lists stale employees sorted by employee id with their names', () => {
		const draft = calculatePayrollDraft(baseInput({ profile: member.salary_profile }));
		const members = [
			{ ...member, employee_id: 9, name: 'Second Person', profile_id: 9 },
			member,
		];
		const slips = [
			{
				employee_id: 9,
				name: 'Second Person',
				calculation_snapshot: draft.calculation_snapshot,
			},
			{ employee_id: 7, name: 'Asha Rao', calculation_snapshot: null },
		];

		expect(findStalePayrollEmployees({ members, slips })).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'missing_snapshot' },
			{
				employee_id: 9,
				employee_name: 'Second Person',
				reason: 'agreement_changed',
			},
		]);
	});

	it('names a draft stale when a traced adjustment lands after it was priced (#515)', () => {
		const priced = calculatePayrollDraft(
			baseInput({
				profile: member.salary_profile,
				adjustments: [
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
				],
			})
		);
		const unadjusted = calculatePayrollDraft(
			baseInput({ profile: member.salary_profile })
		);

		// A pending adjustment the snapshot never priced makes the draft stale.
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: unadjusted.calculation_snapshot },
				pendingAdjustmentIds: [41],
			})
		).toBe('adjustments_changed');
		// The same adjustment already priced into the snapshot is current.
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: priced.calculation_snapshot },
				pendingAdjustmentIds: [41],
			})
		).toBeNull();
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: priced.calculation_snapshot },
				pendingAdjustmentIds: [],
			})
		).toBeNull();
		// A paid slip is frozen history: a later pending adjustment for the
		// same month can never rewrite it, so it is never flagged stale here.
		expect(
			staleReasonForSlip({
				member,
				slip: {
					calculation_snapshot: unadjusted.calculation_snapshot,
					payment_status: 'paid',
				},
				pendingAdjustmentIds: [41],
			})
		).toBeNull();
		expect(
			findStalePayrollEmployees({
				members: [member],
				slips: [
					{
						employee_id: 7,
						name: 'Asha Rao',
						calculation_snapshot: unadjusted.calculation_snapshot,
					},
				],
				pendingAdjustmentIdsByEmployee: new Map([[7, [41]]]),
			})
		).toEqual([
			{ employee_id: 7, employee_name: 'Asha Rao', reason: 'adjustments_changed' },
		]);
	});

	it('accepts a JSON string snapshot', () => {
		const draft = calculatePayrollDraft(baseInput({ profile: member.salary_profile }));
		expect(
			staleReasonForSlip({
				member,
				slip: {
					calculation_snapshot: JSON.stringify(draft.calculation_snapshot),
				},
			})
		).toBeNull();
	});
});
