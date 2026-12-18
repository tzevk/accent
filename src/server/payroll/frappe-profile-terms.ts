import Decimal from 'decimal.js';

import { pctOf, R } from '@/lib/money';
import type {
	FrappeComponent,
	FrappePayTerms,
} from '@/lib/payroll-frappe-components';
import type { FrappeIndiaConfig } from '@/lib/payroll-frappe-india';
import { resolveSalaryCtc } from '@/lib/salary-ctc';

/**
 * Derive Frappe-compatible pay terms from Accent's canonical Salary Profile.
 *
 * Accent records monthly CTC plus salary type, standard daily hours, standard
 * working days, optional component overrides, applicability flags and TDS.
 * Those fields are the input contract here; operators do not maintain a second
 * reviewed terms payload. Hourly Salary Types pay the logged Timesheet hours at
 * the profile's monthly CTC rate; every other type pays a monthly split of CTC
 * prorated by the payment calendar.
 */

export interface FrappeProfileEmployee {
	state?: string | null;
	gender?: string | null;
	dob?: string | null;
}

export interface DerivedFrappeProfilePayroll {
	terms: FrappePayTerms;
	india: FrappeIndiaConfig | null;
}

export interface DeriveFrappeProfileOptions {
	/** Total working days in the pay month; required for hourly Salary Types. */
	workingDays?: number | null;
}

export class FrappeProfileTermsError extends Error {
	readonly code: 'employee_state_missing' | 'terms_invalid';

	constructor(
		code: 'employee_state_missing' | 'terms_invalid',
		message: string
	) {
		super(message);
		this.name = 'FrappeProfileTermsError';
		this.code = code;
	}
}

function enabled(value: unknown): boolean {
	return (
		value === true ||
		value === 1 ||
		value === '1' ||
		value === 'true' ||
		value === 'TRUE'
	);
}

function text(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed;
}

function amount(value: unknown): Decimal | null {
	if (value === undefined || value === null || value === '') return null;
	let parsed: Decimal;
	try {
		parsed = R(value as Decimal.Value);
	} catch {
		return null;
	}
	if (!parsed.isFinite()) return null;
	return parsed.lt(0) ? R(0) : parsed;
}

function round2(value: Decimal): Decimal {
	return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function component(
	name: string,
	abbreviation: string,
	type: FrappeComponent['type'],
	amountValue: Decimal,
	options: Omit<
		FrappeComponent,
		'name' | 'abbreviation' | 'type' | 'amount'
	> = {}
): FrappeComponent {
	return {
		name,
		abbreviation,
		type,
		amount: round2(amountValue).toNumber(),
		...options,
	};
}

function positive(value: Decimal | null): value is Decimal {
	return value !== null && value.gt(0);
}

function indiaConfigFor(
	profile: Record<string, unknown>,
	employee: FrappeProfileEmployee
): FrappeIndiaConfig | null {
	const pf = enabled(profile.pf_applicable);
	const esic = enabled(profile.esic_applicable);
	const pt = enabled(profile.pt_applicable);
	const lwf = enabled(profile.mlwf_applicable);
	if (!pf && !esic && !pt && !lwf) return null;

	const state = text(employee.state);
	if ((pt || lwf) && state === null) {
		throw new FrappeProfileTermsError(
			'employee_state_missing',
			'Employee state is missing. Set State on the Employee record; it is required for Professional Tax and MLWF.'
		);
	}
	const gender = text(employee.gender);
	const dob = text(employee.dob);
	return {
		enableEpf: pf,
		epfApplicable: pf,
		...(esic ? { enableEsic: true } : {}),
		...(pt ? { enableProfessionalTax: true } : {}),
		...(lwf ? { enableLwf: true } : {}),
		...(state ? { employmentState: state } : {}),
		...(gender ? { gender } : {}),
		...(dob ? { dateOfBirth: dob } : {}),
	};
}

function extraComponents(
	profile: Record<string, unknown>,
	manual: boolean,
	salaryType: string
): FrappeComponent[] {
	const components: FrappeComponent[] = [];

	const otherAllowances = amount(profile.other_allowances);
	if (positive(otherAllowances)) {
		components.push(
			component(
				'Other Allowances',
				'OTHER_ALLOWANCES',
				'earning',
				otherAllowances,
				{ dependsOnPaymentDays: false }
			)
		);
	}

	const bonus = amount(profile.bonus);
	if (
		positive(bonus) &&
		(enabled(profile.monthly_bonus) ||
			enabled(profile.bonus_applicable) ||
			(manual && amount(profile.bonus) !== null))
	) {
		components.push(
			component('Bonus', 'BONUS', 'earning', bonus, {
				dependsOnPaymentDays: false,
			})
		);
	}

	const incentive = amount(profile.incentive);
	if (enabled(profile.incentive_applicable) && positive(incentive)) {
		components.push(
			component('Incentive', 'INCENTIVE', 'earning', incentive, {
				dependsOnPaymentDays: false,
			})
		);
	}

	const retention = amount(profile.retention);
	if (enabled(profile.retention_applicable) && positive(retention)) {
		components.push(
			component('Retention', 'RETENTION', 'deduction', retention, {
				dependsOnPaymentDays: false,
			})
		);
	}

	const insurance = amount(profile.insurance);
	if (enabled(profile.insurance_applicable) && positive(insurance)) {
		components.push(
			component('Insurance', 'INSURANCE', 'employer', insurance, {
				dependsOnPaymentDays: false,
			})
		);
	}

	const loan = amount(profile.loan_amount_per_month);
	if (enabled(profile.loan_active) && positive(loan)) {
		components.push(
			component('Loan', 'LOAN', 'deduction', loan, {
				dependsOnPaymentDays: false,
			})
		);
	}

	const advance = amount(profile.advance_amount);
	if (enabled(profile.advance_active) && positive(advance)) {
		components.push(
			component('Advance', 'ADVANCE', 'deduction', advance, {
				dependsOnPaymentDays: false,
			})
		);
	}

	let tdsRate = amount(profile.tds_percentage);
	if (tdsRate === null && salaryType === 'contract') tdsRate = R(10);
	if (tdsRate !== null && tdsRate.gt(0) && tdsRate.lte(100)) {
		components.push({
			name: 'Income Tax',
			abbreviation: 'TDS',
			type: 'deduction',
			formula: `gross_pay * ${tdsRate.toString()} / 100`,
			dependsOnPaymentDays: false,
			taxable: false,
		});
	}

	return components;
}

/**
 * Derive the Frappe terms and India configuration for one canonical profile.
 * Throws when the profile has no usable monthly CTC: the caller turns that
 * into a named Employee blocker instead of inventing a zero.
 */
export function deriveFrappeProfilePayroll(
	profile: Record<string, unknown>,
	employee: FrappeProfileEmployee = {},
	options: DeriveFrappeProfileOptions = {}
): DerivedFrappeProfilePayroll {
	const ctc = resolveSalaryCtc(profile);
	if (ctc.status !== 'resolved') {
		throw new Error(
			ctc.status === 'invalid'
				? `Salary Profile has an invalid monthly CTC in ${ctc.source} (${ctc.reason})`
				: 'Salary Profile has no monthly CTC'
		);
	}
	const monthlyCtc = ctc.amount;
	const salaryType = (text(profile.salary_type) ?? 'monthly').toLowerCase();
	const manual = enabled(profile.is_manual_override);
	const india = indiaConfigFor(profile, employee);

	if (salaryType === 'hourly') {
		const workingDays = options.workingDays;
		if (
			typeof workingDays !== 'number' ||
			!Number.isFinite(workingDays) ||
			workingDays <= 0
		) {
			throw new Error(
				'The monthly working-day calendar is unavailable; hourly pay cannot be derived.'
			);
		}
		const hoursPerDay = amount(profile.std_hours_per_day) ?? R(8);
		if (hoursPerDay.lte(0)) {
			throw new Error(
				'Salary Profile needs positive standard daily hours to price hourly pay'
			);
		}
		const basisHours = R(workingDays).times(hoursPerDay);
		const hourlyRate = monthlyCtc.div(basisHours);
		const components: FrappeComponent[] = [
			{
				name: 'Timesheet Wages',
				abbreviation: 'TIMESHEET_WAGES',
				type: 'earning',
				statistical: true,
			},
			{
				name: 'HRA',
				abbreviation: 'HRA',
				type: 'earning',
				formula: `TIMESHEET_WAGES * ${R(20).div(100).toString()}`,
				dependsOnPaymentDays: false,
			},
			{
				name: 'Conveyance',
				abbreviation: 'CONVEYANCE',
				type: 'earning',
				formula: `TIMESHEET_WAGES * ${R(10).div(100).toString()}`,
				dependsOnPaymentDays: false,
			},
			{
				name: 'Call Allowance',
				abbreviation: 'CALL_ALLOWANCE',
				type: 'earning',
				formula: `TIMESHEET_WAGES * ${R(10).div(100).toString()}`,
				dependsOnPaymentDays: false,
			},
			{
				name: 'Basic',
				abbreviation: 'BASIC',
				type: 'earning',
				formula: 'TIMESHEET_WAGES - HRA - CONVEYANCE - CALL_ALLOWANCE',
				dependsOnPaymentDays: false,
			},
			...extraComponents(profile, manual, salaryType),
		];
		return {
			terms: {
				basis: 'timesheet',
				hourlyRate: hourlyRate.toNumber(),
				hourlyComponent: 'Timesheet Wages',
				components,
			},
			india,
		};
	}

	const hraOverride = manual ? amount(profile.hra) : null;
	const conveyanceOverride = manual ? amount(profile.conveyance) : null;
	const callOverride = manual ? amount(profile.call_allowance) : null;
	const daOverride = manual ? amount(profile.da) : null;
	const basicOverride = manual ? amount(profile.basic) : null;
	const basicPlusDaOverride = manual ? amount(profile.basic_plus_da) : null;

	const hra = round2(hraOverride ?? pctOf(monthlyCtc, 20, 2));
	const conveyance = round2(conveyanceOverride ?? pctOf(monthlyCtc, 10, 2));
	const callAllowance = round2(callOverride ?? pctOf(monthlyCtc, 10, 2));
	const da = round2(daOverride ?? R(0));
	let basic: Decimal;
	if (basicOverride !== null) {
		basic = round2(basicOverride);
	} else if (basicPlusDaOverride !== null) {
		basic = round2(basicPlusDaOverride.minus(da));
		if (basic.lt(0)) basic = R(0);
	} else {
		basic = round2(
			monthlyCtc.minus(da).minus(hra).minus(conveyance).minus(callAllowance)
		);
		if (basic.lt(0)) basic = R(0);
	}

	const components: FrappeComponent[] = [
		component('Basic', 'BASIC', 'earning', basic, {
			dependsOnPaymentDays: true,
		}),
	];
	if (positive(da)) {
		components.push(
			component('DA', 'DA', 'earning', da, { dependsOnPaymentDays: true })
		);
	}
	if (positive(hra)) {
		components.push(
			component('HRA', 'HRA', 'earning', hra, { dependsOnPaymentDays: true })
		);
	}
	if (positive(conveyance)) {
		components.push(
			component('Conveyance', 'CONVEYANCE', 'earning', conveyance, {
				dependsOnPaymentDays: true,
			})
		);
	}
	if (positive(callAllowance)) {
		components.push(
			component('Call Allowance', 'CALL_ALLOWANCE', 'earning', callAllowance, {
				dependsOnPaymentDays: true,
			})
		);
	}
	components.push(...extraComponents(profile, manual, salaryType));

	return {
		terms: {
			basis: 'monthly',
			components,
		},
		india,
	};
}
