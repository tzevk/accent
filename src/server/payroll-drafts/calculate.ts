/**
 * Payroll draft calculation seam (issue #510).
 *
 * This pure core combines the already-approved previews into the amounts a
 * generated Payroll Slip persists, exactly once:
 *
 * - monthly Pay Basis: the prorated earnings from `calculateMonthlyPreview`
 *   (#508) plus the overtime amount from `buildOvertimePreview` (#507/#509);
 * - hourly Pay Basis: the overtime preview's regular + overtime totals
 *   (#509), with no payment-days proration and no second absence deduction;
 * - explicit profile allowances (bonus, incentive, other allowances),
 *   recoveries (loan, advance, other deductions) and signed adjustments
 *   supplied through the seam (#515);
 * - statutory deductions and employer contributions from the built-in
 *   rules below, replaceable wholesale by a supplied `statutory` result
 *   (#511), and income tax from an explicit percentage or a supplied
 *   result (#512).
 *
 * No amount is ever inferred from CTC (`employer_cost`, legacy gross
 * fields): a profile without explicit Pay Basis terms blocks the draft by
 * name. Blocked drafts price nothing (`slip: null`) so a partial total can
 * never be written as if it were the month.
 *
 * The returned `calculation_snapshot` (version 1) persists the terms, time
 * evidence, components and totals the slip was priced from. Readers use the
 * slip's recorded columns; the snapshot exists so a later reader can tell
 * whether a saved draft still matches the current agreement and time
 * (`findStalePayrollEmployees`) without repricing it.
 */

import { createHash } from 'node:crypto';
import { R, add, pctOf, sub, toNumber } from '@/lib/money';
import { payTermsOf, type SalaryPayTerms } from '@/lib/salary-pay-terms';
import {
	calculateMonthlyPreview,
	type MonthlyEarningComponentInput,
	type MonthlyPayrollPreview,
} from '@/server/payroll-monthly/calculate';
import {
	buildOvertimePreview,
	type PayrollOvertimePreview,
} from '@/server/payroll-time/overtime';
import type { PayrollTimeDay } from '@/server/payroll-time/classify';
import {
	calculateESIC,
	calculatePF,
	calculateProfessionalTax,
	PAYROLL_CONFIG,
} from '@/utils/payroll-config';

export interface PayrollDraftBlocker {
	code: string;
	message: string;
	action: string | null;
}

export interface PayrollDraftAmountItem {
	code: string;
	label: string;
	amount: number;
}

/**
 * One signed adjustment priced into a draft (#515). The trace fields name
 * the durable `payroll_adjustments` row and the paid slip it corrects;
 * seam-supplied items without a row leave them null.
 */
export interface PayrollDraftAdjustmentItem extends PayrollDraftAmountItem {
	adjustment_id?: number | null;
	original_slip_id?: number | null;
	target_month?: string | null;
	reason?: string | null;
	created_by?: number | null;
}

export interface PayrollDraftStatutory {
	pf_employee: number;
	esic_employee: number;
	pt: number;
	mlwf: number;
	retention: number;
	lwf: number;
	pf_employer: number;
	esic_employer: number;
	mlwf_employer: number;
	insurance: number;
	gratuity: number;
	pf_admin: number;
	edli: number;
}

export interface PayrollDraftIncomeTax {
	tds: number;
	tds_percentage: number | null;
}

export interface PayrollCalculationSnapshot {
	version: 1;
	month: string;
	employee_id: number;
	pay_basis: 'monthly' | 'hourly';
	salary_profile: {
		id: number | null;
		source: string | null;
		effective_from: string | null;
		effective_to: string | null;
	};
	pay_terms: SalaryPayTerms;
	employment: {
		start: string | null;
		end: string | null;
		clip_start: string | null;
		clip_end: string | null;
	};
	monthly_preview: MonthlyPayrollPreview | null;
	overtime_preview: PayrollOvertimePreview | null;
	time_evidence: {
		fingerprint: string;
		days: Array<{
			date: string;
			source: string;
			minutes: number | null;
			candidate_minutes: number | null;
			confirmation_state: string;
			blocker_code: string | null;
			input_fingerprint: string;
		}>;
	};
	allowances: PayrollDraftAmountItem[];
	recoveries: PayrollDraftAmountItem[];
	statutory: PayrollDraftStatutory;
	income_tax: PayrollDraftIncomeTax;
	adjustments: PayrollDraftAdjustmentItem[];
	earnings: {
		monthly_earnings_prorated: number | null;
		hourly_regular_amount: number | null;
		hourly_overtime_amount: number | null;
		hourly_total_amount: number | null;
		overtime_amount: number | null;
		bonus: number;
		incentive: number;
		other_allowances: number;
	};
	deductions: {
		pf_employee: number;
		esic_employee: number;
		pt: number;
		mlwf: number;
		retention: number;
		lwf: number;
		tds: number;
		other_deductions: number;
		loan_recovery: number;
		advance_deduction: number;
		total_deductions: number;
	};
	employer_contributions: {
		pf_employer: number;
		esic_employer: number;
		mlwf_employer: number;
		insurance: number;
		gratuity: number;
		pf_admin: number;
		edli: number;
		total_employer_contributions: number;
	};
	totals: {
		gross: number;
		total_earnings: number;
		total_deductions: number;
		net_pay: number;
		total_employer_contributions: number;
		employer_cost: number;
		/** Signed sum of `adjustments`, already inside gross/total_earnings. */
		adjustment_amount: number;
	};
}

/** The slip fields `payrollToParams` writes, plus the snapshot. */
export interface PayrollDraftSlip {
	month: string;
	employee_id: number;
	gross: number;
	ctc_used: number;
	basis_hours: number;
	hourly_rate: number;
	logged_hours: number;
	da_used: number;
	da: number;
	basic: number;
	basic_plus_da: number;
	hra: number;
	conveyance: number;
	call_allowance: number;
	other_allowances: number;
	bonus: number;
	incentive: number;
	ot_rate: number;
	total_earnings: number;
	pf_employee: number;
	esic_employee: number;
	pt: number;
	mlwf: number;
	retention: number;
	lwf: number;
	tds: number;
	tds_percentage: number | null;
	/** Signed sum of the traced adjustments priced into this slip (#515). */
	adjustment_amount: number;
	other_deductions: number;
	loan_recovery: number;
	advance_deduction: number;
	total_deductions: number;
	net_pay: number;
	pf_employer: number;
	esic_employer: number;
	mlwf_employer: number;
	insurance: number;
	gratuity: number;
	pf_admin: number;
	edli: number;
	total_employer_contributions: number;
	employer_cost: number;
	attendance: {
		standard_working_days: number;
		days_present: number;
		days_absent: number;
		days_leave: number;
		weekly_off: number;
		holidays: number;
		half_days: number;
		payable_days: number;
		lop_days: number;
		overtime_hours: number;
		has_attendance_data: boolean;
	};
	full_month: { gross: number; other_allowances: number };
	lop_deduction: number;
	pl_total: number;
	pl_used: number;
	pl_balance: number;
	payment_status: 'pending';
	remarks: null;
	calculation_snapshot: PayrollCalculationSnapshot;
}

export interface PayrollDraftInput {
	/** `YYYY-MM` or `YYYY-MM-01`. */
	month: string;
	employee_id: number;
	employee_code?: string | null;
	employee_name?: string | null;
	/** Exact agreement identity from the locked roster member. */
	profile_id: number | null;
	profile_source: string | null;
	/** Roster salary type (`monthly`, `contract`, …); kept distinct from Pay Basis. */
	salary_type?: string | null;
	employment_start: string | null;
	employment_end: string | null;
	employmentInvalid?: boolean;
	/** The dated Salary Profile row the roster selected. */
	profile: Record<string, unknown> | null;
	/** Explicit earning components from `monthlyEarningComponentsOf`. */
	monthlyComponents: MonthlyEarningComponentInput[];
	/** Classified payroll-time days from `loadPayrollTime` (#505). */
	days: PayrollTimeDay[];
	includeBonus?: boolean;
	/** #511 seam: a complete statutory result replaces the built-in rules. */
	statutory?: PayrollDraftStatutory | null;
	/** #512 seam: a resolved income-tax result replaces the built-in percentage. */
	incomeTax?: PayrollDraftIncomeTax | null;
	/** #515 seam: signed adjustments priced once into this draft. */
	adjustments?: PayrollDraftAdjustmentItem[];
}

export interface PayrollDraftResult {
	status: 'ready' | 'blocked';
	blockers: PayrollDraftBlocker[];
	pay_basis: SalaryPayTerms['pay_basis'];
	pay_terms: SalaryPayTerms;
	slip: PayrollDraftSlip | null;
	calculation_snapshot: PayrollCalculationSnapshot | null;
}

const round2 = (value: number | string): number =>
	toNumber(R(value).toDecimalPlaces(2));

function moneyOrNull(value: unknown): number | null {
	if (value === undefined || value === null || String(value).trim() === '') {
		return null;
	}
	try {
		const amount = R(value as string | number);
		return amount.isFinite() && !amount.isNegative()
			? round2(toNumber(amount))
			: null;
	} catch {
		return null;
	}
}

const moneyOrZero = (value: unknown): number => moneyOrNull(value) ?? 0;

const enabled = (value: unknown): boolean =>
	value === true || value === 1 || value === '1' || value === 'true';

function dateText(value: unknown): string | null {
	if (value === null || value === undefined || String(value).trim() === '') {
		return null;
	}
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value).slice(0, 10);
}

function monthKeyOf(month: string): string {
	return month.slice(0, 7);
}

function monthNumberOf(month: string): number {
	return Number(month.slice(5, 7));
}

function integerOr(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Deterministic fingerprint of one employee/month of classified time plus
 * the employment window. The same loader inputs always produce the same
 * fingerprint; any changed day source, minutes, confirmation, blocker,
 * attendance status or employment date changes it. Snapshot days keep the
 * per-day `input_fingerprint`, so a stored snapshot reproduces the same
 * fingerprint without reloading the timesheet.
 */
export function payrollTimeFingerprint(
	days: readonly Record<string, unknown>[],
	options: {
		month: string;
		employmentStart: string | null;
		employmentEnd: string | null;
	}
): string {
	const lines = [
		`month=${monthKeyOf(options.month)}`,
		`employment=${options.employmentStart ?? ''}..${options.employmentEnd ?? ''}`,
	];
	for (const day of days) {
		const blocker = day.blocker as { code?: unknown } | null | undefined;
		lines.push(
			[
				String(day.date ?? ''),
				String(day.source ?? ''),
				day.minutes === null || day.minutes === undefined
					? ''
					: String(day.minutes),
				day.candidate_minutes === null ||
				day.candidate_minutes === undefined
					? ''
					: String(day.candidate_minutes),
				String(day.confirmation_state ?? ''),
				String(blocker?.code ?? day.blocker_code ?? ''),
				String(day.input_fingerprint ?? ''),
			].join('|')
		);
	}
	return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function timeEvidenceOf(
	days: readonly PayrollTimeDay[],
	fingerprint: string
): PayrollCalculationSnapshot['time_evidence'] {
	return {
		fingerprint,
		days: days.map((day) => ({
			date: day.date,
			source: day.source,
			minutes: day.minutes,
			candidate_minutes: day.candidate_minutes,
			confirmation_state: day.confirmation_state,
			blocker_code: day.blocker?.code ?? null,
			input_fingerprint: day.input_fingerprint,
		})),
	};
}

function dedupeBlockers(blockers: PayrollDraftBlocker[]): PayrollDraftBlocker[] {
	const seen = new Set<string>();
	return blockers.filter((blocker) => {
		const key = `${blocker.code}|${blocker.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

const ZERO_STATUTORY: PayrollDraftStatutory = {
	pf_employee: 0,
	esic_employee: 0,
	pt: 0,
	mlwf: 0,
	retention: 0,
	lwf: 0,
	pf_employer: 0,
	esic_employer: 0,
	mlwf_employer: 0,
	insurance: 0,
	gratuity: 0,
	pf_admin: 0,
	edli: 0,
};

interface StatutoryOutcome {
	statutory: PayrollDraftStatutory;
	blockers: PayrollDraftBlocker[];
}

/**
 * Built-in statutory pricing (#510 placeholder rules, replaced by #511).
 *
 * Supported cases keep the established Accent rules: PF is priced from
 * the recorded Basic+DA wage base (the manual-override earning heads),
 * capped at the configured ceiling (or uncapped for `actual`); ESIC is
 * priced from total earnings only at or below its salary ceiling, and
 * PT from total earnings on the Maharashtra slab. The PF wage base is
 * never guessed from earnings or CTC. Explicit profile amounts count
 * only in manual-override mode, as before.
 *
 * Unsupported or unevidenced cases block by name instead of pricing zero:
 * PF applicable with no recorded Basic+DA component, an unknown PF wage
 * ceiling, MLWF due in June/December with no recorded amount, and
 * retention/insurance marked applicable with no amount.
 */
function calculateStatutory(input: {
	profile: Record<string, unknown>;
	month: string;
	earningsBase: number;
	basicPlusDa: number;
	basic: number;
}): StatutoryOutcome {
	const { profile, month, earningsBase, basicPlusDa, basic } = input;
	const blockers: PayrollDraftBlocker[] = [];
	const overrideMode = enabled(profile.is_manual_override);
	const explicit = (field: string): number | null =>
		overrideMode ? moneyOrNull(profile[field]) : null;

	const pfApplicable = enabled(profile.pf_applicable);
	const ceilingRaw = profile.pf_wage_ceiling;
	const ceiling =
		ceilingRaw === undefined || ceilingRaw === null || String(ceilingRaw) === ''
			? '15000'
			: String(ceilingRaw);
	if (pfApplicable && ceiling !== '15000' && ceiling !== 'actual') {
		blockers.push({
			code: 'pf_wage_ceiling_unsupported',
			message: `The Salary Profile records an unsupported PF wage ceiling (${ceiling}), so PF cannot be priced`,
			action: 'Record the PF wage ceiling as 15000 or actual on the Salary Profile.',
		});
	}
	if (pfApplicable && basicPlusDa <= 0) {
		blockers.push({
			code: 'pf_wage_base_missing',
			message:
				'PF is marked applicable but no Basic or DA earning component is recorded, so the PF wage base cannot be priced',
			action:
				'Record Basic and/or DA earning components on the Salary Profile, or supply the statutory result through the statutory seam.',
		});
	}
	const pf = calculatePF(
		basicPlusDa,
		pfApplicable && blockers.length === 0,
		ceiling === 'actual' ? 'actual' : '15000'
	);
	const statutory: PayrollDraftStatutory = {
		...ZERO_STATUTORY,
		pf_employee: pfApplicable
			? (explicit('pf_employee') ?? pf.employeeContribution)
			: 0,
		pf_employer: pfApplicable
			? (explicit('pf_employer') ?? pf.employerTotal)
			: 0,
		pf_admin: pfApplicable ? (explicit('pf_admin') ?? pf.pfAdmin) : 0,
		edli: pfApplicable
			? (explicit('edli') ?? round2(toNumber(pctOf(pf.wageBase, PAYROLL_CONFIG.EDLI_PERCENT, 0))))
			: 0,
		gratuity: round2(toNumber(pctOf(basic, PAYROLL_CONFIG.GRATUITY_PERCENT, 0))),
	};

	const esic = calculateESIC(earningsBase, enabled(profile.esic_applicable));
	statutory.esic_employee = esic.eligible
		? (explicit('esic_employee') ?? esic.employeeContribution)
		: 0;
	statutory.esic_employer = esic.eligible
		? (explicit('esic_employer') ?? esic.employerContribution)
		: 0;

	statutory.pt = enabled(profile.pt_applicable)
		? (explicit('pt') ?? calculateProfessionalTax(earningsBase))
		: 0;

	const monthNumber = monthNumberOf(month);
	if (enabled(profile.mlwf_applicable) && (monthNumber === 6 || monthNumber === 12)) {
		const mlwf = explicit('mlwf');
		if (mlwf === null) {
			blockers.push({
				code: 'mlwf_amount_missing',
				message:
					'MLWF is marked applicable for June/December but no MLWF amount is recorded, so MLWF cannot be priced',
				action: 'Record the MLWF amount on the Salary Profile.',
			});
		} else {
			statutory.mlwf = mlwf;
			statutory.mlwf_employer = explicit('mlwf_employer') ?? 0;
		}
	}

	if (enabled(profile.retention_applicable)) {
		const retention = explicit('retention');
		if (retention === null) {
			blockers.push({
				code: 'retention_amount_missing',
				message:
					'Retention is marked applicable but no retention amount is recorded, so it cannot be priced',
				action: 'Record the retention amount on the Salary Profile.',
			});
		} else {
			statutory.retention = retention;
		}
	}

	if (enabled(profile.insurance_applicable)) {
		const insurance = explicit('insurance');
		if (insurance === null) {
			blockers.push({
				code: 'insurance_amount_missing',
				message:
					'Insurance is marked applicable but no insurance amount is recorded, so it cannot be priced',
				action: 'Record the insurance amount on the Salary Profile.',
			});
		} else {
			statutory.insurance = insurance;
		}
	}

	statutory.lwf = moneyOrZero(profile.lwf);
	return { statutory, blockers };
}

function calculateIncomeTax(input: {
	profile: Record<string, unknown>;
	salaryType: string | null;
	earningsBase: number;
	override: PayrollDraftIncomeTax | null | undefined;
}): { incomeTax: PayrollDraftIncomeTax; blockers: PayrollDraftBlocker[] } {
	if (input.override) {
		return {
			incomeTax: {
				tds: round2(input.override.tds),
				tds_percentage:
					input.override.tds_percentage === null ||
					input.override.tds_percentage === undefined
						? null
						: round2(input.override.tds_percentage),
			},
			blockers: [],
		};
	}
	const rawRate = input.profile.tds_percentage;
	if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== '') {
		const rate = moneyOrNull(rawRate);
		if (rate === null || rate > 100) {
			return {
				incomeTax: { tds: 0, tds_percentage: null },
				blockers: [
					{
						code: 'income_tax_evidence_invalid',
						message:
							'The recorded TDS percentage is invalid, so income tax cannot be priced',
						action: 'Correct the TDS percentage on the Salary Profile (0 to 100).',
					},
				],
			};
		}
		return {
			incomeTax: {
				tds: round2(toNumber(pctOf(input.earningsBase, rate, 0))),
				tds_percentage: rate,
			},
			blockers: [],
		};
	}
	if (String(input.salaryType ?? '').toLowerCase() === 'contract') {
		return {
			incomeTax: { tds: 0, tds_percentage: null },
			blockers: [
				{
					code: 'income_tax_evidence_missing',
					message:
						'No income-tax evidence is recorded for this contract agreement, so income tax cannot be priced from a guessed rate',
					action: 'Record the TDS percentage (explicit zero is valid) on the Salary Profile.',
				},
			],
		};
	}
	return { incomeTax: { tds: 0, tds_percentage: null }, blockers: [] };
}

/**
 * Combine the previews, allowances, recoveries, statutory amounts and tax
 * into one draft slip (or the named blockers that prevent it). Pure: the
 * loader supplies the classified time days and the roster-selected profile.
 */
export function calculatePayrollDraft(
	input: PayrollDraftInput
): PayrollDraftResult {
	const profile = input.profile ?? {};
	const month = `${monthKeyOf(input.month)}-01`;
	const payTerms = payTermsOf(profile);
	const blockers: PayrollDraftBlocker[] = [];

	const fingerprint = payrollTimeFingerprint(
		input.days as unknown as Record<string, unknown>[],
		{
			month,
			employmentStart: input.employment_start,
			employmentEnd: input.employment_end,
		}
	);

	const monthlyPreview = calculateMonthlyPreview({
		month,
		employmentStart: input.employment_start,
		employmentEnd: input.employment_end,
		employmentInvalid: input.employmentInvalid === true,
		payTerms,
		components: input.monthlyComponents,
		days: input.days.map((day) => ({
			date: day.date,
			day_type: day.day_type,
			attendance_status: day.attendance_status,
			leave_days: day.leave_days,
			project_minutes: day.evidence.projects.reduce(
				(sum, project) => sum + project.minutes,
				0
			),
			overtime_minutes: day.overtime_minutes,
		})),
	});

	const overtimePreview = buildOvertimePreview({
		month,
		employee: input.employee_id
			? {
					id: input.employee_id,
					employee_id: input.employee_code ?? String(input.employee_id),
					name: input.employee_name ?? '',
				}
			: null,
		days: input.days,
		payTerms,
		agreement: {
			state:
				input.profile_id !== null &&
				input.profile_id !== undefined &&
				input.profile_source
					? 'selected'
					: 'unavailable',
			source: input.profile_source,
			agreement_id: input.profile_id,
			effective_from: dateText(profile.effective_from),
			effective_to: dateText(profile.effective_to),
			conflict_ids: [],
		},
		agreementBlocker:
			input.profile_id !== null &&
			input.profile_id !== undefined &&
			input.profile_source
				? null
				: {
						code: 'salary_agreement_missing',
						date: null,
						message:
							'No Salary Profile provenance is recorded, so no single agreed Overtime rate can be trusted',
						action: 'Resolve the Salary Profile for this employee.',
					},
	});

	// Canonical term/time blockers per basis. The monthly preview owns the
	// monthly term codes; the overtime preview owns hourly term codes and
	// the per-day time-review codes for both bases.
	if (payTerms.pay_basis === null) {
		blockers.push({
			code:
				payTerms.conflicting_fields.length > 0
					? 'pay_basis_conflicting'
					: 'pay_basis_missing',
			message:
				payTerms.conflicting_fields.length > 0
					? `The dated Salary Profile records conflicting pay terms (${payTerms.conflicting_fields.join(', ')})`
					: 'The dated Salary Profile has no explicit Pay Basis, so pay cannot be priced from agreed terms',
			action:
				'Record Monthly earnings or Hourly wage on the Salary Profile; payroll never infers pay from CTC.',
		});
	} else if (payTerms.conflicting_fields.length > 0) {
		blockers.push({
			code: 'pay_basis_conflicting',
			message: `The dated Salary Profile records conflicting pay terms (${payTerms.conflicting_fields.join(', ')})`,
			action: 'Correct the Salary Profile terms so only the chosen Pay Basis amount is recorded.',
		});
	}

	if (payTerms.pay_basis === 'monthly') {
		for (const blocker of monthlyPreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
		for (const blocker of overtimePreview.blockers) {
			// Term blockers are already named by the monthly preview; keep the
			// overtime-rate and per-day time-review blockers.
			if (
				blocker.code === 'overtime_rate_missing' ||
				blocker.date !== null
			) {
				blockers.push({
					code: blocker.code,
					message: blocker.message,
					action: blocker.action,
				});
			}
		}
	} else if (payTerms.pay_basis === 'hourly') {
		for (const blocker of overtimePreview.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				action: blocker.action,
			});
		}
	}

	if (input.employmentInvalid === true && payTerms.pay_basis === 'hourly') {
		blockers.push({
			code: 'employment_dates_invalid',
			message:
				'Employment dates are invalid or missing, so the employed part of the month cannot be trusted',
			action: 'Correct the joining/leaving dates on the Employee record, then reload the preview.',
		});
	}

	// Component columns from the prorated monthly components (zero unless
	// the preview priced them).
	const componentAmount = (code: string): number => {
		const component = monthlyPreview.components.find(
			(candidate) => candidate.code === code
		);
		return component?.prorated_amount ?? 0;
	};
	const basic = componentAmount('basic');
	const da = componentAmount('da');
	const hra = componentAmount('hra');
	const conveyance = componentAmount('conveyance');
	const callAllowance = componentAmount('call_allowance');
	const componentOtherAllowances = componentAmount('other_allowances');
	const basicPlusDa = round2(toNumber(add(basic, da)));

	// Allowances, each once. The override `other_allowances` head is already
	// inside the monthly components, so the profile amount is added only
	// when no such component exists.
	const allowances: PayrollDraftAmountItem[] = [];
	const bonusAmount =
		moneyOrNull(profile.bonus) ??
		0;
	const includeBonus =
		input.includeBonus === true &&
		enabled(profile.bonus_applicable) &&
		bonusAmount > 0;
	if (includeBonus) {
		allowances.push({ code: 'bonus', label: 'Bonus', amount: bonusAmount });
	}
	const incentiveAmount = enabled(profile.incentive_applicable)
		? moneyOrZero(profile.incentive)
		: 0;
	if (incentiveAmount > 0) {
		allowances.push({
			code: 'incentive',
			label: 'Incentive',
			amount: incentiveAmount,
		});
	}
	const hasOtherComponent = monthlyPreview.components.some(
		(component) => component.code === 'other_allowances'
	);
	const otherAllowanceAmount = hasOtherComponent
		? 0
		: moneyOrZero(profile.other_allowances);
	if (otherAllowanceAmount > 0) {
		allowances.push({
			code: 'other_allowances',
			label: 'Other allowances',
			amount: otherAllowanceAmount,
		});
	}

	// Recoveries, each once. Loss-of-pay is never added here: monthly
	// payable days and hourly priced minutes already carry it.
	const recoveries: PayrollDraftAmountItem[] = [];
	const loanRecovery = enabled(profile.loan_active)
		? moneyOrZero(profile.loan_amount_per_month)
		: 0;
	if (loanRecovery > 0) {
		recoveries.push({
			code: 'loan_recovery',
			label: 'Loan recovery',
			amount: loanRecovery,
		});
	}
	const advanceDeduction = enabled(profile.advance_active)
		? moneyOrZero(profile.advance_amount)
		: 0;
	if (advanceDeduction > 0) {
		recoveries.push({
			code: 'advance_deduction',
			label: 'Advance deduction',
			amount: advanceDeduction,
		});
	}
	const otherDeductionsAmount = moneyOrZero(profile.other_deductions);
	if (otherDeductionsAmount > 0) {
		recoveries.push({
			code: 'other_deductions',
			label: 'Other deductions',
			amount: otherDeductionsAmount,
		});
	}
	const recoveriesTotal = round2(
		toNumber(recoveries.reduce((sum, item) => add(sum, item.amount), R(0)))
	);

	const adjustments: PayrollDraftAdjustmentItem[] = (
		input.adjustments ?? []
	).map((item) => ({
		code: item.code,
		label: item.label,
		amount: round2(item.amount),
		adjustment_id: item.adjustment_id ?? null,
		original_slip_id: item.original_slip_id ?? null,
		target_month: item.target_month ?? null,
		reason: item.reason ?? null,
		created_by: item.created_by ?? null,
	}));
	const adjustmentsTotal = round2(
		toNumber(adjustments.reduce((sum, item) => add(sum, item.amount), R(0)))
	);

	const monthlyEarnings =
		payTerms.pay_basis === 'monthly'
			? (monthlyPreview.monthly_earnings_prorated ?? 0)
			: null;
	const hourlyRegular =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.regular_amount
			: null;
	const hourlyOvertime =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.overtime_amount
			: null;
	const hourlyTotal =
		payTerms.pay_basis === 'hourly'
			? overtimePreview.totals.total_amount
			: null;
	const overtimeAmount =
		payTerms.pay_basis === 'monthly'
			? (overtimePreview.totals.overtime_amount ?? 0)
			: hourlyOvertime;

	const previewEarnings =
		payTerms.pay_basis === 'monthly'
			? (monthlyPreview.monthly_earnings_prorated ?? 0)
			: payTerms.pay_basis === 'hourly'
				? (hourlyTotal ?? 0)
				: 0;
	const allowanceTotal = round2(
		toNumber(allowances.reduce((sum, item) => add(sum, item.amount), R(0)))
	);
	const totalEarnings = round2(
		toNumber(
			add(
				previewEarnings,
				payTerms.pay_basis === 'monthly' ? (overtimeAmount ?? 0) : 0,
				allowanceTotal,
				adjustmentsTotal
			)
		)
	);

	const statutoryOutcome = input.statutory
		? {
				statutory: {
					pf_employee: round2(input.statutory.pf_employee ?? 0),
					esic_employee: round2(input.statutory.esic_employee ?? 0),
					pt: round2(input.statutory.pt ?? 0),
					mlwf: round2(input.statutory.mlwf ?? 0),
					retention: round2(input.statutory.retention ?? 0),
					lwf: round2(input.statutory.lwf ?? 0),
					pf_employer: round2(input.statutory.pf_employer ?? 0),
					esic_employer: round2(input.statutory.esic_employer ?? 0),
					mlwf_employer: round2(input.statutory.mlwf_employer ?? 0),
					insurance: round2(input.statutory.insurance ?? 0),
					gratuity: round2(input.statutory.gratuity ?? 0),
					pf_admin: round2(input.statutory.pf_admin ?? 0),
					edli: round2(input.statutory.edli ?? 0),
				} satisfies PayrollDraftStatutory,
				blockers: [] as PayrollDraftBlocker[],
			}
		: calculateStatutory({
				profile,
				month,
				earningsBase: totalEarnings,
				basicPlusDa,
				basic,
			});
	blockers.push(...statutoryOutcome.blockers);

	const taxOutcome = calculateIncomeTax({
		profile,
		salaryType: input.salary_type ?? null,
		earningsBase: totalEarnings,
		override: input.incomeTax ?? null,
	});
	blockers.push(...taxOutcome.blockers);

	const uniqueBlockers = dedupeBlockers(blockers);
	if (uniqueBlockers.length > 0) {
		return {
			status: 'blocked',
			blockers: uniqueBlockers,
			pay_basis: payTerms.pay_basis,
			pay_terms: payTerms,
			slip: null,
			calculation_snapshot: null,
		};
	}

	const { statutory } = statutoryOutcome;
	const { incomeTax } = taxOutcome;
	const totalDeductions = round2(
		toNumber(
			add(
				statutory.pf_employee,
				statutory.esic_employee,
				statutory.pt,
				statutory.mlwf,
				statutory.retention,
				statutory.lwf,
				incomeTax.tds,
				recoveriesTotal
			)
		)
	);
	const netPay = round2(toNumber(sub(totalEarnings, totalDeductions)));
	const totalEmployerContributions = round2(
		toNumber(
			add(
				statutory.pf_employer,
				statutory.esic_employer,
				statutory.mlwf_employer,
				statutory.insurance,
				statutory.gratuity,
				statutory.pf_admin,
				statutory.edli
			)
		)
	);
	const employerCost = round2(
		toNumber(add(totalEarnings, totalEmployerContributions))
	);

	const bonus = allowances.find((item) => item.code === 'bonus')?.amount ?? 0;
	const incentive =
		allowances.find((item) => item.code === 'incentive')?.amount ?? 0;
	const otherAllowancesColumn = round2(
		toNumber(add(componentOtherAllowances, otherAllowanceAmount))
	);

	const snapshot: PayrollCalculationSnapshot = {
		version: 1,
		month,
		employee_id: input.employee_id,
		pay_basis: payTerms.pay_basis as 'monthly' | 'hourly',
		salary_profile: {
			id: input.profile_id ?? null,
			source: input.profile_source ?? null,
			effective_from: dateText(profile.effective_from),
			effective_to: dateText(profile.effective_to),
		},
		pay_terms: payTerms,
		employment: {
			start: monthlyPreview.employment.start,
			end: monthlyPreview.employment.end,
			clip_start: monthlyPreview.employment.clip_start,
			clip_end: monthlyPreview.employment.clip_end,
		},
		monthly_preview:
			payTerms.pay_basis === 'monthly' ? monthlyPreview : null,
		overtime_preview: overtimePreview,
		time_evidence: timeEvidenceOf(input.days, fingerprint),
		allowances,
		recoveries,
		statutory,
		income_tax: incomeTax,
		adjustments,
		earnings: {
			monthly_earnings_prorated: monthlyEarnings,
			hourly_regular_amount: hourlyRegular,
			hourly_overtime_amount: hourlyOvertime,
			hourly_total_amount: hourlyTotal,
			overtime_amount: overtimeAmount ?? 0,
			bonus,
			incentive,
			other_allowances: otherAllowancesColumn,
		},
		deductions: {
			pf_employee: statutory.pf_employee,
			esic_employee: statutory.esic_employee,
			pt: statutory.pt,
			mlwf: statutory.mlwf,
			retention: statutory.retention,
			lwf: statutory.lwf,
			tds: incomeTax.tds,
			other_deductions: recoveriesTotal,
			loan_recovery: loanRecovery,
			advance_deduction: advanceDeduction,
			total_deductions: totalDeductions,
		},
		employer_contributions: {
			pf_employer: statutory.pf_employer,
			esic_employer: statutory.esic_employer,
			mlwf_employer: statutory.mlwf_employer,
			insurance: statutory.insurance,
			gratuity: statutory.gratuity,
			pf_admin: statutory.pf_admin,
			edli: statutory.edli,
			total_employer_contributions: totalEmployerContributions,
		},
		totals: {
			gross: totalEarnings,
			total_earnings: totalEarnings,
			total_deductions: totalDeductions,
			net_pay: netPay,
			total_employer_contributions: totalEmployerContributions,
			employer_cost: employerCost,
			adjustment_amount: adjustmentsTotal,
		},
	};

	const plTotal = integerOr(profile.pl_total, 21);
	const plUsed = integerOr(profile.pl_used, 0);
	const slip: PayrollDraftSlip = {
		month,
		employee_id: input.employee_id,
		gross: totalEarnings,
		ctc_used: 0,
		basis_hours:
			payTerms.pay_basis === 'hourly'
				? (overtimePreview.totals.payable_hours ?? 0)
				: 0,
		hourly_rate: payTerms.hourly_wage ?? 0,
		logged_hours:
			payTerms.pay_basis === 'hourly'
				? (overtimePreview.totals.payable_hours ?? 0)
				: round2(monthlyPreview.project_minutes_known / 60),
		da_used: da,
		da,
		basic,
		basic_plus_da: basicPlusDa,
		hra,
		conveyance,
		call_allowance: callAllowance,
		other_allowances: otherAllowancesColumn,
		bonus,
		incentive,
		ot_rate: payTerms.overtime_rate ?? 0,
		total_earnings: totalEarnings,
		pf_employee: statutory.pf_employee,
		esic_employee: statutory.esic_employee,
		pt: statutory.pt,
		mlwf: statutory.mlwf,
		retention: statutory.retention,
		lwf: statutory.lwf,
		tds: incomeTax.tds,
		tds_percentage: incomeTax.tds_percentage,
		adjustment_amount: adjustmentsTotal,
		other_deductions: recoveriesTotal,
		loan_recovery: loanRecovery,
		advance_deduction: advanceDeduction,
		total_deductions: totalDeductions,
		net_pay: netPay,
		pf_employer: statutory.pf_employer,
		esic_employer: statutory.esic_employer,
		mlwf_employer: statutory.mlwf_employer,
		insurance: statutory.insurance,
		gratuity: statutory.gratuity,
		pf_admin: statutory.pf_admin,
		edli: statutory.edli,
		total_employer_contributions: totalEmployerContributions,
		employer_cost: employerCost,
		attendance: {
			standard_working_days: monthlyPreview.total_working_days,
			days_present: round2(
				(monthlyPreview.payable_days ?? 0) - monthlyPreview.paid_leave_days
			),
			days_absent: monthlyPreview.absent_days + monthlyPreview.unpaid_leave_days,
			days_leave: monthlyPreview.paid_leave_days,
			weekly_off: 0,
			holidays: 0,
			half_days: monthlyPreview.half_days,
			payable_days: monthlyPreview.payable_days ?? 0,
			lop_days: monthlyPreview.absent_days + monthlyPreview.unpaid_leave_days,
			overtime_hours: overtimePreview.totals.overtime_hours ?? 0,
			has_attendance_data: true,
		},
		full_month: {
			gross:
				payTerms.pay_basis === 'monthly'
					? round2(
							toNumber(
								add(
									monthlyPreview.monthly_earnings_full ?? 0,
									overtimeAmount ?? 0
								)
							)
						)
					: totalEarnings,
			other_allowances: otherAllowancesColumn,
		},
		lop_deduction: 0,
		pl_total: plTotal,
		pl_used: plUsed,
		pl_balance: integerOr(profile.pl_balance, plTotal - plUsed),
		payment_status: 'pending',
		remarks: null,
		calculation_snapshot: snapshot,
	};

	return {
		status: 'ready',
		blockers: [],
		pay_basis: payTerms.pay_basis,
		pay_terms: payTerms,
		slip,
		calculation_snapshot: snapshot,
	};
}

export type PayrollStaleReason =
	| 'missing_snapshot'
	| 'snapshot_version_unsupported'
	| 'agreement_changed'
	| 'terms_changed'
	| 'adjustments_changed'
	| 'time_changed';

export interface PayrollStaleEmployee {
	employee_id: number;
	employee_name: string | null;
	reason: PayrollStaleReason;
}

export interface PayrollStaleMember {
	employee_id: number;
	name?: string | null;
	profile_id?: number | null;
	profile_source?: string | null;
	salary_profile?: Record<string, unknown> | null;
}

export interface PayrollStaleSlip {
	employee_id: number;
	name?: string | null;
	employee_name?: string | null;
	calculation_snapshot?: unknown;
	payment_status?: string | null;
}

function parseSnapshot(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'string') {
		try {
			const parsed = JSON.parse(value) as unknown;
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function termsEqual(
	left: Record<string, unknown>,
	right: SalaryPayTerms
): boolean {
	const fields = (value: unknown): string[] =>
		Array.isArray(value)
			? value.map((entry) => String(entry)).sort()
			: [];
	return (
		(left.pay_basis ?? null) === right.pay_basis &&
		moneyOrNull(left.monthly_earnings ?? null) ===
			(right.monthly_earnings === null ? null : round2(right.monthly_earnings)) &&
		moneyOrNull(left.hourly_wage ?? null) ===
			(right.hourly_wage === null ? null : round2(right.hourly_wage)) &&
		moneyOrNull(left.overtime_rate ?? null) ===
			(right.overtime_rate === null ? null : round2(right.overtime_rate)) &&
		fields(left.conflicting_fields).join(',') ===
			[...right.conflicting_fields].sort().join(',')
	);
}

/**
 * Why one saved slip no longer matches the current agreement/time, or null
 * when it is current. Reasons are checked in a fixed priority order:
 * missing snapshot, unsupported version, changed agreement, changed terms,
 * changed adjustments, changed time. The time and adjustment checks run
 * only when their current evidence is supplied (the async loader computes
 * them); without it the pure check still covers snapshot, agreement and
 * terms. A paid slip is frozen history and is never stale for adjustments:
 * a pending adjustment for its month simply has no destination there.
 */
export function staleReasonForSlip(input: {
	member: PayrollStaleMember | null;
	slip: PayrollStaleSlip;
	currentTimeFingerprint?: string | null;
	pendingAdjustmentIds?: readonly number[];
}): PayrollStaleReason | null {
	const snapshot = parseSnapshot(input.slip.calculation_snapshot);
	if (!snapshot || snapshot.version === undefined) {
		return 'missing_snapshot';
	}
	if (snapshot.version !== 1) {
		return 'snapshot_version_unsupported';
	}

	const member = input.member;
	if (member) {
		const savedProfile = (snapshot.salary_profile ?? {}) as Record<
			string,
			unknown
		>;
		const profile = member.salary_profile ?? {};
		if (
			(savedProfile.id ?? null) !== (member.profile_id ?? null) ||
			(savedProfile.source ?? null) !== (member.profile_source ?? null) ||
			(savedProfile.effective_from ?? null) !==
				dateText(profile.effective_from) ||
			(savedProfile.effective_to ?? null) !== dateText(profile.effective_to)
		) {
			return 'agreement_changed';
		}
		const savedTerms = (snapshot.pay_terms ?? {}) as Record<string, unknown>;
		if (!termsEqual(savedTerms, payTermsOf(profile))) {
			return 'terms_changed';
		}
	}

	if (
		input.pendingAdjustmentIds !== undefined &&
		input.pendingAdjustmentIds.length > 0 &&
		input.slip.payment_status !== 'paid'
	) {
		const pricedIds = new Set(
			(Array.isArray(snapshot.adjustments) ? snapshot.adjustments : [])
				.map((item) =>
					item != null && typeof item === 'object'
						? Number((item as Record<string, unknown>).adjustment_id)
						: NaN
				)
				.filter((id) => Number.isInteger(id) && id > 0)
		);
		if (input.pendingAdjustmentIds.some((id) => !pricedIds.has(id))) {
			return 'adjustments_changed';
		}
	}

	if (
		input.currentTimeFingerprint !== undefined &&
		input.currentTimeFingerprint !== null
	) {
		const evidence = (snapshot.time_evidence ?? {}) as Record<
			string,
			unknown
		>;
		if (evidence.fingerprint !== input.currentTimeFingerprint) {
			return 'time_changed';
		}
	}
	return null;
}

/**
 * Every stale slip among `slips`, sorted by employee id. `timeFingerprints`
 * optionally carries current fingerprints keyed by employee id (a Map or a
 * plain record); slips whose employee is not in `members` can still be
 * flagged for a missing/unsupported snapshot.
 */
export function findStalePayrollEmployees(input: {
	members: readonly PayrollStaleMember[];
	slips: readonly PayrollStaleSlip[];
	timeFingerprints?:
		| Map<number, string>
		| Record<number, string>
		| null;
	pendingAdjustmentIdsByEmployee?:
		| Map<number, readonly number[]>
		| Record<number, readonly number[]>
		| null;
}): PayrollStaleEmployee[] {
	const memberById = new Map(
		input.members.map((member) => [Number(member.employee_id), member])
	);
	const fingerprintFor = (employeeId: number): string | null => {
		const fingerprints = input.timeFingerprints;
		if (!fingerprints) return null;
		if (fingerprints instanceof Map) {
			return fingerprints.get(employeeId) ?? null;
		}
		return fingerprints[employeeId] ?? null;
	};
	const pendingIdsFor = (employeeId: number): readonly number[] => {
		const pending = input.pendingAdjustmentIdsByEmployee;
		if (!pending) return [];
		if (pending instanceof Map) return pending.get(employeeId) ?? [];
		return pending[employeeId] ?? [];
	};

	const stale: PayrollStaleEmployee[] = [];
	for (const slip of [...input.slips].sort(
		(left, right) => Number(left.employee_id) - Number(right.employee_id)
	)) {
		const employeeId = Number(slip.employee_id);
		const member = memberById.get(employeeId) ?? null;
		const reason = staleReasonForSlip({
			member,
			slip,
			currentTimeFingerprint: fingerprintFor(employeeId),
			pendingAdjustmentIds: pendingIdsFor(employeeId),
		});
		if (reason) {
			stale.push({
				employee_id: employeeId,
				employee_name:
					slip.employee_name ?? slip.name ?? member?.name ?? null,
				reason,
			});
		}
	}
	return stale;
}
