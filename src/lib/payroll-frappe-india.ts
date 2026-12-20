import { add, div, mul, pctOf, R, sub, toNumber } from '@/lib/money';
import type Decimal from 'decimal.js';

/**
 * Frappe-shaped India statutory deductions and employer contributions for one
 * Accent Payroll Slip period, calculated purely from the slip inputs.
 *
 * This is an independent implementation of the published India Payroll rules
 * (EPF/EPS/VPF/EDLI/admin, ESIC, Professional Tax and Labour Welfare Fund),
 * following ADR-0039 and ADR-0040. It reads no database, clock or settings:
 * the caller supplies the pay period, dated employment bounds, gross pay,
 * earning rows and the statutory configuration.
 *
 * Wage bases:
 * - PF and ESI wages count only Basic, Dearness Allowance and Retaining
 *   Allowance earning rows, and never Additional Salary rows.
 * - Employee EPF and ESI are levied on the paid wage (`amount`), which is the
 *   LOP-prorated wage actually paid. ESI coverage is judged on the full-cycle
 *   wage (`defaultAmount`), so LOP cannot pull a high earner into ESIC.
 * - Employer EPF/EPS/EDLI/admin and employer ESIC use the wage field named by
 *   `config.employerWageBasis`: `paid` for a salary slip, `fullCycle` when an
 *   assignment (CTC) evaluates a full cycle.
 * - ESI wage rows that are statistical or excluded from the slip total do not
 *   count. PF wage rows follow the upstream rule and ignore those flags.
 *
 * Only positive rows are returned. `evidence` always carries every key below
 * (zero when a statute does not apply) so registers and exports can read the
 * wage bases without recomputing them.
 */

export const PROVIDENT_FUND_COMPONENT = 'Provident Fund';
export const VOLUNTARY_PROVIDENT_FUND_COMPONENT = 'Voluntary Provident Fund';
export const EMPLOYER_PROVIDENT_FUND_COMPONENT = 'Employer Provident Fund';
export const EMPLOYER_PENSION_SCHEME_COMPONENT = 'Employer Pension Scheme';
export const EMPLOYEES_DEPOSIT_LINKED_INSURANCE_COMPONENT =
	'Employees Deposit Linked Insurance';
export const EPF_ADMIN_CHARGES_COMPONENT = 'EPF Admin Charges';
export const EMPLOYEE_STATE_INSURANCE_COMPONENT = 'Employee State Insurance';
export const EMPLOYER_STATE_INSURANCE_COMPONENT = 'Employer State Insurance';
export const PROFESSIONAL_TAX_COMPONENT = 'Professional Tax';
export const LABOUR_WELFARE_FUND_COMPONENT = 'Labour Welfare Fund';

export interface FrappeIndiaEarningRow {
	name: string;
	/** Paid wage for the period (LOP-prorated where applicable). */
	amount: number;
	/** Full-cycle wage with no LOP reduction. */
	defaultAmount: number;
	/** Row excluded from the slip total; ESI wage ignores it, PF wage does not. */
	excludeFromTotal?: boolean;
	/** Statistical row; ESI wage ignores it, PF wage does not. */
	statisticalComponent?: boolean;
	/** Truthy when the row comes from an Additional Salary; never a PF/ESI wage. */
	additionalSalary?: boolean | string;
}

export type FrappeIndiaEmployerWageBasis = 'paid' | 'fullCycle';
export type FrappeIndiaVpfMode = 'Amount' | 'Percentage';

export interface FrappeIndiaConfig {
	/** Company master switches. An undefined switch is off. */
	enableEpf?: boolean;
	enableEsic?: boolean;
	enableProfessionalTax?: boolean;
	enableLwf?: boolean;
	/** Per-assignment EPF opt-in. Undefined is off. */
	epfApplicable?: boolean;
	/** Contribute on the actual PF wage instead of the statutory ceiling. */
	contributeOnActualPfWage?: boolean;
	/** EPS member on 1 Sept 2014 (or joined EPF within the ceiling). */
	epsMember?: boolean;
	/** VPF election mode; defaults to 'Amount'. */
	vpfMode?: FrappeIndiaVpfMode;
	vpfPercentage?: number;
	vpfAmount?: number;
	isPersonWithDisability?: boolean;
	employmentState?: string;
	lwfExempted?: boolean;
	/** Employee gender; the exact value 'Female' drives state women exemptions. */
	gender?: string;
	/** Employee date of birth, YYYY-MM-DD. Drives EPS age-58 and PT senior rules. */
	dateOfBirth?: string;
	/** Wage field for employer contributions; defaults to 'paid'. */
	employerWageBasis?: FrappeIndiaEmployerWageBasis;
}

export interface FrappeIndiaInput {
	/** Pay period start, YYYY-MM-DD inclusive. */
	startDate: string;
	/** Pay period end, YYYY-MM-DD inclusive. */
	endDate: string;
	dateOfJoining?: string;
	relievingDate?: string;
	/** Slip gross pay. Basis for monthly PT, and the current-period share of periodic PT. */
	grossPay: number;
	earnings: FrappeIndiaEarningRow[];
	/** Paid days in the period; only used to prorate Amount-mode VPF. */
	paymentDays?: number;
	totalWorkingDays?: number;
	/** PT periodic states: submitted gross in the same period, excluding this slip. */
	priorPeriodGrossPay?: number;
	/** PT periodic states: Professional Tax already deducted in the same period. */
	priorPeriodProfessionalTaxDeducted?: number;
	config: FrappeIndiaConfig;
}

export interface FrappeIndiaRow {
	name: string;
	amount: number;
}

export interface FrappeIndiaResult {
	deductions: FrappeIndiaRow[];
	employerContributions: FrappeIndiaRow[];
	evidence: Record<string, number>;
}

// --- Statutory rates and ceilings -------------------------------------------

const EPF_RATE_PCT = 12;
const EPS_RATE_PCT = 8.33;
const EDLI_RATE_PCT = 0.5;
const EPF_ADMIN_RATE_PCT = 0.5;
const ESI_EMPLOYEE_RATE_PCT = 0.75;
const ESI_EMPLOYER_RATE_PCT = 3.25;

const EPF_PREVIOUS_CEILING = 15_000;
const EPF_REVISED_CEILING = 25_000;
const EPF_CEILING_REVISED_ON = '2026-09-17';
const ESI_CEILING = 21_000;
const ESI_CEILING_DISABILITY = 25_000;

const DAY_MS = 86_400_000;

// --- Date helpers (date-only, timezone-free) ---------------------------------

function parseDate(value: string): number {
	const [year, month, day] = value.slice(0, 10).split('-').map(Number);
	return Date.UTC(year, month - 1, day);
}

function dayDiff(fromUtc: number, toUtc: number): number {
	return Math.round((toUtc - fromUtc) / DAY_MS);
}

function monthOf(utcDate: number): number {
	return new Date(utcDate).getUTCMonth() + 1;
}

/** The date `years` after `utcDate`; a 29 Feb birthdays lands on 28 Feb in a non-leap year. */
function anniversary(utcDate: number, years: number): number {
	const birth = new Date(utcDate);
	const year = birth.getUTCFullYear() + years;
	const month = birth.getUTCMonth();
	const day = birth.getUTCDate();
	const candidate = Date.UTC(year, month, day);
	// Date.UTC rolls an invalid 29 Feb into 1 Mar; pull it back to 28 Feb.
	return new Date(candidate).getUTCDate() === day
		? candidate
		: Date.UTC(year, month, day - 1);
}

// --- EPF wage ceilings --------------------------------------------------------

interface CeilingShare {
	ceiling: number;
	share: number;
}

function ceilingShares(startUtc: number, endUtc: number): CeilingShare[] {
	const revisedOn = parseDate(EPF_CEILING_REVISED_ON);
	if (startUtc >= revisedOn)
		return [{ ceiling: EPF_REVISED_CEILING, share: 1 }];
	if (endUtc < revisedOn) return [{ ceiling: EPF_PREVIOUS_CEILING, share: 1 }];
	const totalDays = dayDiff(startUtc, endUtc) + 1;
	const revisedDays = dayDiff(revisedOn, endUtc) + 1;
	return [
		{
			ceiling: EPF_PREVIOUS_CEILING,
			share: (totalDays - revisedDays) / totalDays,
		},
		{ ceiling: EPF_REVISED_CEILING, share: revisedDays / totalDays },
	];
}

interface ServiceWindow {
	startUtc: number;
	endUtc: number;
}

/**
 * The period clipped to days in service. A joiner never receives a larger
 * revised-ceiling share than the whole pay period, so when the service window
 * would raise that share the whole-period shares stand instead.
 */
function epfCeilings(input: FrappeIndiaInput): CeilingShare[] {
	const startUtc = parseDate(input.startDate);
	const endUtc = parseDate(input.endDate);
	const window = serviceWindow(input);
	const period = ceilingShares(startUtc, endUtc);
	const service = ceilingShares(window.startUtc, window.endUtc);
	const revisedShare = (shares: CeilingShare[]): number =>
		shares
			.filter((s) => s.ceiling === EPF_REVISED_CEILING)
			.reduce((total, s) => total + s.share, 0);
	return revisedShare(service) > revisedShare(period) ? period : service;
}

function serviceWindow(input: FrappeIndiaInput): ServiceWindow {
	const startUtc = parseDate(input.startDate);
	const endUtc = parseDate(input.endDate);
	const window: ServiceWindow = { startUtc, endUtc };
	if (input.dateOfJoining) {
		const joiningUtc = parseDate(input.dateOfJoining);
		if (window.startUtc < joiningUtc && joiningUtc <= window.endUtc) {
			window.startUtc = joiningUtc;
		}
	}
	if (input.relievingDate) {
		const relievingUtc = parseDate(input.relievingDate);
		if (window.startUtc <= relievingUtc && relievingUtc < endUtc) {
			window.endUtc = relievingUtc;
		}
	}
	return window;
}

/** Day-weighted ceiling over the shares (meaningful only at or above every ceiling). */
function weightedCeiling(shares: CeilingShare[]): Decimal {
	let total = R(0);
	for (const { ceiling, share } of shares) {
		total = add(total, mul(R(ceiling), share));
	}
	return round2(total);
}

/** Cap a wage under each ceiling separately, then weight by days. */
function capWage(wage: Decimal, shares: CeilingShare[]): Decimal {
	let total = R(0);
	for (const { ceiling, share } of shares) {
		const capped = wage.lt(ceiling) ? wage : R(ceiling);
		total = add(total, mul(capped, share));
	}
	return round2(total);
}

/**
 * EPS ceilings end the day before the member turns 58; from then on the whole
 * employer 12% goes to EPF. Without a date of birth the ceilings stand.
 */
function epsCeilings(
	shares: CeilingShare[],
	input: FrappeIndiaInput
): CeilingShare[] {
	if (!input.config.dateOfBirth) return shares;
	const { startUtc, endUtc } = serviceWindow(input);
	const turns58Utc = anniversary(parseDate(input.config.dateOfBirth), 58);
	if (turns58Utc > endUtc) return shares;
	if (turns58Utc <= startUtc) return [];
	const eligibleTillUtc = turns58Utc - DAY_MS;
	const eligibleShare =
		(dayDiff(startUtc, eligibleTillUtc) + 1) / (dayDiff(startUtc, endUtc) + 1);
	return ceilingShares(startUtc, eligibleTillUtc).map(({ ceiling, share }) => ({
		ceiling,
		share: share * eligibleShare,
	}));
}

/**
 * EPS wage for the period. A member stays in EPS on the capped wage however
 * high the wage goes. A non-member earns EPS only on the days whose ceiling
 * the wage does not exceed (the post-1 Sept 2014 rule).
 */
function epsWage(
	wage: Decimal,
	shares: CeilingShare[],
	epsMember: boolean
): Decimal {
	if (epsMember) return capWage(wage, shares);
	let total = R(0);
	for (const { ceiling, share } of shares) {
		if (wage.lte(ceiling)) total = add(total, mul(wage, share));
	}
	return round2(total);
}

// --- Wage row selection ---------------------------------------------------------

const WAGE_COMPONENT_RE = /(^| )(basic|dearness|da|retaining|ra)( |$)/;

/** Basic, Dearness Allowance and Retaining Allowance read as PF/ESI wages. */
function isWageComponent(name: string | undefined): boolean {
	if (!name) return false;
	const normalised = name
		.toLowerCase()
		.replace(/\./g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
	return WAGE_COMPONENT_RE.test(` ${normalised} `);
}

function isPfWageRow(row: FrappeIndiaEarningRow): boolean {
	return !row.additionalSalary && isWageComponent(row.name);
}

function isEsiWageRow(row: FrappeIndiaEarningRow): boolean {
	return (
		!row.additionalSalary &&
		!row.statisticalComponent &&
		!row.excludeFromTotal &&
		isWageComponent(row.name)
	);
}

function wageSum(
	rows: readonly FrappeIndiaEarningRow[],
	field: 'amount' | 'defaultAmount',
	predicate: (row: FrappeIndiaEarningRow) => boolean
): Decimal {
	let total = R(0);
	for (const row of rows) {
		if (predicate(row)) total = add(total, R(row[field]));
	}
	return total;
}

// --- Rounding -------------------------------------------------------------------

function round2(value: Decimal.Value): Decimal {
	return R(value).toDecimalPlaces(2);
}

/** Whole-rupee EPFO half-up rounding (a .5 always rounds away from zero). */
function roundWhole(value: Decimal.Value): Decimal {
	return R(value).toDecimalPlaces(0);
}

function pushRow(rows: FrappeIndiaRow[], name: string, amount: Decimal): void {
	if (amount.gt(0)) rows.push({ name, amount: toNumber(amount) });
}

// --- Professional Tax -------------------------------------------------------------

interface PtSlab {
	upto: number | null;
	amount: number;
	monthAmounts?: Record<number, number>;
}

interface PtStateConfig {
	frequency: 'monthly' | 'half-yearly' | 'yearly';
	slabs: PtSlab[];
	womenExemptionUpto?: number;
	seniorCitizenExemptionAge?: number;
	revisions?: { effectiveFrom: string; slabs: PtSlab[] }[];
}

const PT_STATE_CONFIG: Record<string, PtStateConfig> = {
	'Andhra Pradesh': {
		frequency: 'monthly',
		slabs: [
			{ upto: 15_000, amount: 0 },
			{ upto: 20_000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Assam: {
		frequency: 'monthly',
		slabs: [
			{ upto: 15_000, amount: 0 },
			{ upto: 25_000, amount: 180 },
			{ upto: null, amount: 208 },
		],
	},
	Gujarat: {
		frequency: 'monthly',
		slabs: [
			{ upto: 11_999, amount: 0 },
			{ upto: null, amount: 200 },
		],
		seniorCitizenExemptionAge: 65,
	},
	Jharkhand: {
		frequency: 'monthly',
		slabs: [
			{ upto: 25_000, amount: 0 },
			{ upto: 41_666, amount: 100 },
			{ upto: 66_666, amount: 150 },
			{ upto: 83_333, amount: 175 },
			{ upto: null, amount: 208, monthAmounts: { 3: 212 } },
		],
	},
	Karnataka: {
		frequency: 'monthly',
		slabs: [
			{ upto: 24_999, amount: 0 },
			{ upto: null, amount: 200, monthAmounts: { 2: 300 } },
		],
		seniorCitizenExemptionAge: 60,
	},
	'Madhya Pradesh': {
		frequency: 'monthly',
		slabs: [
			{ upto: 18_750, amount: 0 },
			{ upto: 25_000, amount: 125 },
			{ upto: 33_333, amount: 166, monthAmounts: { 3: 174 } },
			{ upto: null, amount: 208, monthAmounts: { 3: 212 } },
		],
	},
	Maharashtra: {
		frequency: 'monthly',
		slabs: [
			{ upto: 7_500, amount: 0 },
			{ upto: 10_000, amount: 175 },
			{ upto: null, amount: 200, monthAmounts: { 2: 300 } },
		],
		womenExemptionUpto: 25_000,
		seniorCitizenExemptionAge: 65,
	},
	Meghalaya: {
		frequency: 'monthly',
		slabs: [
			{ upto: 4_166, amount: 0 },
			{ upto: 6_250, amount: 16 },
			{ upto: 8_333, amount: 25 },
			{ upto: 12_500, amount: 41 },
			{ upto: 16_666, amount: 62 },
			{ upto: 20_833, amount: 83 },
			{ upto: 25_000, amount: 104 },
			{ upto: 29_166, amount: 125 },
			{ upto: 33_333, amount: 150 },
			{ upto: 37_500, amount: 175 },
			{ upto: 41_666, amount: 200 },
			{ upto: null, amount: 208 },
		],
	},
	Odisha: {
		frequency: 'monthly',
		slabs: [
			{ upto: 13_333, amount: 0 },
			{ upto: 25_000, amount: 125 },
			{ upto: null, amount: 200, monthAmounts: { 3: 300 } },
		],
		// Professional Tax repealed from 1 April 2026.
		revisions: [{ effectiveFrom: '2026-04-01', slabs: [] }],
	},
	Sikkim: {
		frequency: 'monthly',
		slabs: [
			{ upto: 20_000, amount: 0 },
			{ upto: 30_000, amount: 125 },
			{ upto: 40_000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Telangana: {
		frequency: 'monthly',
		slabs: [
			{ upto: 15_000, amount: 0 },
			{ upto: 20_000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Tripura: {
		frequency: 'monthly',
		slabs: [
			{ upto: 7_500, amount: 0 },
			{ upto: 15_000, amount: 150 },
			{ upto: null, amount: 208 },
		],
	},
	'West Bengal': {
		frequency: 'monthly',
		slabs: [
			{ upto: 10_000, amount: 0 },
			{ upto: 15_000, amount: 110 },
			{ upto: 25_000, amount: 130 },
			{ upto: 40_000, amount: 150 },
			{ upto: null, amount: 200 },
		],
		revisions: [
			{
				effectiveFrom: '2026-10-01',
				slabs: [
					{ upto: 20_000, amount: 0 },
					{ upto: 30_000, amount: 100 },
					{ upto: 50_000, amount: 140 },
					{ upto: 100_000, amount: 170 },
					{ upto: null, amount: 208 },
				],
			},
		],
	},
	'Tamil Nadu': {
		frequency: 'half-yearly',
		slabs: [
			{ upto: 21_000, amount: 0 },
			{ upto: 30_000, amount: 180 },
			{ upto: 45_000, amount: 425 },
			{ upto: 60_000, amount: 930 },
			{ upto: 75_000, amount: 1_025 },
			{ upto: null, amount: 1_250 },
		],
	},
	Kerala: {
		frequency: 'half-yearly',
		slabs: [
			{ upto: 11_999, amount: 0 },
			{ upto: 17_999, amount: 320 },
			{ upto: 29_999, amount: 450 },
			{ upto: 44_999, amount: 600 },
			{ upto: 99_999, amount: 750 },
			{ upto: 124_999, amount: 1_000 },
			{ upto: null, amount: 1_250 },
		],
	},
	Bihar: {
		frequency: 'yearly',
		slabs: [
			{ upto: 300_000, amount: 0 },
			{ upto: 500_000, amount: 1_000 },
			{ upto: 1_000_000, amount: 2_000 },
			{ upto: null, amount: 2_500 },
		],
	},
};

/** The revision in force on the period start, when one exists. */
function ptStateFor(
	state: string,
	startUtc: number
): PtStateConfig | undefined {
	const base = PT_STATE_CONFIG[state];
	if (!base) return undefined;
	let active: PtStateConfig = base;
	for (const revision of base.revisions ?? []) {
		if (parseDate(revision.effectiveFrom) <= startUtc) {
			active = {
				...active,
				slabs: revision.slabs,
				revisions: active.revisions,
			};
		}
	}
	return active;
}

export function professionalTaxFrequency(
	state: string | undefined,
	periodEnd: string
) {
	return state
		? (ptStateFor(state, parseDate(periodEnd))?.frequency ?? 'monthly')
		: 'monthly';
}

function slabAmount(
	amount: Decimal,
	slabs: readonly PtSlab[],
	month?: number
): Decimal {
	for (const slab of slabs) {
		if (slab.upto === null || amount.lte(slab.upto)) {
			const monthAmount =
				month !== undefined ? slab.monthAmounts?.[month] : undefined;
			return R(monthAmount ?? slab.amount);
		}
	}
	return R(0);
}

/**
 * Senior-citizen exemption is judged at the period end. In Indian law an age
 * is attained on the day before the birthday, so the anniversary minus one
 * day must fall on or before the end date.
 */
function isSeniorCitizenExempt(
	state: PtStateConfig,
	dateOfBirth: string | undefined,
	endUtc: number
): boolean {
	const exemptionAge = state.seniorCitizenExemptionAge;
	if (!exemptionAge || !dateOfBirth) return false;
	const attainedOnUtc =
		anniversary(parseDate(dateOfBirth), exemptionAge) - DAY_MS;
	return attainedOnUtc <= endUtc;
}

// --- Labour Welfare Fund ---------------------------------------------------------

interface LwfStateConfig {
	employee: number;
	employer: number;
	frequency: 'monthly' | 'half-yearly' | 'annual';
}

const LWF_STATE_CONFIG: Record<string, LwfStateConfig> = {
	Haryana: { employee: 34, employer: 68, frequency: 'monthly' },
	Kerala: { employee: 50, employer: 50, frequency: 'monthly' },
	Punjab: { employee: 5, employer: 20, frequency: 'monthly' },
	Chandigarh: { employee: 5, employer: 20, frequency: 'monthly' },
	Chhattisgarh: { employee: 15, employer: 45, frequency: 'half-yearly' },
	Delhi: { employee: 0.75, employer: 2.25, frequency: 'half-yearly' },
	Goa: { employee: 60, employer: 180, frequency: 'half-yearly' },
	Gujarat: { employee: 6, employer: 12, frequency: 'half-yearly' },
	'Madhya Pradesh': { employee: 10, employer: 30, frequency: 'half-yearly' },
	Maharashtra: { employee: 25, employer: 75, frequency: 'half-yearly' },
	Odisha: { employee: 20, employer: 40, frequency: 'half-yearly' },
	'West Bengal': { employee: 3, employer: 30, frequency: 'half-yearly' },
	'Andhra Pradesh': { employee: 30, employer: 70, frequency: 'annual' },
	Karnataka: { employee: 50, employer: 100, frequency: 'annual' },
	'Tamil Nadu': { employee: 20, employer: 40, frequency: 'annual' },
	Telangana: { employee: 2, employer: 5, frequency: 'annual' },
};

function isLwfDeductionMonth(
	frequency: LwfStateConfig['frequency'],
	month: number
): boolean {
	if (frequency === 'monthly') return true;
	if (frequency === 'half-yearly') return month === 6 || month === 12;
	return month === 12;
}

// --- Calculation -------------------------------------------------------------------

export function calculateFrappeIndia(
	input: FrappeIndiaInput
): FrappeIndiaResult {
	const { config } = input;
	const rows = input.earnings ?? [];
	const startUtc = parseDate(input.startDate);
	const endUtc = parseDate(input.endDate);
	const grossPay = R(input.grossPay);
	const deductions: FrappeIndiaRow[] = [];
	const employerContributions: FrappeIndiaRow[] = [];
	const evidence: Record<string, number> = {
		pfWagePaid: 0,
		pfWageFullCycle: 0,
		pfWageCapped: 0,
		pfWageCeiling: 0,
		epfBase: 0,
		employerPfWage: 0,
		employerPfWageCapped: 0,
		employerEpfBase: 0,
		epsWage: 0,
		edliWage: 0,
		esiWagePaid: 0,
		esiWageFullCycle: 0,
		esiCeiling: 0,
		esiCovered: 0,
		professionalTaxPeriodGross: 0,
		lwfEmployeeAmount: 0,
		lwfEmployerAmount: 0,
	};

	// Professional Tax (monthly slabs, periodic incremental deduction, exemptions)
	if (config.enableProfessionalTax && config.employmentState) {
		const state = ptStateFor(config.employmentState, startUtc);
		if (state) {
			const seniorExempt = isSeniorCitizenExempt(
				state,
				config.dateOfBirth,
				endUtc
			);
			let ptAmount = R(0);
			if (state.frequency === 'monthly') {
				evidence.professionalTaxPeriodGross = toNumber(grossPay);
				const womenExempt =
					state.womenExemptionUpto !== undefined &&
					config.gender === 'Female' &&
					grossPay.lte(state.womenExemptionUpto);
				if (!seniorExempt && !womenExempt) {
					ptAmount = slabAmount(grossPay, state.slabs, monthOf(startUtc));
				}
			} else {
				const cumulativeGross = add(input.priorPeriodGrossPay ?? 0, grossPay);
				evidence.professionalTaxPeriodGross = toNumber(cumulativeGross);
				if (!seniorExempt) {
					const totalDue = slabAmount(cumulativeGross, state.slabs);
					ptAmount = sub(
						totalDue,
						input.priorPeriodProfessionalTaxDeducted ?? 0
					);
					if (ptAmount.lt(0)) ptAmount = R(0);
				}
			}
			pushRow(deductions, PROFESSIONAL_TAX_COMPONENT, ptAmount);
		}
	}

	// Wage bases shared by EPF and ESIC.
	const pfWagePaid = wageSum(rows, 'amount', isPfWageRow);
	const pfWageFullCycle = wageSum(rows, 'defaultAmount', isPfWageRow);
	evidence.pfWagePaid = toNumber(pfWagePaid);
	evidence.pfWageFullCycle = toNumber(pfWageFullCycle);

	// ESIC: coverage on the full-cycle wage, contribution on the paid wage.
	const esiWagePaid = wageSum(rows, 'amount', isEsiWageRow);
	const esiWageFullCycle = wageSum(rows, 'defaultAmount', isEsiWageRow);
	const esiCeiling = config.isPersonWithDisability
		? ESI_CEILING_DISABILITY
		: ESI_CEILING;
	evidence.esiWagePaid = toNumber(esiWagePaid);
	evidence.esiWageFullCycle = toNumber(esiWageFullCycle);
	evidence.esiCeiling = esiCeiling;
	if (config.enableEsic) {
		const covered = esiWagePaid.gt(0) && esiWageFullCycle.lte(esiCeiling);
		evidence.esiCovered = covered ? 1 : 0;
		if (covered) {
			pushRow(
				deductions,
				EMPLOYEE_STATE_INSURANCE_COMPONENT,
				pctOf(esiWagePaid, ESI_EMPLOYEE_RATE_PCT, 2)
			);
			const employerWage =
				config.employerWageBasis === 'fullCycle'
					? esiWageFullCycle
					: esiWagePaid;
			pushRow(
				employerContributions,
				EMPLOYER_STATE_INSURANCE_COMPONENT,
				pctOf(employerWage, ESI_EMPLOYER_RATE_PCT, 2)
			);
		}
	}

	// Labour Welfare Fund (employee deduction; employer share is evidence only,
	// matching the upstream salary-slip behaviour).
	if (config.enableLwf && config.employmentState && !config.lwfExempted) {
		const lwf = LWF_STATE_CONFIG[config.employmentState];
		if (lwf && isLwfDeductionMonth(lwf.frequency, monthOf(startUtc))) {
			evidence.lwfEmployeeAmount = lwf.employee;
			evidence.lwfEmployerAmount = lwf.employer;
			pushRow(deductions, LABOUR_WELFARE_FUND_COMPONENT, R(lwf.employee));
		}
	}

	// EPF / EPS / VPF / EDLI / admin.
	const shares = epfCeilings(input);
	const pfWageCapped = capWage(pfWagePaid, shares);
	evidence.pfWageCeiling = toNumber(weightedCeiling(shares));
	evidence.pfWageCapped = toNumber(pfWageCapped);

	if (config.enableEpf && config.epfApplicable) {
		const epfActive = pfWagePaid.gt(0);
		if (epfActive) {
			const epfBase = config.contributeOnActualPfWage
				? pfWagePaid
				: pfWageCapped;
			evidence.epfBase = toNumber(epfBase);
			pushRow(
				deductions,
				PROVIDENT_FUND_COMPONENT,
				roundWhole(mul(epfBase, EPF_RATE_PCT).div(100))
			);

			let vpf = R(0);
			const vpfPercentage = config.vpfPercentage ?? 0;
			if ((config.vpfMode ?? 'Amount') === 'Amount') {
				let vpfAmount = R(config.vpfAmount ?? 0);
				if (
					vpfAmount.gt(0) &&
					input.totalWorkingDays !== undefined &&
					input.totalWorkingDays > 0 &&
					input.paymentDays !== undefined
				) {
					vpfAmount = div(
						mul(vpfAmount, input.paymentDays),
						input.totalWorkingDays
					);
				}
				vpf = roundWhole(vpfAmount);
			} else if (vpfPercentage > 0) {
				vpf = roundWhole(mul(epfBase, vpfPercentage).div(100));
			}
			pushRow(deductions, VOLUNTARY_PROVIDENT_FUND_COMPONENT, vpf);
		}

		const employerPfWage =
			config.employerWageBasis === 'fullCycle' ? pfWageFullCycle : pfWagePaid;
		if (employerPfWage.gt(0)) {
			const employerPfWageCapped = capWage(employerPfWage, shares);
			const employerEpfBase = config.contributeOnActualPfWage
				? employerPfWage
				: employerPfWageCapped;
			const eps = epsWage(
				employerPfWage,
				epsCeilings(shares, input),
				Boolean(config.epsMember)
			);
			const epsAmount = roundWhole(mul(eps, EPS_RATE_PCT).div(100));
			const employerEpfTotal = roundWhole(
				mul(employerEpfBase, EPF_RATE_PCT).div(100)
			);
			const employerEpfAmount = employerEpfTotal.lt(epsAmount)
				? R(0)
				: sub(employerEpfTotal, epsAmount);

			evidence.employerPfWage = toNumber(employerPfWage);
			evidence.employerPfWageCapped = toNumber(employerPfWageCapped);
			evidence.employerEpfBase = toNumber(employerEpfBase);
			evidence.epsWage = toNumber(eps);
			evidence.edliWage = toNumber(employerPfWageCapped);

			pushRow(
				employerContributions,
				EMPLOYER_PROVIDENT_FUND_COMPONENT,
				employerEpfAmount
			);
			pushRow(
				employerContributions,
				EMPLOYER_PENSION_SCHEME_COMPONENT,
				epsAmount
			);
			pushRow(
				employerContributions,
				EMPLOYEES_DEPOSIT_LINKED_INSURANCE_COMPONENT,
				roundWhole(mul(employerPfWageCapped, EDLI_RATE_PCT).div(100))
			);
			pushRow(
				employerContributions,
				EPF_ADMIN_CHARGES_COMPONENT,
				roundWhole(mul(employerEpfBase, EPF_ADMIN_RATE_PCT).div(100))
			);
		}
	}

	return { deductions, employerContributions, evidence };
}
