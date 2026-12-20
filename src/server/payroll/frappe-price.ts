import { add, div, R, sub, toNumber } from '@/lib/money';
import type { FrappeCorrectionAdapterLine } from './frappe-corrections';
import {
	calculateFrappeComponents,
	type FrappeComponentAmount,
	type FrappePayTerms,
} from '@/lib/payroll-frappe-components';
import {
	calculateFrappeIndia,
	type FrappeIndiaConfig,
} from '@/lib/payroll-frappe-india';
import {
	calculateFrappeIncomeTax,
	type FrappeIncomeTaxInput,
} from '@/lib/payroll-frappe-income-tax';

export interface FrappePaymentCalendar {
	totalWorkingDays: number;
	paymentDays: number;
	partialEmployment: boolean;
	unpaidDays: number;
	endDate: string;
}

export interface FrappePricingInput {
	employeeId: number;
	month: string;
	employmentStart: string | null;
	employmentEnd: string | null;
	profileId: number;
	terms: FrappePayTerms;
	timesheet: { id: number | null; hours: number } | null;
	corrections?: readonly FrappeCorrectionAdapterLine[];
	calendar: FrappePaymentCalendar;
	periodEnd: string;
	india: FrappeIndiaConfig | null;
	indiaHistory?: Pick<
		Parameters<typeof calculateFrappeIndia>[0],
		'priorPeriodGrossPay' | 'priorPeriodProfessionalTaxDeducted'
	>;
	incomeTax: Omit<
		FrappeIncomeTaxInput,
		| 'currentTaxableEarnings'
		| 'currentFullMonthTaxableEarnings'
		| 'paymentDaysShare'
	> | null;
}

/**
 * The exact pricing inputs frozen into a slip snapshot, so a draft can be
 * repriced later from its ORIGINAL inputs (never current master data) with
 * manual line overrides applied. Corrections are frozen as adapter lines;
 * manual adjustments are never part of this shape.
 */
export interface FrappeFrozenPricingInput {
	employeeId: number;
	month: string;
	employmentStart: string | null;
	employmentEnd: string | null;
	profileId: number;
	terms: FrappePayTerms;
	timesheet: { id: number | null; hours: number } | null;
	corrections: readonly FrappeCorrectionAdapterLine[];
	calendar: FrappePaymentCalendar;
	periodEnd: string;
	india: FrappeIndiaConfig | null;
	indiaHistory?: Pick<
		Parameters<typeof calculateFrappeIndia>[0],
		'priorPeriodGrossPay' | 'priorPeriodProfessionalTaxDeducted'
	>;
	incomeTax: Omit<
		FrappeIncomeTaxInput,
		| 'currentTaxableEarnings'
		| 'currentFullMonthTaxableEarnings'
		| 'paymentDaysShare'
	> | null;
}

/** One manual draft line override, applied after components, before India/tax. */
export interface FrappeComponentOverride {
	componentType: 'earning' | 'deduction';
	name: string;
	abbreviation: string;
	amount: number;
}

export interface PriceFrappePayrollOptions {
	overrides?: readonly FrappeComponentOverride[];
}

export type FrappePriceOverrideErrorCode =
	| 'component_not_found'
	| 'component_ambiguous'
	| 'override_duplicate'
	| 'statutory_component_not_editable'
	| 'correction_component_not_editable'
	| 'excluded_component_not_editable';

/** A draft override named a line that cannot be priced as edited. */
export class FrappePriceOverrideError extends Error {
	constructor(
		readonly code: FrappePriceOverrideErrorCode,
		message: string
	) {
		super(message);
	}
}

/** The frozen pricing inputs a snapshot must carry to be repriced. */
export class FrappeSnapshotPricingInputError extends Error {
	readonly code = 'pricing_input_unavailable' as const;
	constructor(
		message = 'This Payroll Slip snapshot does not carry its frozen pricing inputs, so it cannot be repriced. Recalculate the draft from current inputs.'
	) {
		super(message);
	}
}

/**
 * Deduction/employer names the India engine or income tax owns. Mirrors the
 * replacement sets in {@link regionalReplacements} plus the tax names; a
 * line with one of these names is engine-computed, never a manual target.
 */
const STATUTORY_COMPONENT_NAMES: Record<string, true> = {
	'provident fund': true,
	'voluntary provident fund': true,
	'employer provident fund': true,
	'employer pension scheme': true,
	'employees deposit linked insurance': true,
	'epf admin charges': true,
	'employee state insurance': true,
	'employer state insurance': true,
	'professional tax': true,
	'labour welfare fund': true,
	'income tax': true,
	tds: true,
};

export function isFrappeStatutoryComponentName(name: string): boolean {
	return STATUTORY_COMPONENT_NAMES[name.trim().toLowerCase()] === true;
}

const clonePricingInput = (
	input: FrappePricingInput
): FrappeFrozenPricingInput =>
	JSON.parse(
		JSON.stringify({ ...input, corrections: input.corrections ?? [] })
	) as FrappeFrozenPricingInput;

function frozenPricingInputOf(value: unknown): FrappeFrozenPricingInput | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return null;
	}
	const employeeId: unknown =
		'employeeId' in value ? value.employeeId : undefined;
	const month: unknown = 'month' in value ? value.month : undefined;
	const profileId: unknown = 'profileId' in value ? value.profileId : undefined;
	const terms: unknown = 'terms' in value ? value.terms : undefined;
	const calendar: unknown = 'calendar' in value ? value.calendar : undefined;
	const periodEnd: unknown = 'periodEnd' in value ? value.periodEnd : undefined;
	if (
		typeof employeeId !== 'number' ||
		typeof month !== 'string' ||
		typeof profileId !== 'number' ||
		typeof terms !== 'object' ||
		terms === null ||
		!('basis' in terms) ||
		typeof terms.basis !== 'string' ||
		!('components' in terms) ||
		!Array.isArray(terms.components) ||
		typeof calendar !== 'object' ||
		calendar === null ||
		typeof periodEnd !== 'string'
	) {
		return null;
	}
	const employmentStart: unknown =
		'employmentStart' in value ? value.employmentStart : undefined;
	const employmentEnd: unknown =
		'employmentEnd' in value ? value.employmentEnd : undefined;
	const timesheetEntry: unknown =
		'timesheet' in value ? value.timesheet : undefined;
	const correctionsEntry: unknown =
		'corrections' in value ? value.corrections : undefined;
	const indiaEntry: unknown = 'india' in value ? value.india : undefined;
	const indiaHistoryEntry: unknown =
		'indiaHistory' in value ? value.indiaHistory : undefined;
	const incomeTaxEntry: unknown =
		'incomeTax' in value ? value.incomeTax : undefined;
	// Boundary cast: the shape checks above prove the scalar fields; the
	// nested config objects are validated by their calculators when priced.
	const frozenTerms = terms as FrappePayTerms;
	const frozenCalendar = calendar as FrappePaymentCalendar;
	return {
		employeeId,
		month,
		employmentStart:
			typeof employmentStart === 'string' ? employmentStart : null,
		employmentEnd: typeof employmentEnd === 'string' ? employmentEnd : null,
		profileId,
		terms: frozenTerms,
		timesheet:
			typeof timesheetEntry === 'object' && timesheetEntry !== null
				? (timesheetEntry as { id: number | null; hours: number })
				: null,
		corrections: Array.isArray(correctionsEntry)
			? (correctionsEntry as FrappeCorrectionAdapterLine[])
			: [],
		calendar: frozenCalendar,
		periodEnd,
		india:
			typeof indiaEntry === 'object' && indiaEntry !== null
				? (indiaEntry as FrappeIndiaConfig)
				: null,
		indiaHistory:
			typeof indiaHistoryEntry === 'object' && indiaHistoryEntry !== null
				? (indiaHistoryEntry as FrappeFrozenPricingInput['indiaHistory'])
				: undefined,
		incomeTax:
			typeof incomeTaxEntry === 'object' && incomeTaxEntry !== null
				? (incomeTaxEntry as FrappeFrozenPricingInput['incomeTax'])
				: null,
	};
}

/**
 * The frozen pricing inputs stored in a snapshot, or null when the snapshot
 * predates frozen inputs. Callers must refuse to reprice (never fall back
 * to the stored rows) when this returns null.
 */
export function frappeSnapshotPricingInput(
	snapshot: unknown
): FrappeFrozenPricingInput | null {
	let parsed: unknown = snapshot;
	if (typeof snapshot === 'string') {
		try {
			parsed = JSON.parse(snapshot) as unknown;
		} catch {
			return null;
		}
	} else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(snapshot)) {
		try {
			parsed = JSON.parse(snapshot.toString('utf8')) as unknown;
		} catch {
			return null;
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return null;
	}
	if (!('pricingInput' in parsed)) return null;
	return frozenPricingInputOf(parsed.pricingInput);
}

export interface FrappePricedSlipSnapshot {
	version: 1;
	basis: string;
	correctionIds: number[];
	profileId: number;
	timesheetId: number | null;
	payableHours: number | null;
	grossPay: number;
	roundedTotal: number;
	loan: number;
	advance: number;
	earnings: PricedRow[];
	deductions: MoneyLine[];
	employerContributions: MoneyLine[];
	calendar: FrappePaymentCalendar;
	paymentDays: number;
	totalWorkingDays: number;
	statutoryEvidence: Record<string, number> | null;
	employmentState: string | null;
	isPersonWithDisability: boolean;
	lwfExempted: boolean;
	epfApplicable: boolean;
	epfEnabled: boolean;
	esiEnabled: boolean;
	lwfEnabled: boolean;
	incomeTaxEvidence: ReturnType<typeof calculateFrappeIncomeTax> | null;
	taxableEarnings: number;
	taxDeducted: number;
	/** Original frozen inputs; changed only by generation/recalculation. */
	pricingInput: FrappeFrozenPricingInput;
	[key: string]: unknown;
}

export interface FrappePricedSlip {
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
	hra: number;
	conveyance: number;
	bonus: number;
	incentive: number;
	call_allowance: number;
	other_allowances: number;
	ot_rate: number;
	total_earnings: number;
	pf_employee: number;
	esic_employee: number;
	pt: number;
	mlwf: number;
	retention: number;
	lwf: number;
	tds: number;
	loan: number;
	advance: number;
	other_deductions: number;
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
		payable_days: number;
		lop_days: number;
		overtime_hours: number;
	};
	full_month: { gross: number };
	payment_status: string;
	frappe_snapshot: FrappePricedSlipSnapshot;
}

type MoneyLine = Pick<FrappeComponentAmount, 'name' | 'amount'> & {
	excludeFromTotal?: boolean;
};

const sum = (rows: readonly MoneyLine[]) =>
	rows.reduce(
		(total, row) => (row.excludeFromTotal ? total : add(total, row.amount)),
		R(0)
	);
const key = (name: string) => name.trim().toLowerCase();
const select = (rows: readonly MoneyLine[], names: readonly string[]) =>
	sum(rows.filter((row) => names.includes(key(row.name))));

function withRegionalAmounts<T extends MoneyLine>(
	rows: readonly T[],
	regional: readonly MoneyLine[],
	replace: ReadonlySet<string>
): MoneyLine[] {
	// Correction (Additional Salary) lines keep their identity even when
	// named like a computed statutory row: regional replacement must never
	// silently drop a priced correction. Recording such a correction is
	// refused upstream, so this is a preservation guarantee, not a filing
	// path — statutory evidence reconciles engine rows only.
	return [
		...rows.filter(
			(row) => !replace.has(key(row.name)) || 'additionalSalary' in row
		),
		...regional,
	];
}

function regionalReplacements(config: FrappeIndiaConfig | null) {
	const deductions = new Set<string>();
	const employer = new Set<string>();
	if (config?.enableEpf) {
		for (const name of ['provident fund', 'voluntary provident fund'])
			deductions.add(name);
		for (const name of [
			'employer provident fund',
			'employer pension scheme',
			'employees deposit linked insurance',
			'epf admin charges',
		])
			employer.add(name);
	}
	if (config?.enableEsic) {
		deductions.add('employee state insurance');
		employer.add('employer state insurance');
	}
	if (config?.enableProfessionalTax) deductions.add('professional tax');
	if (config?.enableLwf) deductions.add('labour welfare fund');
	return { deductions, employer };
}

type PricedRow = FrappeComponentAmount & {
	additionalSalary?: string;
	sourceMonth?: string;
};

/**
 * Apply manual draft overrides to merged component rows. Amount only:
 * `defaultAmount` (full-cycle wage evidence) is untouched, matching a
 * manual line edit after calculation. Statutory names, correction lines
 * and excluded-from-total lines refuse by name.
 */
function applyComponentOverrides(
	earnings: PricedRow[],
	structureDeductions: PricedRow[],
	overrides: readonly FrappeComponentOverride[]
): void {
	const applied = new Set<string>();
	for (const override of overrides) {
		const rows =
			override.componentType === 'earning' ? earnings : structureDeductions;
		const found: { row: PricedRow; index: number }[] = [];
		rows.forEach((row, index) => {
			if (
				row.name === override.name &&
				(row.abbreviation ?? '') === override.abbreviation
			) {
				found.push({ row, index });
			}
		});
		if (found.length === 0) {
			throw new FrappePriceOverrideError(
				'component_not_found',
				`No ${override.componentType} line "${override.name}" (${override.abbreviation}) exists on this slip.`
			);
		}
		if (found.length > 1) {
			throw new FrappePriceOverrideError(
				'component_ambiguous',
				`More than one ${override.componentType} line "${override.name}" (${override.abbreviation}) exists; the line cannot be identified exactly.`
			);
		}
		const identity = `${override.componentType}:${override.name}:${override.abbreviation}`;
		if (applied.has(identity)) {
			throw new FrappePriceOverrideError(
				'override_duplicate',
				`The ${override.componentType} line "${override.name}" (${override.abbreviation}) is overridden more than once.`
			);
		}
		applied.add(identity);
		const { row, index } = found[0];
		if (row.additionalSalary !== undefined) {
			throw new FrappePriceOverrideError(
				'correction_component_not_editable',
				`The ${override.componentType} line "${override.name}" comes from a Payroll Correction and cannot be edited on the slip.`
			);
		}
		if (
			override.componentType === 'deduction' &&
			isFrappeStatutoryComponentName(row.name)
		) {
			throw new FrappePriceOverrideError(
				'statutory_component_not_editable',
				`The deduction line "${override.name}" is calculated by the statutory/tax engine and cannot be edited.`
			);
		}
		if (row.excludeFromTotal) {
			throw new FrappePriceOverrideError(
				'excluded_component_not_editable',
				`The ${override.componentType} line "${override.name}" is excluded from the slip totals and cannot be edited.`
			);
		}
		rows[index] = { ...row, amount: override.amount };
	}
}

/**
 * Price a slip from reviewed agreement, calendar and submitted time; never
 * read legacy CTC. Draft overrides (when given) replace merged component
 * row amounts before gross, India and income-tax calculation, so every
 * statutory/tax figure is recomputed from the edited rows. The snapshot
 * freezes the original pricing inputs for later repricing.
 */
export function priceFrappePayroll(
	input: FrappePricingInput,
	options?: PriceFrappePayrollOptions
): FrappePricedSlip {
	const { calendar, terms } = input;
	if (terms.basis === 'timesheet' && input.timesheet === null) {
		throw new Error(
			'A submitted Timesheet is required to calculate hourly wages.'
		);
	}
	const payableHours =
		terms.basis === 'timesheet' ? input.timesheet?.hours : undefined;
	const components = calculateFrappeComponents({
		...calendar,
		terms,
		payableHours,
	});
	const earnings: PricedRow[] = [...components.earnings];
	const structureDeductions: PricedRow[] = [...components.deductions];
	for (const correction of input.corrections ?? []) {
		const line = {
			name: correction.component_name,
			abbreviation: correction.component_abbreviation ?? '',
			amount: correction.amount,
			defaultAmount: 0,
			excludeFromTotal: false,
			taxable: correction.taxable,
			additionalSalary: String(correction.correction_id),
			sourceMonth: correction.source_month,
		};
		if (correction.component_type === 'earning') {
			earnings.push(line);
		} else structureDeductions.push(line);
	}
	if (options?.overrides && options.overrides.length > 0) {
		applyComponentOverrides(earnings, structureDeductions, options.overrides);
	}
	const additionalTaxable = earnings
		.filter((row) => row.additionalSalary !== undefined && row.taxable)
		.reduce((total, row) => add(total, row.amount), R(0));
	const grossPay = toNumber(sum(earnings));
	const fullMonthGross = toNumber(
		earnings.reduce(
			(total, row) =>
				row.excludeFromTotal ? total : add(total, row.defaultAmount),
			R(0)
		)
	);
	const taxableRows = earnings.filter(
		(row) => row.taxable && !row.excludeFromTotal
	);
	const taxableEarnings = toNumber(sum(taxableRows));
	const fullMonthTaxable = toNumber(
		taxableRows.reduce((total, row) => add(total, row.defaultAmount), R(0))
	);
	const regional = input.india
		? calculateFrappeIndia({
				startDate: input.month,
				endDate: input.periodEnd,
				dateOfJoining: input.employmentStart ?? undefined,
				relievingDate: input.employmentEnd ?? undefined,
				grossPay,
				earnings,
				paymentDays: calendar.paymentDays,
				totalWorkingDays: calendar.totalWorkingDays,
				config: input.india,
				...input.indiaHistory,
			})
		: null;
	const tax = input.incomeTax
		? calculateFrappeIncomeTax({
				...input.incomeTax,
				currentTaxableEarnings: toNumber(
					sub(taxableEarnings, additionalTaxable)
				),
				currentFullMonthTaxableEarnings: fullMonthTaxable,
				additionalTaxableEarnings: toNumber(
					add(input.incomeTax.additionalTaxableEarnings ?? 0, additionalTaxable)
				),
				paymentDaysShare:
					calendar.totalWorkingDays > 0
						? toNumber(div(calendar.paymentDays, calendar.totalWorkingDays))
						: 0,
			})
		: null;
	const replacements = regionalReplacements(input.india);
	const taxNames = ['income tax', 'tds'];
	if (tax) for (const name of taxNames) replacements.deductions.add(name);
	const deductions = withRegionalAmounts(
		structureDeductions,
		regional?.deductions ?? [],
		replacements.deductions
	);
	if (tax && tax.deduction > 0)
		deductions.push({ name: 'Income Tax', amount: tax.deduction });
	const employerContributions = withRegionalAmounts(
		components.employerContributions,
		regional?.employerContributions ?? [],
		replacements.employer
	);
	const earningsAt = (names: string[]) => toNumber(select(earnings, names));
	const deductionsAt = (names: string[]) => toNumber(select(deductions, names));
	const employerAt = (names: string[]) =>
		toNumber(select(employerContributions, names));
	const basic = earningsAt([
		'basic',
		'basic salary',
		'basic pay',
		'basic wages',
		'basic + da',
	]);
	const da = earningsAt(['da', 'dearness allowance', 'dearness pay']);
	const hra = earningsAt(['hra', 'house rent allowance']);
	const conveyance = earningsAt(['conveyance', 'conveyance allowance']);
	const callAllowance = earningsAt(['call allowance']);
	const bonus = earningsAt(['bonus']);
	const incentive = earningsAt(['incentive']);
	const pf = deductionsAt(['provident fund', 'voluntary provident fund']);
	const esi = deductionsAt(['employee state insurance']);
	const pt = deductionsAt(['professional tax']);
	const lwf = deductionsAt(['labour welfare fund']);
	const isMaharashtra = input.india?.employmentState === 'Maharashtra';
	const tds = deductionsAt(taxNames);
	const retention = deductionsAt(['retention']);
	const loan = deductionsAt(['loan', 'loan recovery', 'loan repayment']);
	const advance = deductionsAt([
		'advance',
		'advance deduction',
		'salary advance',
	]);
	const deductionTotal = sum(deductions);
	const employerTotal = sum(employerContributions);
	const net = sub(grossPay, deductionTotal);
	const employerCost = toNumber(add(grossPay, employerTotal));
	return {
		month: input.month,
		employee_id: input.employeeId,
		gross: grossPay,
		ctc_used: 0,
		basis_hours: 0,
		hourly_rate: terms.basis === 'timesheet' ? terms.hourlyRate : 0,
		logged_hours: payableHours ?? 0,
		da_used: da,
		da,
		basic,
		hra,
		conveyance,
		bonus,
		incentive,
		call_allowance: callAllowance,
		other_allowances: toNumber(
			sub(
				grossPay,
				add(basic, da, hra, conveyance, callAllowance, bonus, incentive)
			)
		),
		ot_rate: 0,
		total_earnings: grossPay,
		pf_employee: pf,
		esic_employee: esi,
		pt,
		mlwf: isMaharashtra ? lwf : 0,
		lwf: isMaharashtra ? 0 : lwf,
		tds,
		retention,
		loan,
		advance,
		other_deductions: toNumber(
			sub(deductionTotal, add(pf, esi, pt, lwf, tds, retention))
		),
		total_deductions: toNumber(deductionTotal),
		net_pay: toNumber(net),
		pf_employer: employerAt([
			'employer provident fund',
			'employer pension scheme',
		]),
		esic_employer: employerAt(['employer state insurance']),
		mlwf_employer: isMaharashtra
			? (regional?.evidence.lwfEmployerAmount ?? 0)
			: 0,
		insurance: employerAt(['insurance']),
		gratuity: employerAt(['gratuity']),
		pf_admin: employerAt(['epf admin charges']),
		edli: employerAt(['employees deposit linked insurance']),
		total_employer_contributions: toNumber(employerTotal),
		employer_cost: employerCost,
		attendance: {
			standard_working_days: calendar.totalWorkingDays,
			days_present: calendar.paymentDays,
			days_absent: 0,
			days_leave: calendar.unpaidDays,
			payable_days: calendar.paymentDays,
			lop_days: calendar.unpaidDays,
			overtime_hours: 0,
		},
		full_month: { gross: fullMonthGross },
		payment_status: 'pending',
		frappe_snapshot: {
			version: 1,
			basis: terms.basis,
			correctionIds: input.corrections?.map((line) => line.correction_id) ?? [],
			profileId: input.profileId,
			timesheetId:
				terms.basis === 'timesheet' ? (input.timesheet?.id ?? null) : null,
			payableHours: payableHours ?? null,
			grossPay,
			roundedTotal: toNumber(net.toDecimalPlaces(0, 6)), // upstream default: ties to even at zero precision
			loan,
			advance,
			earnings,
			deductions,
			employerContributions,
			calendar,
			paymentDays: calendar.paymentDays,
			totalWorkingDays: calendar.totalWorkingDays,
			statutoryEvidence: regional?.evidence ?? null,
			employmentState: input.india?.employmentState ?? null,
			isPersonWithDisability: input.india?.isPersonWithDisability ?? false,
			lwfExempted: input.india?.lwfExempted ?? false,
			epfApplicable: input.india?.epfApplicable ?? false,
			epfEnabled: input.india?.enableEpf ?? false,
			esiEnabled: input.india?.enableEsic ?? false,
			lwfEnabled: input.india?.enableLwf ?? false,
			incomeTaxEvidence: tax,
			taxableEarnings,
			taxDeducted: tds,
			pricingInput: clonePricingInput(input),
		},
	};
}

/**
 * Reprice a stored snapshot from its ORIGINAL frozen pricing inputs with
 * manual overrides applied. There is deliberately no fallback to the
 * stored component rows: a snapshot without frozen inputs refuses by
 * name, and the caller routes it to recalculation from current inputs.
 */
export function priceFrappePayrollFromSnapshot(
	snapshot: unknown,
	overrides?: readonly FrappeComponentOverride[]
): FrappePricedSlip {
	const frozen = frappeSnapshotPricingInput(snapshot);
	if (!frozen) {
		throw new FrappeSnapshotPricingInputError();
	}
	return priceFrappePayroll(
		{ ...frozen, corrections: frozen.corrections },
		overrides && overrides.length > 0 ? { overrides } : undefined
	);
}
