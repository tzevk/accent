import { describe, expect, it } from 'vitest';
import {
	calculatePayrollDraft,
	findStalePayrollEmployees,
	incomeTaxEvidenceFingerprint,
	payrollTimeFingerprint,
	staleReasonForSlip,
	type PayrollDeputationEvidence,
	type PayrollDraftInput,
	type PayrollIncomeTaxEvidence,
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

function baseInput(
	overrides: Partial<PayrollDraftInput> = {}
): PayrollDraftInput {
	// Fixtures record an explicit TDS decision by default (#512): missing
	// tax evidence blocks, so a wholesale profile override inherits the
	// explicit zero percentage unless it records its own (including null,
	// for tests that exercise missing-evidence blockers or slab pricing).
	const profile = {
		...(overrides.profile ?? {}),
	} as Record<string, unknown>;
	if (!('tds_percentage' in profile)) {
		profile.tds_percentage = 0;
	}
	const input = {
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
			tds_percentage: 0,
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
	if (overrides.profile) input.profile = profile;
	return input;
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
		expect(snapshot?.time_evidence.fingerprint).toEqual(expect.any(String));
		expect(snapshot?.monthly_preview?.monthly_earnings_prorated).toBe(31500);
	});

	it('adds overtime on top of monthly earnings using the salary-sheet rate', () => {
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
		const draft = calculatePayrollDraft(
			baseInput({
				days,
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					basic: 15000,
					da: 5000,
				},
			})
		);

		expect(draft.status).toBe('ready');
		// 2 × (₹15,000 + ₹5,000) ÷ (28 days × 8h) = ₹178.5714/h;
		// 2 overtime hours = ₹357.14 → ₹357 whole rupees on top of ₹31,500.
		expect(draft.slip?.total_earnings).toBe(31857);
		expect(draft.slip?.ot_rate).toBe(178.57);
		expect(draft.calculation_snapshot?.earnings.overtime_amount).toBe(357);
	});

	it('prices overtime without any overtime rate term and ignores a legacy one', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 600,
				overtime_minutes: 120,
			}),
		});
		const profile = {
			pay_basis: 'monthly',
			monthly_earnings: 31500,
			basic: 15000,
			da: 5000,
		};
		const withLegacyRate = calculatePayrollDraft(
			baseInput({ days, profile: { ...profile, overtime_rate: 300 } })
		);
		const withoutRate = calculatePayrollDraft(baseInput({ days, profile }));

		expect(withLegacyRate.status).toBe('ready');
		expect(withoutRate.status).toBe('ready');
		// The retired Overtime rate never multiplies or blocks: both price
		// the same salary-sheet overtime amount.
		expect(withLegacyRate.slip?.total_earnings).toBe(31857);
		expect(withoutRate.slip?.total_earnings).toBe(31857);
		expect(withoutRate.slip?.ot_rate).toBe(178.57);
		expect(
			withoutRate.blockers.some(
				(blocker) => blocker.code === 'overtime_rate_missing'
			)
		).toBe(false);
	});

	it('pays a sub-two-hour overtime excess under the salary-sheet rule', () => {
		// 599 minutes leaves 119 overtime minutes: still paid.
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 599,
				overtime_minutes: 119,
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				days,
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					basic: 15000,
					da: 5000,
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.total_earnings).toBe(31854);
		expect(draft.slip?.ot_rate).toBe(178.57);
		expect(draft.calculation_snapshot?.earnings.overtime_amount).toBe(354);
	});

	it('rounds the month overtime amount to whole rupees like the salary sheet', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 540,
				overtime_minutes: 60,
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				days,
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					basic: 15000,
					da: 5000,
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.ot_rate).toBe(178.57);
		expect(draft.calculation_snapshot?.earnings.overtime_amount).toBe(179);
		expect(draft.slip?.total_earnings).toBe(31679);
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
	it('prices regular and qualifying overtime minutes exactly once at the normal rate', () => {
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
		// 24 working days x 8 regular hours at ₹200 = ₹38,400; 2 qualifying
		// overtime hours at the same ₹200 = ₹400.
		expect(draft.slip).toMatchObject({
			total_earnings: 38800,
			hourly_rate: 200,
			ot_rate: 200,
			net_pay: 38800,
		});
		expect(draft.calculation_snapshot).toMatchObject({
			pay_basis: 'hourly',
			monthly_preview: null,
			earnings: {
				hourly_regular_amount: 38400,
				hourly_overtime_amount: 400,
				hourly_total_amount: 38800,
			},
		});
	});

	it('keeps actual logged hours while paying every daily excess', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', { minutes: 599 }),
			'2026-02-03': classifiedDay('2026-02-03', { minutes: 600 }),
			'2026-02-04': classifiedDay('2026-02-04', { minutes: 700 }),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: { pay_basis: 'hourly', hourly_wage: 200 },
				monthlyComponents: [],
				days,
			})
		);

		expect(draft.status).toBe('ready');
		// 119 + 120 + 220 excess minutes = 459 minutes at ₹200/hour = ₹1,530.
		expect(draft.slip).toMatchObject({
			total_earnings: 39930,
			hourly_rate: 200,
			ot_rate: 200,
			basis_hours: 199.65,
			logged_hours: 199.65,
		});
		expect(draft.calculation_snapshot?.earnings).toMatchObject({
			hourly_regular_amount: 38400,
			hourly_overtime_amount: 1530,
			hourly_total_amount: 39930,
		});
	});

	it('prices PF and ESI from hourly regular pay, never a zero Basic+DA base (#511)', () => {
		const days = monthDays('2026-02', {
			'2026-02-02': classifiedDay('2026-02-02', {
				minutes: 600,
				overtime_minutes: 120,
			}),
		});
		const pfDraft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: {
					pay_basis: 'hourly',
					hourly_wage: 200,
					overtime_rate: 300,
					pf_applicable: 1,
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
				},
				monthlyComponents: [],
				days,
			})
		);
		// Hourly regular pay ₹38,400 is the PF wage: capped at the
		// February ₹15,000 ceiling, employee and employer PF are ₹1,800
		// (never a silent zero), admin/EDLI 0.5% of the capped wage.
		expect(pfDraft.status).toBe('ready');
		expect(pfDraft.slip).toMatchObject({
			pf_employee: 1800,
			pf_employer: 1800,
			pf_admin: 75,
			edli: 75,
			// No recorded Basic: hourly regular pay prices PF above but
			// invents no gratuity provision.
			gratuity: 0,
			total_employer_contributions: 1950,
		});
		expect(pfDraft.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			wage_base_paid: 38400,
			wage_base_full: 38400,
		});

		const esiDraft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: {
					pay_basis: 'hourly',
					hourly_wage: 50,
					overtime_rate: 300,
					esic_applicable: 1,
					is_person_with_disability: 0,
				},
				monthlyComponents: [],
				days: monthDays('2026-02'),
			})
		);
		// Salary sheet: ESI is 0.75% / 3.25% of gross paid (₹9,600 →
		// employee ₹72, employer ₹312), rounded to whole rupees.
		expect(esiDraft.status).toBe('ready');
		expect(esiDraft.slip).toMatchObject({
			esic_employee: 72,
			esic_employer: 312,
			gratuity: 0,
			total_employer_contributions: 312,
		});
		expect(
			esiDraft.calculation_snapshot?.statutory_evidence.esic
		).toMatchObject({
			basis: 'gross',
			wage_base: 9600,
			employee_rate: 0.75,
			employer_rate: 3.25,
			rounded: 'nearest_rupee',
		});
	});

	it('prices no employer contributions for an hourly exempt employee with no recorded Basic', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'hourly',
				profile: {
					pay_basis: 'hourly',
					hourly_wage: 200,
					overtime_rate: 300,
					pf_applicable: 0,
					esic_applicable: 0,
					pt_applicable: 0,
					mlwf_applicable: 0,
					retention_applicable: 0,
					insurance_applicable: 0,
				},
				monthlyComponents: [],
				days: monthDays('2026-02'),
			})
		);

		// Regular pay is ₹200 × 192h = ₹38,400, but no Basic component is
		// recorded and every statutory head is exempt, so no gratuity
		// provision (or any other employer contribution) is invented
		// from the hourly wage.
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			basic: 0,
			gratuity: 0,
			pf_employer: 0,
			esic_employer: 0,
			mlwf_employer: 0,
			insurance: 0,
			pf_admin: 0,
			edli: 0,
			total_employer_contributions: 0,
			total_earnings: 38400,
			employer_cost: 38400,
			net_pay: 38400,
		});
		expect(draft.calculation_snapshot?.employer_contributions).toMatchObject({
			gratuity: 0,
			total_employer_contributions: 0,
		});
		expect(draft.calculation_snapshot?.totals).toMatchObject({
			total_employer_contributions: 0,
			employer_cost: 38400,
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
				adjustments: [
					{ code: 'correction', label: 'Correction', amount: -500 },
				],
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
	it('prices PF from the recorded Basic+DA wage base, PT from earnings, and ESIC on gross paid', () => {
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
					employment_state: 'Maharashtra',
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
					employee_gender: 'Male',
					date_of_birth: '1990-01-01',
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

		// Pinned upstream India Payroll expectations (Feb 2026):
		// PF wage is recorded Basic+DA ₹18,900 capped at the pre-revision
		// ₹15,000 ceiling: employee and employer PF are both 12% = ₹1,800
		// (employer total rounded once). The October 2026 salary sheet
		// prices ESI at 0.75% / 3.25% of gross paid ₹31,500: employee
		// ₹236, employer ₹1,024 (both rounded to whole rupees).
		// Maharashtra PT in February above ₹10,000 is ₹300, not ₹200.
		// Employer contributions never reduce net pay.
		expect(draft.slip).toMatchObject({
			pf_employee: 1800,
			esic_employee: 236,
			pt: 300,
			total_deductions: 2336,
			net_pay: 29164,
			pf_employer: 1800,
			esic_employer: 1024,
			pf_admin: 75,
			edli: 75,
			total_employer_contributions: 2974,
		});
		expect(draft.calculation_snapshot?.statutory).toMatchObject({
			pf_employee: 1800,
			pt: 300,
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
					employment_state: 'Maharashtra',
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
					employee_gender: 'Male',
					date_of_birth: '1990-01-01',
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
		// ₹12,000 earnings. ESI follows the sheet on gross paid ₹12,000:
		// employee 0.75% = ₹90, employer 3.25% = ₹390, rounded to whole
		// rupees. PT prices from earnings: February Maharashtra above
		// ₹10,000 is ₹300. Gratuity stays on Basic: 4.81% of ₹9,000
		// rounded = ₹433.
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			pf_employee: 1080,
			esic_employee: 90,
			pt: 300,
			total_deductions: 1470,
			net_pay: 10530,
			pf_employer: 1080,
			esic_employer: 390,
			pf_admin: 45,
			edli: 45,
			total_employer_contributions: 1993,
		});
	});

	it('prices PF from the prorated monthly earnings when no Basic or DA head is recorded (#511)', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pf_applicable: 1,
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
				},
			})
		);

		// The single monthly_earnings component is the priced basis
		// earning, so the PF wage base is the prorated ₹31,500 capped at
		// the February ₹15,000 ceiling rather than a silent zero.
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({ pf_employee: 1800, pf_employer: 1800 });
		expect(draft.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			wage_base_paid: 31500,
		});
	});

	it('blocks PF when no priced wage base exists at all instead of guessing', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 0,
					overtime_rate: 300,
					pf_applicable: 1,
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 0,
						depends_on_payment_days: true,
					},
				],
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
					tds_percentage: null,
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
		expect(draft.slip?.tds).toBe(3200);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			tds: 3200,
			tds_unrounded: 3150,
			tds_base: 31500,
			tds_rounding: 'nearest_100',
			tds_percentage: 10,
			method: 'percentage',
		});
		expect(draft.calculation_snapshot?.income_tax.evidence_fingerprint).toEqual(
			expect.any(String)
		);
	});

	it('calculates percentage TDS on gross less bonus and rounds it to the nearest hundred', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				includeBonus: true,
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					bonus_applicable: 1,
					bonus: 3224,
					tds_percentage: 7.75,
				},
			})
		);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.total_earnings).toBe(34724);
		expect(draft.slip?.tds).toBe(2400);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'percentage',
			tds: 2400,
			tds_unrounded: 2441.25,
			tds_base: 31500,
			tds_rounding: 'nearest_100',
		});
	});
});

describe('calculatePayrollDraft — income tax evidence (#512)', () => {
	const explicit = (amount: number) => ({ state: 'explicit', amount }) as const;

	// The pinned midyear reference case (India Payroll a9918501): opening
	// taxable 960000, tax deducted 62000, monthly taxable earnings 180000
	// from October 2026, six remaining sub-periods. Annual tax 200720 less
	// 62000 already deducted, spread over six periods, is 23120. Expected
	// figures are the upstream literals, not recomputed here.
	// No explicit percentage: slab evidence (or its absence) decides.
	const noPercentageProfile = {
		pay_basis: 'monthly',
		monthly_earnings: 31500,
		overtime_rate: 300,
		tds_percentage: null,
	};

	const midyearEvidence: PayrollIncomeTaxEvidence = {
		openingTaxableEarnings: explicit(960000),
		openingTaxDeducted: explicit(62000),
		otherIncomes: explicit(0),
		priorSlipMonths: [
			'2026-04',
			'2026-05',
			'2026-06',
			'2026-07',
			'2026-08',
			'2026-09',
		],
	};

	it('prices the pinned midyear slab case and saves its evidence', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-10-01',
				employment_start: '2026-04-01',
				days: monthDays('2026-10'),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 180000,
					overtime_rate: 300,
					tds_percentage: null,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 180000,
						depends_on_payment_days: true,
					},
				],
				incomeTaxEvidence: midyearEvidence,
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(23120);
		expect(draft.slip?.tds_percentage).toBeNull();
		expect(draft.slip?.net_pay).toBe(156880);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			tds: 23120,
			tds_percentage: null,
			method: 'slab',
			tax_period_start: '2026-04-01',
			tax_slab_name: 'New Tax Regime: 2025-2026',
			tax_slab_effective_from: '2025-04-01',
			opening_taxable_earnings: 960000,
			opening_tax_deducted: 62000,
			other_incomes: 0,
			current_taxable_earnings: 180000,
			full_cycle_taxable_earnings: 180000,
			remaining_sub_periods: 6,
			payment_days_share: 1,
			annual_taxable_amount: 1965000,
			annual_tax: 200720,
			surcharge: 0,
			other_charges: 7720,
		});
		expect(draft.calculation_snapshot?.income_tax.evidence_fingerprint).toEqual(
			expect.any(String)
		);
	});

	it('gives zero tax at the relief limit with explicit zero openings', () => {
		// March is the last sub-period of FY2025-26: remaining 1, so the
		// projection is exactly this month's 1275000 less the 75000
		// standard exemption = the 1200000 relief limit. Tax is zero
		// because HR recorded explicit zeros, not missing figures.
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-03-01',
				employment_start: '2026-03-01',
				days: monthDays('2026-03'),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 1275000,
					overtime_rate: 300,
					tds_percentage: null,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 1275000,
						depends_on_payment_days: true,
					},
				],
				incomeTaxEvidence: {
					openingTaxableEarnings: explicit(0),
					openingTaxDeducted: explicit(0),
					otherIncomes: explicit(0),
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(0);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'slab',
			tax_period_start: '2025-04-01',
			remaining_sub_periods: 1,
			annual_taxable_amount: 1200000,
			annual_tax: 0,
		});
	});

	it('blocks on each missing opening figure by name instead of defaulting to zero', () => {
		const missingTaxable = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					openingTaxableEarnings: { state: 'missing' },
				},
			})
		);
		expect(missingTaxable.status).toBe('blocked');
		expect(missingTaxable.slip).toBeNull();
		expect(missingTaxable.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'income_tax_evidence_missing',
					message: expect.stringContaining('opening taxable earnings'),
				}),
			])
		);

		const missingDeducted = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					openingTaxableEarnings: explicit(0),
					openingTaxDeducted: { state: 'unavailable' },
				},
			})
		);
		expect(missingDeducted.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'income_tax_evidence_unavailable',
					message: expect.stringContaining('tax deducted'),
				}),
			])
		);

		const missingOther = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					otherIncomes: { state: 'missing' },
				},
			})
		);
		expect(missingOther.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'income_tax_evidence_missing',
					message: expect.stringContaining('other-source income'),
				}),
			])
		);
	});

	it('blocks when prior months in the tax period have no slip or opening cover', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					missingHistoryMonths: ['2026-08', '2026-09'],
				},
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'income_tax_history_missing',
					message: expect.stringContaining('2026-08'),
				}),
			])
		);
	});

	it('blocks on an unknown or not-yet-effective tax slab instead of pricing it', () => {
		const unknown = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					taxSlabName: 'Bogus Regime',
				},
			})
		);
		expect(unknown.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'income_tax_slab_unsupported' }),
			])
		);

		const notYetEffective = calculatePayrollDraft(
			baseInput({
				month: '2025-02-01',
				employment_start: '2025-02-01',
				days: monthDays('2025-02'),
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					...midyearEvidence,
					taxSlabName: 'New Tax Regime: 2025-2026',
				},
			})
		);
		expect(notYetEffective.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'income_tax_slab_not_yet_effective',
				}),
			])
		);
	});

	it('selects the slab covering the tax period start across the April boundary', () => {
		const evidence: PayrollIncomeTaxEvidence = {
			openingTaxableEarnings: explicit(0),
			openingTaxDeducted: explicit(0),
			otherIncomes: explicit(0),
		};
		const february2025 = calculatePayrollDraft(
			baseInput({
				month: '2025-02-01',
				employment_start: '2025-02-01',
				days: monthDays('2025-02'),
				profile: noPercentageProfile,
				incomeTaxEvidence: evidence,
			})
		);
		const april2025 = calculatePayrollDraft(
			baseInput({
				month: '2025-04-01',
				employment_start: '2025-04-01',
				days: monthDays('2025-04'),
				profile: noPercentageProfile,
				incomeTaxEvidence: evidence,
			})
		);

		expect(february2025.calculation_snapshot?.income_tax).toMatchObject({
			tax_period_start: '2024-04-01',
			tax_slab_name: 'New Tax Regime: 2024-2025',
			remaining_sub_periods: 2,
		});
		expect(april2025.calculation_snapshot?.income_tax).toMatchObject({
			tax_period_start: '2025-04-01',
			tax_slab_name: 'New Tax Regime: 2025-2026',
			remaining_sub_periods: 12,
		});
	});

	it('keeps an explicit percentage and a supplied result ahead of slab evidence', () => {
		const percentage = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					tds_percentage: 10,
				},
				incomeTaxEvidence: midyearEvidence,
			})
		);
		expect(percentage.calculation_snapshot?.income_tax).toMatchObject({
			method: 'percentage',
			tds: 3200,
			tds_unrounded: 3150,
			tds_rounding: 'nearest_100',
		});

		const supplied = calculatePayrollDraft(
			baseInput({
				incomeTax: { tds: 1234, tds_percentage: null },
				incomeTaxEvidence: midyearEvidence,
			})
		);
		expect(supplied.calculation_snapshot?.income_tax).toMatchObject({
			method: 'supplied',
			tds: 1234,
		});

		const suppliedAlias = calculatePayrollDraft(
			baseInput({
				income_tax: { tds: 4321, tds_percentage: 5 },
			})
		);
		expect(suppliedAlias.calculation_snapshot?.income_tax).toMatchObject({
			method: 'supplied',
			tds: 4321,
			tds_percentage: 5,
		});
	});

	it('blocks a monthly draft with no tax evidence or explicit decision', () => {
		// Missing evidence must not silently price zero tax: HR records an
		// explicit percentage (0 valid), opening evidence, or an exemption.
		const draft = calculatePayrollDraft(
			baseInput({ profile: noPercentageProfile })
		);
		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'income_tax_evidence_missing' }),
			])
		);
	});

	it('prices zero tax only for a reviewed exemption', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: noPercentageProfile,
				incomeTaxEvidence: {
					openingTaxableEarnings: { state: 'missing' },
					openingTaxDeducted: { state: 'missing' },
					exempt: true,
				},
			})
		);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(0);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'exempt',
			tds: 0,
			tds_percentage: null,
			tax_period_start: '2025-04-01',
		});
	});

	it('lets a selected slab override the reviewed exemption', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-10-01',
				employment_start: '2026-04-01',
				days: monthDays('2026-10'),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 180000,
					overtime_rate: 300,
					tds_percentage: null,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 180000,
						depends_on_payment_days: true,
					},
				],
				incomeTaxEvidence: {
					...midyearEvidence,
					exempt: true,
					taxSlabName: 'New Tax Regime: 2025-2026',
				},
			})
		);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.tds).toBe(23120);
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'slab',
			tds: 23120,
		});
	});
});

describe('calculatePayrollDraft — India statutory rules (#511 pinned)', () => {
	// Independent expectations below are worked examples from the pinned
	// upstream India Payroll source (india-payroll 16.3.0, 2026-12-04):
	// test_epf.py, test_esi.py, test_professional_tax.py and test_lwf.py.
	const basicWageDraft = (
		monthKey: string,
		wage: number,
		profileExtra: Record<string, unknown> = {},
		componentsExtra: Array<Record<string, unknown>> = []
	) =>
		calculatePayrollDraft(
			baseInput({
				month: `${monthKey}-01`,
				days: monthDays(monthKey),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: wage,
					overtime_rate: 300,
					is_manual_override: 1,
					basic: wage,
					employment_state: 'Maharashtra',
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
					...profileExtra,
				},
				monthlyComponents: [
					{
						code: 'basic',
						label: 'Basic',
						amount: wage,
						depends_on_payment_days: true,
					},
					...componentsExtra,
				] as PayrollDraftInput['monthlyComponents'],
			})
		);

	it('caps PF at ₹15,000 before the revision and at ₹25,000 from October 2026', () => {
		// Upstream: Feb 2026 wage ₹25,000 capped ₹15,000 → ₹1,800;
		// Oct 2026 wage ₹25,000 at the revised ceiling → ₹3,000;
		// Oct 2026 wage ₹40,000 without actual-wage opt-in → ₹3,000.
		const february = basicWageDraft('2026-02', 25000, { pf_applicable: 1 });
		expect(february.slip?.pf_employee).toBe(1800);
		const october = basicWageDraft('2026-10', 25000, { pf_applicable: 1 });
		expect(october.slip?.pf_employee).toBe(3000);
		const octoberAbove = basicWageDraft('2026-10', 40000, {
			pf_applicable: 1,
		});
		expect(octoberAbove.slip?.pf_employee).toBe(3000);
		// Employer PF is never subtracted from net pay.
		expect(october.slip?.net_pay).toBe(25000 - 3000);
	});

	it('day-weights the September 2026 PF ceiling split and caps under each ceiling', () => {
		// Upstream: September 2026 = 16 days at ₹15,000 + 14 days at ₹25,000.
		// Wage ₹25,000 → capped ₹19,666.67 → 12% = ₹2,360.
		// Wage ₹20,000 → capped ₹17,333.33 → ₹2,080; non-member EPS wage is
		// only the 14 days under the ₹25,000 ceiling at the full wage:
		// ₹9,333.33 × 8.33% = ₹777.47 → EPFO-rounds to ₹777.
		const atRevision = basicWageDraft('2026-09', 25000, { pf_applicable: 1 });
		expect(atRevision.slip?.pf_employee).toBe(2360);
		const between = basicWageDraft('2026-09', 20000, { pf_applicable: 1 });
		expect(between.slip?.pf_employee).toBe(2080);
		expect(between.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			wage_base_paid: 20000,
			capped_wage: 17333.33,
			employer_eps: 777,
			employer_epf: 1303,
		});
	});

	it('contributes PF on the actual wage only when HR records that election, with EDLI still capped', () => {
		// Upstream: Feb 2026 wage ₹25,000 on actual → ₹3,000 employee PF;
		// EDLI is 0.5% of the capped wage (₹15,000 → ₹75) while PF admin
		// follows the elected base (0.5% × ₹25,000 = ₹125).
		const draft = basicWageDraft('2026-02', 25000, {
			pf_applicable: 1,
			pf_wage_ceiling: 'actual',
		});
		expect(draft.slip).toMatchObject({
			pf_employee: 3000,
			edli: 75,
			pf_admin: 125,
		});
	});

	it('keeps EPS for a recorded EPS member above the ceiling and drops it after age 58', () => {
		// Upstream: wage ₹30,000 in Feb 2026 — non-member EPS ₹0 (whole 12%
		// to EPF); member EPS wage capped ₹15,000 × 8.33% = ₹1,250 (half-up)
		// and EPF is the ₹550 residual of the ₹1,800 employer total.
		const nonMember = basicWageDraft('2026-02', 30000, { pf_applicable: 1 });
		expect(nonMember.calculation_snapshot?.statutory_evidence.pf).toMatchObject(
			{
				employer_eps: 0,
				employer_epf: 1800,
			}
		);
		const member = basicWageDraft('2026-02', 30000, {
			pf_applicable: 1,
			eps_member: 1,
		});
		expect(member.slip?.pf_employer).toBe(1800);
		expect(member.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			employer_eps: 1250,
			employer_epf: 550,
		});
		// Born 1968-06-16: turns 58 on 2026-06-16, so June EPS runs on the
		// first 15 of 30 days: EPS wage ₹7,500 × 8.33% = ₹625.
		const turned58 = basicWageDraft('2026-06', 30000, {
			pf_applicable: 1,
			eps_member: 1,
			date_of_birth: '1968-06-16',
		});
		expect(turned58.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			employer_eps: 625,
		});
	});

	it('prices the EPS employer share with Decimal at an exact .50 boundary', () => {
		// Wage ₹5,000: EPS wage ₹5,000 x 8.33% = ₹416.50 exactly, which
		// EPFO-rounds half-up to ₹417 (float multiplication degrades the
		// boundary and rounds to ₹416).
		const draft = basicWageDraft('2026-02', 5000, {
			pf_applicable: 1,
			eps_member: 1,
			date_of_birth: '1990-01-01',
		});
		expect(draft.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			employer_eps: 417,
			employer_epf: 183,
		});
		expect(draft.slip?.pf_employer).toBe(600);
	});

	it('blocks PF on missing EPS or wage-election evidence only where it changes the amount (#511)', () => {
		const noEps = basicWageDraft('2026-02', 10000, {
			pf_applicable: 1,
			eps_member: undefined,
		});
		expect(noEps.status).toBe('blocked');
		expect(noEps.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pf_eps_evidence_missing' }),
			])
		);

		const noElection = basicWageDraft('2026-02', 25000, {
			pf_applicable: 1,
			contribute_on_actual_pf_wage: undefined,
		});
		expect(noElection.status).toBe('blocked');
		expect(noElection.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pf_wage_election_missing' }),
			])
		);

		// At or below the ceiling the election cannot change the amount:
		// an explicit EPS decision alone prices the draft.
		const belowCeiling = basicWageDraft('2026-02', 10000, {
			pf_applicable: 1,
			contribute_on_actual_pf_wage: undefined,
		});
		expect(belowCeiling.status).toBe('ready');
		expect(belowCeiling.slip?.pf_employee).toBe(1200);
	});

	it('records explicit false evidence distinctly from missing null evidence', () => {
		const explicit = basicWageDraft('2026-02', 10000, { pf_applicable: 1 });
		expect(explicit.calculation_snapshot?.statutory_evidence).toMatchObject({
			eps_member: false,
			contribute_on_actual_pf_wage: false,
		});
		const missing = calculatePayrollDraft(baseInput());
		expect(missing.calculation_snapshot?.statutory_evidence).toMatchObject({
			eps_member: null,
			contribute_on_actual_pf_wage: null,
		});
	});

	it('prices ESIC on gross paid for every flagged employee, rounded to whole rupees without a ceiling', () => {
		const draft = basicWageDraft('2026-02', 23000, { esic_applicable: 1 });
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			esic_employee: 173,
			esic_employer: 748,
		});
	});

	it('levies ESI on gross paid, not the Basic+DA wage or a ceiling', () => {
		// Salary sheet: Basic ₹15,000 + HRA ₹10,000 (gross ₹25,000)
		// pays 0.75% employee = ₹187.50 -> ₹188 and 3.25% employer =
		// ₹812.50 -> ₹813.
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-04-01',
				days: monthDays('2026-04'),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 25000,
					overtime_rate: 300,
					is_manual_override: 1,
					basic: 15000,
					hra: 10000,
					esic_applicable: 1,
				},
				monthlyComponents: [
					{
						code: 'basic',
						label: 'Basic',
						amount: 15000,
						depends_on_payment_days: true,
					},
					{
						code: 'hra',
						label: 'HRA',
						amount: 10000,
						depends_on_payment_days: true,
					},
				],
			})
		);
		expect(draft.slip).toMatchObject({
			esic_employee: 188,
			esic_employer: 813,
			net_pay: 24812,
		});
	});

	it('applies the sheet ESIC rule above the former wage ceilings and ignores stored overrides', () => {
		const atCeiling = basicWageDraft('2026-04', 21000, { esic_applicable: 1 });
		expect(atCeiling.slip?.esic_employee).toBe(158);
		const above = basicWageDraft('2026-04', 21001, {
			esic_applicable: 1,
			is_person_with_disability: 0,
		});
		expect(above.slip?.esic_employee).toBe(158);
		const disability = basicWageDraft('2026-04', 24000, {
			esic_applicable: 1,
			is_person_with_disability: 1,
		});
		expect(disability.slip).toMatchObject({
			esic_employee: 180,
			esic_employer: 780,
		});
		const override = basicWageDraft('2026-11', 90000, {
			esic_applicable: 1,
			is_person_with_disability: 0,
			esic_employee: 1,
			esic_employer: 1,
		});
		expect(override.status).toBe('ready');
		expect(override.slip).toMatchObject({
			esic_employee: 675,
			esic_employer: 2925,
		});
	});

	it('prices ESIC from gross monthly earnings and prices an explicit zero gross as zero', () => {
		const priced = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					esic_applicable: 1,
					is_person_with_disability: 0,
				},
			})
		);
		expect(priced.status).toBe('ready');
		expect(priced.slip?.esic_employee).toBe(236);
		expect(priced.slip?.esic_employer).toBe(1024);
		expect(priced.calculation_snapshot?.statutory_evidence.esic).toMatchObject({
			basis: 'gross',
			wage_base: 31500,
			employee_rate: 0.75,
			employer_rate: 3.25,
			rounded: 'nearest_rupee',
		});

		const zero = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 0,
					overtime_rate: 300,
					esic_applicable: 1,
					is_person_with_disability: 0,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 0,
						depends_on_payment_days: true,
					},
				],
			})
		);
		expect(zero.status).toBe('ready');
		expect(zero.slip?.esic_employee).toBe(0);
		expect(
			zero.blockers.some((blocker) => blocker.code === 'esi_wage_base_missing')
		).toBe(false);
	});

	it('prices Maharashtra professional tax by slab, with ₹300 in February', () => {
		// Upstream Maharashtra monthly slabs: ≤₹7,500 ₹0; ≤₹10,000 ₹175;
		// above ₹10,000 ₹200, except February ₹300 (11×200 + 300 = ₹2,500 cap).
		const ptDraft = (
			monthKey: string,
			earnings: number,
			extra: Record<string, unknown> = {}
		) =>
			calculatePayrollDraft(
				baseInput({
					month: `${monthKey}-01`,
					days: monthDays(monthKey),
					profile: {
						pay_basis: 'monthly',
						monthly_earnings: earnings,
						overtime_rate: 300,
						pt_applicable: 1,
						employment_state: 'Maharashtra',
						employee_gender: 'Male',
						date_of_birth: '1990-01-01',
						...extra,
					},
					monthlyComponents: [
						{
							code: 'monthly_earnings',
							label: 'Monthly earnings',
							amount: earnings,
							depends_on_payment_days: true,
						},
					],
				})
			);
		expect(ptDraft('2026-04', 7500).slip?.pt).toBe(0);
		expect(ptDraft('2026-04', 10000).slip?.pt).toBe(175);
		expect(ptDraft('2026-04', 10001).slip?.pt).toBe(200);
		expect(ptDraft('2026-02', 31500).slip?.pt).toBe(300);
		// A partial month below the ₹7,500 slab milestone pays no PT even
		// when the profile still carries the full-month ₹200 amount.
		expect(ptDraft('2026-10', 5936, { pt: 200 }).slip?.pt).toBe(0);
	});

	it('exempts Maharashtra women up to ₹25,000 and senior citizens from the recorded age, by period end', () => {
		// Upstream: Female ≤₹25,000 exempt in Maharashtra (Jan ₹200 and
		// Feb ₹300 both become ₹0; ₹25,000.01 is taxable again). Senior
		// exemption (Maharashtra 65) is attained the day before the
		// birthday: born 1961-05-01 attains 65 on 2026-04-30 (period end),
		// born 1961-05-02 does not.
		const ptDraft = (
			monthKey: string,
			earnings: number,
			extra: Record<string, unknown>
		) =>
			calculatePayrollDraft(
				baseInput({
					month: `${monthKey}-01`,
					days: monthDays(monthKey),
					profile: {
						pay_basis: 'monthly',
						monthly_earnings: earnings,
						overtime_rate: 300,
						pt_applicable: 1,
						employment_state: 'Maharashtra',
						employee_gender: 'Male',
						date_of_birth: '1990-01-01',
						...extra,
					},
					monthlyComponents: [
						{
							code: 'monthly_earnings',
							label: 'Monthly earnings',
							amount: earnings,
							depends_on_payment_days: true,
						},
					],
				})
			);
		expect(
			ptDraft('2026-02', 25000, { employee_gender: 'Female' }).slip?.pt
		).toBe(0);
		expect(
			ptDraft('2026-02', 25000.51, { employee_gender: 'Female' }).slip?.pt
		).toBe(300);
		expect(
			ptDraft('2026-04', 20000, { date_of_birth: '1961-05-01' }).slip?.pt
		).toBe(0);
		expect(
			ptDraft('2026-04', 20000, { date_of_birth: '1961-05-02' }).slip?.pt
		).toBe(200);
	});

	it('blocks professional tax without a recorded employment state and supports an explicit exemption', () => {
		const missing = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pt_applicable: 1,
				},
			})
		);
		expect(missing.status).toBe('blocked');
		expect(missing.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pt_state_missing' }),
			])
		);
		const exempt = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pt_applicable: 1,
					pt_exempted: 1,
				},
			})
		);
		expect(exempt.status).toBe('ready');
		expect(exempt.slip?.pt).toBe(0);
	});

	it('blocks PT on missing gender or date of birth only where an exemption could apply (#511)', () => {
		const ptProfile = (extra: Record<string, unknown>) =>
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 20000,
					overtime_rate: 300,
					pt_applicable: 1,
					employment_state: 'Maharashtra',
					...extra,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 20000,
						depends_on_payment_days: true,
					},
				],
			});
		const noGender = calculatePayrollDraft(
			ptProfile({ date_of_birth: '1990-01-01' })
		);
		expect(noGender.status).toBe('blocked');
		expect(noGender.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pt_gender_evidence_missing' }),
			])
		);
		const noDob = calculatePayrollDraft(ptProfile({ employee_gender: 'Male' }));
		expect(noDob.status).toBe('blocked');
		expect(noDob.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pt_date_of_birth_evidence_missing' }),
			])
		);
		// Above the women-exemption ceiling gender cannot change the
		// amount, so recorded DOB alone prices February PT at ₹300.
		const aboveUpto = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pt_applicable: 1,
					employment_state: 'Maharashtra',
					date_of_birth: '1990-01-01',
				},
			})
		);
		expect(aboveUpto.status).toBe('ready');
		expect(aboveUpto.slip?.pt).toBe(300);
	});

	it('blocks half-yearly professional tax states until cumulative period evidence is supplied', () => {
		// Tamil Nadu PT is half-yearly on cumulative period income; a
		// single-month draft cannot price it from this month alone.
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					overtime_rate: 300,
					pt_applicable: 1,
					employment_state: 'Tamil Nadu',
				},
			})
		);
		expect(draft.status).toBe('blocked');
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'pt_periodic_evidence_missing' }),
			])
		);
	});

	it('prices Maharashtra labour welfare in June and December only, unless explicitly exempt', () => {
		// Upstream Maharashtra LWF: employee ₹25 / employer ₹75, half-yearly.
		const lwfDraft = (monthKey: string, extra: Record<string, unknown> = {}) =>
			calculatePayrollDraft(
				baseInput({
					month: `${monthKey}-01`,
					days: monthDays(monthKey),
					profile: {
						pay_basis: 'monthly',
						monthly_earnings: 20000,
						overtime_rate: 300,
						mlwf_applicable: 1,
						employment_state: 'Maharashtra',
						...extra,
					},
					monthlyComponents: [
						{
							code: 'monthly_earnings',
							label: 'Monthly earnings',
							amount: 20000,
							depends_on_payment_days: true,
						},
					],
				})
			);
		expect(lwfDraft('2026-06').slip).toMatchObject({
			mlwf: 25,
			mlwf_employer: 75,
			net_pay: 19975,
			total_employer_contributions: 75,
		});
		expect(lwfDraft('2026-07').slip?.mlwf).toBe(0);
		expect(lwfDraft('2026-06', { lwf_exempted: 1 }).slip?.mlwf).toBe(0);
	});

	it('does not require evidence from explicitly exempt profiles', () => {
		// Defaults/exemptions: an LWF-exempt June draft with no recorded
		// state or amount prices ready at zero instead of blocking.
		const draft = calculatePayrollDraft(
			baseInput({
				month: '2026-06-01',
				days: monthDays('2026-06'),
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 20000,
					overtime_rate: 300,
					mlwf_applicable: 1,
					lwf_exempted: 1,
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 20000,
						depends_on_payment_days: true,
					},
				],
			})
		);
		expect(draft.status).toBe('ready');
		expect(draft.slip?.mlwf).toBe(0);
	});

	it('prices monthly-state labour welfare every month with its employer share in the snapshot', () => {
		// Upstream Haryana LWF: employee ₹34 / employer ₹68 monthly. The
		// employee share reduces net pay; the employer share is recorded
		// in the breakdown and employer totals, never in net pay.
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 20000,
					overtime_rate: 300,
					mlwf_applicable: 1,
					employment_state: 'Haryana',
				},
				monthlyComponents: [
					{
						code: 'monthly_earnings',
						label: 'Monthly earnings',
						amount: 20000,
						depends_on_payment_days: true,
					},
				],
			})
		);
		expect(draft.slip).toMatchObject({
			lwf: 34,
			mlwf: 0,
			net_pay: 19966,
			total_employer_contributions: 68,
		});
		expect(draft.calculation_snapshot?.statutory_evidence.lwf).toMatchObject({
			state: 'Haryana',
			frequency: 'monthly',
			employee: 34,
			employer: 68,
		});
	});

	it('persists statutory evidence in the snapshot and flags drafts stale when it changes', () => {
		const profile = {
			pay_basis: 'monthly',
			monthly_earnings: 31500,
			overtime_rate: 300,
			pt_applicable: 1,
			employment_state: 'Maharashtra',
			employee_gender: 'Male',
			date_of_birth: '1990-01-01',
			effective_from: '2026-01-01',
			effective_to: null,
		};
		const draft = calculatePayrollDraft(baseInput({ profile }));
		expect(draft.status).toBe('ready');
		expect(draft.calculation_snapshot?.statutory_evidence).toMatchObject({
			employment_state: 'Maharashtra',
			fingerprint: expect.any(String),
		});
		const member = {
			employee_id: 7,
			name: 'Asha Rao',
			profile_id: 3,
			profile_source: 'employee_salary_profile',
			salary_profile: profile,
		};
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: draft.calculation_snapshot },
			})
		).toBeNull();
		expect(
			staleReasonForSlip({
				member: {
					...member,
					salary_profile: { ...profile, employment_state: 'Gujarat' },
				},
				slip: { calculation_snapshot: draft.calculation_snapshot },
			})
		).toBe('statutory_changed');
		const legacy = { ...(draft.calculation_snapshot as object) } as Record<
			string,
			unknown
		>;
		delete legacy.statutory_evidence;
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: legacy },
			})
		).toBe('statutory_changed');
	});
});

describe('calculatePayrollDraft — office Contract monthly pay (#518)', () => {
	// February 2026 has 28 calendar days and 24 working days. The fixture
	// mixes an overtime day, an authored absence and a working day with no
	// attendance record: none of those may move office Contract pay.
	function officeDays() {
		return monthDays('2026-02', {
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
			'2026-02-03': classifiedDay('2026-02-03', {
				attendance_status: 'A',
				minutes: 0,
				regular_minutes: 0,
				evidence: {
					attendance: null,
					employment_start: null,
					employment_end: null,
					projects: [],
				},
			}),
			'2026-02-04': classifiedDay('2026-02-04', {
				attendance_status: null,
			}),
		});
	}

	const officeProfile = {
		pay_basis: 'monthly',
		monthly_earnings: 31500,
		effective_from: '2026-01-01',
		effective_to: null,
		employer_cost: 999999,
		tds_percentage: 0,
	};

	it('pays the full agreed amount for a full month despite absence, overtime and missing attendance', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: officeProfile,
				days: officeDays(),
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.blockers).toEqual([]);
		expect(draft.slip).toMatchObject({
			total_earnings: 31500,
			net_pay: 31500,
			ot_rate: 0,
		});
		const snapshot = draft.calculation_snapshot;
		expect(snapshot?.salary_profile).toMatchObject({
			salary_type: 'contract',
		});
		expect(snapshot?.monthly_preview?.monthly_earnings_prorated).toBe(31500);
		expect(snapshot?.earnings.overtime_amount).toBe(0);
		// Stored snapshot agrees with the recorded slip amounts.
		expect(snapshot?.totals.total_earnings).toBe(draft.slip?.total_earnings);
		expect(snapshot?.totals.net_pay).toBe(draft.slip?.net_pay);
		const componentTotal = (snapshot?.monthly_preview?.components ?? []).reduce(
			(sum, component) => sum + (component.prorated_amount ?? 0),
			0
		);
		expect(componentTotal).toBe(31500);
	});

	it('prorates a partial month by inclusive calendar days covered by employment', () => {
		// Employment starts 2026-02-15: 14 of February's 28 calendar days
		// are covered, so ₹31,500 × 14/28 = ₹15,750 even though covered
		// days include an absence and a day with no attendance record.
		const days = monthDays('2026-02', {
			'2026-02-16': classifiedDay('2026-02-16', {
				attendance_status: 'A',
				minutes: 0,
				regular_minutes: 0,
				evidence: {
					attendance: null,
					employment_start: null,
					employment_end: null,
					projects: [],
				},
			}),
			'2026-02-17': classifiedDay('2026-02-17', {
				attendance_status: null,
			}),
		});
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				employment_start: '2026-02-15',
				profile: officeProfile,
				days,
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.total_earnings).toBe(15750);
		expect(draft.calculation_snapshot?.monthly_preview).toMatchObject({
			monthly_earnings_full: 31500,
			monthly_earnings_prorated: 15750,
			employment: { clip_start: '2026-02-15', clip_end: '2026-02-28' },
		});
	});

	it('prorates by the agreement bounds when they are narrower than employment', () => {
		const cases = [
			{
				name: 'agreement starts 2026-02-15',
				employment_start: '2026-01-01',
				employment_end: null,
				profile: { ...officeProfile, effective_from: '2026-02-15' },
			},
			{
				name: 'agreement ends 2026-02-14',
				employment_start: '2026-01-01',
				employment_end: null,
				profile: {
					...officeProfile,
					effective_from: '2026-01-01',
					effective_to: '2026-02-14',
				},
			},
			{
				name: 'employment ends 2026-02-14',
				employment_start: '2026-01-01',
				employment_end: '2026-02-14',
				profile: officeProfile,
			},
		];
		for (const testCase of cases) {
			const draft = calculatePayrollDraft(
				baseInput({
					salary_type: 'contract',
					employment_start: testCase.employment_start,
					employment_end: testCase.employment_end,
					profile: testCase.profile,
					days: officeDays(),
				})
			);
			expect(draft.status).toBe('ready');
			expect(draft.slip?.total_earnings).toBe(15750);
		}
	});

	it('keeps statutory pricing on the calendar-prorated wage for office Contract pay', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				employment_start: '2026-02-15',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 28000,
					pf_applicable: 1,
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
					tds_percentage: 0,
				},
				monthlyComponents: [
					{
						code: 'basic',
						label: 'Basic',
						amount: 28000,
						depends_on_payment_days: true,
					},
				],
				days: monthDays('2026-02', {
					'2026-02-16': classifiedDay('2026-02-16', {
						attendance_status: 'A',
						minutes: 0,
						regular_minutes: 0,
						evidence: {
							attendance: null,
							employment_start: null,
							employment_end: null,
							projects: [],
						},
					}),
				}),
			})
		);

		// 14 covered days: Basic ₹14,000 is the PF wage, 12% = ₹1,680.
		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			basic: 14000,
			pf_employee: 1680,
			pf_employer: 1680,
			net_pay: 12320,
		});
		expect(draft.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			wage_base_paid: 14000,
		});
	});

	it('prices zero tax only for a reviewed exemption, as for other monthly pay', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				employment_start: '2026-02-15',
				profile: { ...officeProfile, tds_percentage: null },
				days: officeDays(),
				incomeTaxEvidence: {
					openingTaxableEarnings: { state: 'missing' },
					openingTaxDeducted: { state: 'missing' },
					exempt: true,
				},
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({ total_earnings: 15750, tds: 0 });
		expect(draft.calculation_snapshot?.income_tax).toMatchObject({
			method: 'exempt',
			tds: 0,
		});
	});

	it('blocks office Contract pay with no agreed monthly amount instead of inferring CTC', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: null,
					employer_cost: 999999,
					contract_amount: 50000,
					tds_percentage: 0,
				},
				monthlyComponents: [],
				days: officeDays(),
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'missing_monthly_earnings' }),
			])
		);
	});

	it('leaves non-Contract monthly and hourly Contract drafts on their prior rules', () => {
		const monthly = calculatePayrollDraft(
			baseInput({
				salary_type: 'monthly',
				profile: officeProfile,
				days: officeDays(),
			})
		);
		expect(monthly.status).toBe('blocked');
		expect(monthly.slip).toBeNull();
		expect(monthly.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'missing_attendance' }),
			])
		);

		const hourly = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: { pay_basis: 'hourly', hourly_wage: 200 },
				monthlyComponents: [],
				days: monthDays('2026-02', {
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
				}),
			})
		);
		expect(hourly.status).toBe('blocked');
		expect(hourly.slip).toBeNull();
		expect(hourly.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'fallback_unconfirmed' }),
			])
		);
	});

	it('keeps a stored office Contract snapshot current when only attendance time moves', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: { ...officeProfile, salary_type: 'contract' },
				days: officeDays(),
			})
		);
		expect(draft.status).toBe('ready');
		const member = {
			employee_id: 7,
			name: 'Asha Rao',
			profile_id: 3,
			profile_source: 'employee_salary_profile',
			salary_profile: { ...officeProfile, salary_type: 'contract' },
			employment_start: '2026-01-01',
			employment_end: null,
		};
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: draft.calculation_snapshot },
				currentTimeFingerprint: 'attendance-moved',
			})
		).toBeNull();
		// Employment dates still drive the calendar coverage, so moving
		// the employment start makes the stored draft stale.
		expect(
			staleReasonForSlip({
				member: { ...member, employment_start: '2026-02-15' },
				slip: { calculation_snapshot: draft.calculation_snapshot },
				currentTimeFingerprint: 'attendance-moved',
			})
		).toBe('time_changed');
	});

	it('prices a converted March Payroll slip by attendance without altering the February office snapshot', () => {
		const february = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: { ...officeProfile, salary_type: 'contract' },
				days: officeDays(),
			})
		);
		const march = calculatePayrollDraft(
			baseInput({
				month: '2026-03-01',
				salary_type: 'monthly',
				profile_id: 4,
				profile: {
					...officeProfile,
					salary_type: 'monthly',
					effective_from: '2026-03-01',
					tds_percentage: 0,
				},
				days: monthDays('2026-03', {
					'2026-03-02': classifiedDay('2026-03-02', {
						attendance_status: 'A',
						minutes: 0,
						regular_minutes: 0,
						evidence: {
							attendance: null,
							employment_start: null,
							employment_end: null,
							projects: [],
						},
					}),
				}),
			})
		);

		// March 2026 has 31 calendar days; one absence leaves 30 paid
		// calendar days, so ₹31,500 × 30/31 rounds half-up to ₹30,484.
		expect(march.status).toBe('ready');
		expect(march.slip?.total_earnings).toBe(30484);
		expect(february.calculation_snapshot?.totals.total_earnings).toBe(31500);
		expect(february.slip?.total_earnings).toBe(31500);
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
		const fingerprint = payrollTimeFingerprint(
			draft.calculation_snapshot?.time_evidence.days ?? [],
			{
				month: '2026-02-01',
				employmentStart: '2026-01-01',
				employmentEnd: null,
			}
		);

		expect(
			draft.calculation_snapshot?.pay_terms.overtime_rate ?? null
		).toBeNull();
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: draft.calculation_snapshot },
				currentTimeFingerprint: fingerprint,
			})
		).toBeNull();
	});

	it('flags a draft priced with a legacy overtime rate as terms changed', () => {
		const draft = calculatePayrollDraft(
			baseInput({ profile: member.salary_profile })
		);
		const snapshot = draft.calculation_snapshot as Record<string, unknown>;
		const legacy = {
			...snapshot,
			pay_terms: {
				...((snapshot.pay_terms ?? {}) as Record<string, unknown>),
				overtime_rate: 300,
			},
		};

		// A retired rate is not a current term: the draft must be
		// regenerated explicitly, never silently repriced.
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: legacy },
			})
		).toBe('terms_changed');
		// The same agreement still storing the legacy column is not stale.
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: draft.calculation_snapshot },
			})
		).toBeNull();
	});

	it('names missing, unsupported, agreement, terms and time changes in priority order', () => {
		const draft = calculatePayrollDraft(
			baseInput({ profile: member.salary_profile })
		);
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
		const draft = calculatePayrollDraft(
			baseInput({ profile: member.salary_profile })
		);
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
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'adjustments_changed',
			},
		]);
	});

	it('flags income_tax_changed when the tax evidence fingerprint moves', () => {
		const evidence = {
			openingTaxableEarnings: { state: 'explicit', amount: 960000 },
			openingTaxDeducted: { state: 'explicit', amount: 62000 },
			otherIncomes: { state: 'explicit', amount: 0 },
		} as const;
		// No explicit percentage on the profile: slab evidence decides, and
		// the fingerprint helper sees the same profile the draft priced from.
		const slabProfile = { ...member.salary_profile, tds_percentage: null };
		const draft = calculatePayrollDraft(
			baseInput({ profile: slabProfile, incomeTaxEvidence: evidence })
		);
		const snapshot = draft.calculation_snapshot as Record<string, unknown>;
		const current = incomeTaxEvidenceFingerprint({
			month: '2026-02-01',
			profile: slabProfile,
			salaryType: 'monthly',
			evidence,
		});

		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: snapshot },
				currentIncomeTaxFingerprint: current,
			})
		).toBeNull();
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: snapshot },
				currentIncomeTaxFingerprint: 'changed-evidence',
			})
		).toBe('income_tax_changed');
		// Terms still outrank tax evidence.
		expect(
			staleReasonForSlip({
				member: {
					...member,
					salary_profile: { ...member.salary_profile, monthly_earnings: 32000 },
				},
				slip: { calculation_snapshot: snapshot },
				currentIncomeTaxFingerprint: 'changed-evidence',
			})
		).toBe('terms_changed');
		// A snapshot recorded before evidence fingerprints existed is stale
		// for tax once a current fingerprint is supplied.
		const legacy = {
			...snapshot,
			income_tax: { tds: 0, tds_percentage: null },
		};
		expect(
			staleReasonForSlip({
				member,
				slip: { calculation_snapshot: legacy },
				currentIncomeTaxFingerprint: current,
			})
		).toBe('income_tax_changed');
	});

	it('accepts a JSON string snapshot', () => {
		const draft = calculatePayrollDraft(
			baseInput({ profile: member.salary_profile })
		);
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

describe('calculatePayrollDraft — deputation pay (#520)', () => {
	const deputationProfile = {
		pay_basis: 'hourly',
		hourly_wage: 250,
		pf_applicable: 0,
		esic_applicable: 0,
		pt_applicable: 0,
		mlwf_applicable: 0,
		retention_applicable: 0,
		bonus_applicable: 0,
		incentive_applicable: 0,
		insurance_applicable: 0,
		tds_percentage: 0,
	};

	function deputationEvidence(
		overrides: Partial<PayrollDeputationEvidence> = {}
	): PayrollDeputationEvidence {
		return {
			deployment_id: 5,
			project_id: 9,
			state: 'confirmed',
			hours: 160,
			report_id: 21,
			report_fingerprint: 'fp-report-21',
			work_month: '2026-02-01',
			...overrides,
		};
	}

	// Internal time that must decide nothing: an unconfirmed fallback day,
	// an absence, and a 600-minute overtime day.
	function garbageDays() {
		return monthDays('2026-02', {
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
			'2026-02-03': classifiedDay('2026-02-03', {
				attendance_status: 'A',
				minutes: 0,
				regular_minutes: 0,
				evidence: {
					attendance: null,
					employment_start: null,
					employment_end: null,
					projects: [],
				},
			}),
			'2026-02-04': classifiedDay('2026-02-04', {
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
	}

	it('prices confirmed hours × hourly wage and ignores all internal time', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: garbageDays(),
				deputation: deputationEvidence(),
			})
		);
		const emptyDays = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence(),
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.blockers).toEqual([]);
		// 160 confirmed hours × ₹250; the fallback day, absence and the
		// internal overtime day add and block exactly nothing.
		expect(draft.slip).toMatchObject({
			total_earnings: 40000,
			net_pay: 40000,
			hourly_rate: 250,
			ot_rate: 250,
			logged_hours: 160,
			basis_hours: 160,
		});
		expect(emptyDays.slip?.total_earnings).toBe(40000);
		const snapshot = draft.calculation_snapshot;
		expect(snapshot?.deputation).toEqual({
			deployment_id: 5,
			project_id: 9,
			report_id: 21,
			report_fingerprint: 'fp-report-21',
			confirmed_hours: 160,
			work_month: '2026-02-01',
		});
		expect(snapshot).toMatchObject({
			pay_basis: 'hourly',
			monthly_preview: null,
			overtime_preview: null,
			earnings: {
				monthly_earnings_prorated: null,
				hourly_regular_amount: 40000,
				hourly_overtime_amount: 0,
				hourly_total_amount: 40000,
				overtime_amount: 0,
			},
		});
		expect(draft.slip?.attendance.has_attendance_data).toBe(false);
	});

	it('prices deputation for a contract-type employee instead of office calendar pay', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				salary_type: 'contract',
				profile: deputationProfile,
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence(),
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip?.total_earnings).toBe(40000);
		expect(draft.calculation_snapshot?.deputation).toMatchObject({
			confirmed_hours: 160,
		});
		expect(draft.calculation_snapshot?.pay_basis).toBe('hourly');
	});

	it('treats an explicit confirmed zero as a valid zero-value slip', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: garbageDays(),
				deputation: deputationEvidence({ hours: 0 }),
			})
		);

		expect(draft.status).toBe('ready');
		expect(draft.slip).toMatchObject({
			total_earnings: 0,
			net_pay: 0,
			logged_hours: 0,
		});
		// The stamp is present at zero hours: presence, not hours, is what
		// classifies the slip as deputation.
		expect(draft.calculation_snapshot?.deputation).toMatchObject({
			report_id: 21,
			confirmed_hours: 0,
		});
	});

	it('blocks a missing report by name instead of pricing internal time', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: garbageDays(),
				deputation: deputationEvidence({
					state: 'missing',
					hours: null,
					report_id: null,
					report_fingerprint: null,
				}),
			})
		);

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

	it('blocks recorded-but-unconfirmed hours instead of pricing them', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence({ state: 'unconfirmed' }),
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'client_deployment_report_unconfirmed',
				}),
			])
		);
	});

	it('fails explicitly when the Salary Profile records no hourly wage', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					pay_basis: 'monthly',
					monthly_earnings: 31500,
					employer_cost: 999999,
					tds_percentage: 0,
				},
				days: [],
				deputation: deputationEvidence(),
			})
		);

		expect(draft.status).toBe('blocked');
		expect(draft.slip).toBeNull();
		// No wage is derived from Monthly earnings or CTC.
		expect(draft.blockers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'hourly_wage_missing' }),
			])
		);
	});

	it('keeps traced adjustments priced once on top of deputation pay', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence({ hours: 100 }),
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

		expect(draft.status).toBe('ready');
		// 100 × ₹250 + ₹1,000 adjustment, priced once.
		expect(draft.slip).toMatchObject({
			total_earnings: 26000,
			adjustment_amount: 1000,
			net_pay: 26000,
		});
	});

	it('prices statutory deductions from the deputation amount as regular pay', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: {
					...deputationProfile,
					pf_applicable: 1,
					eps_member: 0,
					contribute_on_actual_pf_wage: 0,
				},
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence({ hours: 40 }),
			})
		);

		expect(draft.status).toBe('ready');
		// 40 × ₹250 = ₹10,000 wage base; PF 12% = ₹1,200 each side.
		expect(draft.slip).toMatchObject({
			total_earnings: 10000,
			pf_employee: 1200,
			pf_employer: 1200,
			net_pay: 8800,
		});
		expect(draft.calculation_snapshot?.statutory_evidence.pf).toMatchObject({
			wage_base_paid: 10000,
		});
	});

	it('stales a deputation draft when the confirmed report moves, and only then', () => {
		const draft = calculatePayrollDraft(
			baseInput({
				profile: deputationProfile,
				monthlyComponents: [],
				days: [],
				deputation: deputationEvidence(),
			})
		);
		expect(draft.status).toBe('ready');
		const member = {
			employee_id: 7,
			name: 'Asha Rao',
			profile_id: 3,
			profile_source: 'employee_salary_profile',
			salary_profile: deputationProfile,
		};
		const slip = { calculation_snapshot: draft.calculation_snapshot };

		// Same evidence stays current even when classified time moves.
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: 'attendance-moved',
				currentDeputation: deputationEvidence(),
			})
		).toBeNull();
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentDeputation: deputationEvidence({
					report_fingerprint: 'fp-report-21-revised',
					hours: 161,
				}),
			})
		).toBe('deputation_changed');
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentDeputation: deputationEvidence({ state: 'unconfirmed' }),
			})
		).toBe('deputation_changed');
		expect(staleReasonForSlip({ member, slip, currentDeputation: null })).toBe(
			'deputation_changed'
		);
		// Missing deployment context entirely cannot prove a stamped slip
		// current either: it fails closed instead of falling back to time.
		expect(staleReasonForSlip({ member, slip })).toBe('deputation_changed');
		expect(
			staleReasonForSlip({ member, slip, currentDeputation: undefined })
		).toBe('deputation_changed');
		expect(
			findStalePayrollEmployees({
				members: [member],
				slips: [{ employee_id: 7, name: 'Asha Rao', ...slip }],
				deputationByEmployee: new Map([
					[
						7,
						deputationEvidence({
							report_fingerprint: 'fp-report-21-revised',
							hours: 161,
						}),
					],
				]),
			})
		).toEqual([
			{
				employee_id: 7,
				employee_name: 'Asha Rao',
				reason: 'deputation_changed',
			},
		]);
	});

	it('stales a regular draft when a deployment newly covers its month', () => {
		const profile = {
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
			effective_from: '2026-01-01',
			effective_to: null,
			tds_percentage: 0,
		};
		const regular = calculatePayrollDraft(baseInput({ profile }));
		expect(regular.status).toBe('ready');
		const member = {
			employee_id: 7,
			name: 'Asha Rao',
			profile_id: 3,
			profile_source: 'employee_salary_profile',
			salary_profile: profile,
		};
		const slip = { calculation_snapshot: regular.calculation_snapshot };
		const fingerprint = payrollTimeFingerprint(
			regular.calculation_snapshot?.time_evidence.days ?? [],
			{
				month: '2026-02-01',
				employmentStart: '2026-01-01',
				employmentEnd: null,
			}
		);

		// No deployment covering the month: the regular rules still apply.
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
				currentDeputation: null,
			})
		).toBeNull();
		// A newly covering deployment makes the regular-priced draft stale.
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
				currentDeputation: deputationEvidence(),
			})
		).toBe('deputation_changed');
		// Any other supplied deployment evidence stales it too: an active
		// deployment whose report is missing or unconfirmed, and an
		// unavailable (failed) read — failed evidence is never masked as
		// the explicit no-deployment `null` above.
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
				currentDeputation: deputationEvidence({
					state: 'missing',
					hours: null,
					report_id: null,
					report_fingerprint: null,
				}),
			})
		).toBe('deputation_changed');
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
				currentDeputation: deputationEvidence({ state: 'unconfirmed' }),
			})
		).toBe('deputation_changed');
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
				currentDeputation: deputationEvidence({
					deployment_id: 0,
					project_id: 0,
					state: 'unavailable',
					hours: null,
					report_id: null,
					report_fingerprint: null,
				}),
			})
		).toBe('deputation_changed');
		// Omitted context keeps the prior behaviour: with no deployment
		// evidence supplied at all, the regular time rules still decide.
		expect(
			staleReasonForSlip({
				member,
				slip,
				currentTimeFingerprint: fingerprint,
			})
		).toBeNull();
	});
});
