import Decimal from 'decimal.js';
import { add, div, mul, R, sub } from '@/lib/money';

/**
 * Pure India Payroll statutory contributions for Accent data (#501).
 *
 * Ports the employee deductions and employer contributions computed by the
 * pinned India Payroll app (a9918501260e01e35138ae2d9af873b136ddc62e) on the
 * pinned HRMS bench (1b2d7e034e0de8e30a9e513541d7741710587ad5):
 * `epf.py`, `esi.py`, `professional_tax.py`, `lwf.py`, and the employer
 * registry in `employer_contributions.py`. HRMS computes `gross_pay` and the
 * earning rows before the regional hooks run; the caller here supplies both,
 * plus the company settings and assignment values the bench reads from
 * Payroll Settings and the Salary Structure Assignment. Wage matching,
 * ceilings, rates, slabs, frequencies, hook order, and rounding follow the
 * bench source. Money uses `src/lib/money.ts` Decimal arithmetic.
 *
 * Deliberate divergences from the bench hooks, per issue #501:
 * - A missing Basic/DA/RA wage earning while EPF or ESI applies throws. The
 *   bench only warns on the slip and deducts zero.
 * - Professional tax with no employment state, or a state with no backed
 *   slab configuration, throws. The bench silently deducts nothing (its
 *   assignment validator throws earlier for a missing state only).
 * - Periodic professional tax takes prior-period submitted-slip aggregates
 *   as explicit input instead of querying submitted slips.
 * - Salary-component existence checks, the salary-structure presence guard,
 *   and effective assignment resolution stay with the caller, who passes
 *   resolved values. No database, route, or Frappe service is touched.
 * - Amounts use exact Decimal rates (for example 0.0833). The bench computes
 *   in binary float, so an exact half-rupee float edge can differ by one
 *   rupee; the statutory value is the exact-decimal one.
 * - ESI two-decimal rounding matches Frappe `flt` under its default
 *   bankers-legacy method for non-negative amounts. A site configured for
 *   proper bankers rounding can differ on exact half-cent ties.
 *
 * Existing Accent helpers are not reused: `calculatePF`/`calculateESIC` in
 * `src/utils/payroll-config.js` levy on gross pay with a fixed 15000 ceiling
 * and separate employer rounding, and the Maharashtra-only professional tax
 * and MLWF schedule logic in `src/utils/payroll-calculation.js` do not match
 * the bench wage bases, ceilings, slabs, or state frequencies. The February
 * flat-300 correction in `src/lib/payroll.js` remains a stored-slip reader
 * rule and is not a calculator rule.
 */

type DecimalInput = string | number | Decimal;
type Amount = ReturnType<typeof R>;

export const EPF_EMPLOYEE_COMPONENT = 'Provident Fund';
export const VPF_COMPONENT = 'Voluntary Provident Fund';
export const EPF_EMPLOYER_COMPONENT = 'Employer Provident Fund';
export const EPS_COMPONENT = 'Employer Pension Scheme';
export const EDLI_COMPONENT = 'Employees Deposit Linked Insurance';
export const EPF_ADMIN_COMPONENT = 'EPF Admin Charges';
export const ESI_EMPLOYEE_COMPONENT = 'Employee State Insurance';
export const ESI_EMPLOYER_COMPONENT = 'Employer State Insurance';
export const PT_COMPONENT = 'Professional Tax';
export const LWF_COMPONENT = 'Labour Welfare Fund';

/** Employer EPF lines the bench leaves out of a job-offer CTC breakup. */
export const EPF_COMPONENTS_LEFT_OUT_OF_OFFER: readonly string[] = [
	EDLI_COMPONENT,
	EPF_ADMIN_COMPONENT,
];

// ── Input validation helpers ──────────────────────────────────────────────

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function decimal(value: DecimalInput, label: string): Amount {
	if (Decimal.isDecimal(value)) {
		if (!value.isFinite()) throw new Error(`Missing or invalid ${label}`);
		return value;
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error(`Missing or invalid ${label}`);
		return R(value);
	}
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
		throw new Error(`Missing or invalid ${label}`);
	}
	return R(value);
}

function nonNegative(value: DecimalInput, label: string): Amount {
	const amount = decimal(value, label);
	if (amount.lt(0)) throw new Error(`Invalid ${label}: must not be negative`);
	return amount;
}

function requireBoolean(value: unknown, label: string): boolean {
	if (typeof value !== 'boolean') {
		throw new Error(`Missing or invalid ${label}: expected a boolean`);
	}
	return value;
}

function requireFlag(value: unknown, label: string): boolean {
	if (value === undefined) return false;
	if (typeof value !== 'boolean') {
		throw new Error(`Missing or invalid ${label}: expected a boolean`);
	}
	return value;
}

type ParsedDate = Readonly<{
	iso: string;
	year: number;
	month: number;
	day: number;
	time: number;
}>;

function parseDate(value: unknown, label: string): ParsedDate {
	if (typeof value !== 'string') {
		throw new Error(`Missing or invalid ${label}: expected a YYYY-MM-DD date`);
	}
	const match = DATE_PATTERN.exec(value);
	if (!match) {
		throw new Error(`Missing or invalid ${label}: expected a YYYY-MM-DD date`);
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const time = Date.UTC(year, month - 1, day);
	const probe = new Date(time);
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month - 1 ||
		probe.getUTCDate() !== day
	) {
		throw new Error(`Invalid ${label}: ${value} is not a calendar date`);
	}
	return { iso: value, year, month, day, time };
}

function optionalDate(
	value: string | null | undefined,
	label: string
): ParsedDate | null {
	if (value === undefined || value === null) return null;
	return parseDate(value, label);
}

function dayDiff(later: ParsedDate, earlier: ParsedDate): number {
	return Math.round((later.time - earlier.time) / 86_400_000);
}

function formatDate(year: number, month: number, day: number): string {
	const pad = (part: number) => String(part).padStart(2, '0');
	return `${year}-${pad(month)}-${pad(day)}`;
}

const round2 = (amount: Amount): Amount =>
	amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

// ── Wage components ───────────────────────────────────────────────────────

/** One evaluated earning row, as the calculator hands it to this stage. */
export type StatutoryEarning = Readonly<{
	/** Frappe salary component name; PF/ESI wage matching reads this name. */
	name: string;
	/** Amount actually paid this period (Frappe `amount`). */
	amount: DecimalInput;
	/** Full-cycle amount before payment-day proration (Frappe `default_amount`). */
	defaultAmount: DecimalInput;
	/** Additional Salary earnings never count toward PF or ESI wages. */
	additionalSalary?: boolean;
	/** Statistical rows feed formulas only; ESI excludes them, PF bench does not. */
	statistical?: boolean;
	/** Frappe `do_not_include_in_total`; ESI excludes these rows, PF bench does not. */
	excludeFromTotal?: boolean;
}>;

type ParsedEarning = Readonly<{
	name: string;
	amount: Amount;
	defaultAmount: Amount;
	additionalSalary: boolean;
	statistical: boolean;
	excludeFromTotal: boolean;
}>;

function parseEarnings(earnings: readonly StatutoryEarning[]): ParsedEarning[] {
	if (!Array.isArray(earnings)) {
		throw new Error(
			'Missing or invalid earnings: expected an array of earning rows'
		);
	}
	return earnings.map((row, index) => {
		if (!row || typeof row !== 'object') {
			throw new Error(`Invalid earning row at index ${index}`);
		}
		if (typeof row.name !== 'string') {
			throw new Error(
				`Missing or invalid name for earning row at index ${index}`
			);
		}
		return {
			name: row.name,
			amount: nonNegative(row.amount, `amount for ${row.name} earning`),
			defaultAmount: nonNegative(
				row.defaultAmount,
				`defaultAmount for ${row.name} earning`
			),
			additionalSalary: requireFlag(
				row.additionalSalary,
				`additionalSalary for ${row.name} earning`
			),
			statistical: requireFlag(
				row.statistical,
				`statistical for ${row.name} earning`
			),
			excludeFromTotal: requireFlag(
				row.excludeFromTotal,
				`excludeFromTotal for ${row.name} earning`
			),
		};
	});
}

// Bench heuristic: Basic, Dearness Allowance and Retaining Allowance heads
// only (EPF Act s.6). Names are normalised the way `epf.py` normalises them.
const PF_WAGE_COMPONENT_RE = new RegExp(
	[
		String.raw`\bbasic\b`,
		String.raw`\bdearness\b`,
		String.raw`\bda\b`,
		String.raw`\bretaining\b`,
		String.raw`\bra\b`,
	].join('|')
);

export function isPfWageComponent(name: string | null | undefined): boolean {
	if (typeof name !== 'string') return false;
	const normalised = name
		.toLowerCase()
		.replace(/\./g, '')
		.replace(/[^a-z0-9]+/g, ' ');
	return PF_WAGE_COMPONENT_RE.test(normalised);
}

const isWageRow = (row: ParsedEarning): boolean =>
	!row.additionalSalary && isPfWageComponent(row.name);

export type WageField = 'amount' | 'defaultAmount';

function wageSum(rows: readonly ParsedEarning[], field: WageField): Amount {
	return rows.reduce<Amount>(
		(sum, row) => (isWageRow(row) ? add(sum, row[field]) : sum),
		R(0)
	);
}

/** PF wage over the selected field, counting only Basic/DA/RA earnings. */
export function computePfWage(
	earnings: readonly StatutoryEarning[],
	field: WageField = 'amount'
): Amount {
	if (field !== 'amount' && field !== 'defaultAmount') {
		throw new Error(`Unsupported wage field: ${String(field)}`);
	}
	return wageSum(parseEarnings(earnings), field);
}

// ── EPF ceilings ──────────────────────────────────────────────────────────

export const EPF_WAGE_CEILING = 25_000;
export const EPF_PREVIOUS_WAGE_CEILING = 15_000;
export const EPF_WAGE_CEILING_REVISED_ON = '2026-09-17';

const EPF_EMPLOYEE_RATE = '0.12';
const EPS_RATE = '0.0833';
const EDLI_RATE = '0.005';
const EPF_ADMIN_RATE = '0.005';

export type EpfWageCeilingShare = Readonly<{
	ceiling: Amount;
	share: Amount;
	days: number;
	totalDays: number;
}>;

type CeilingSlice = Readonly<{
	ceiling: number;
	days: number;
	totalDays: number;
}>;

function ceilingSlices(start: ParsedDate, end: ParsedDate): CeilingSlice[] {
	const totalDays = dayDiff(end, start) + 1;
	if (start.iso >= EPF_WAGE_CEILING_REVISED_ON) {
		return [{ ceiling: EPF_WAGE_CEILING, days: totalDays, totalDays }];
	}
	if (end.iso < EPF_WAGE_CEILING_REVISED_ON) {
		return [{ ceiling: EPF_PREVIOUS_WAGE_CEILING, days: totalDays, totalDays }];
	}
	const revisedDays =
		dayDiff(
			end,
			parseDate(EPF_WAGE_CEILING_REVISED_ON, 'EPF ceiling revision date')
		) + 1;
	return [
		{
			ceiling: EPF_PREVIOUS_WAGE_CEILING,
			days: totalDays - revisedDays,
			totalDays,
		},
		{ ceiling: EPF_WAGE_CEILING, days: revisedDays, totalDays },
	];
}

function toShares(slices: readonly CeilingSlice[]): EpfWageCeilingShare[] {
	return slices.map((slice) => ({
		ceiling: R(slice.ceiling),
		share: div(R(slice.days), R(slice.totalDays)),
		days: slice.days,
		totalDays: slice.totalDays,
	}));
}

function revisedShare(shares: readonly EpfWageCeilingShare[]): Amount {
	return shares.reduce<Amount>(
		(sum, share) =>
			share.ceiling.eq(EPF_WAGE_CEILING) ? add(sum, share.share) : sum,
		R(0)
	);
}

export type EpfCeilingOptions = Readonly<{
	joiningDate?: string | null;
	relievingDate?: string | null;
}>;

/**
 * Ceilings in force over a pay period, day-weighted across the 2026-09-17
 * revision (S.O. 5109(E)). Joining/leaving inside the period weights the
 * service days, but never gives a larger revised share than the whole
 * period. Mirrors bench `get_epf_wage_ceilings` exactly.
 */
export function getEpfWageCeilings(
	startDate: string,
	endDate?: string,
	options: EpfCeilingOptions = {}
): EpfWageCeilingShare[] {
	const start = parseDate(startDate, 'period start date');
	const end =
		endDate === undefined ? start : parseDate(endDate, 'period end date');
	if (dayDiff(end, start) < 0) {
		throw new Error('Invalid period: end date is before start date');
	}
	const joining = optionalDate(options.joiningDate, 'joining date');
	const relieving = optionalDate(options.relievingDate, 'relieving date');

	const period = ceilingSlices(start, end);
	let serviceStart = start;
	let serviceEnd = end;
	if (
		joining &&
		serviceStart.time < joining.time &&
		joining.time <= serviceEnd.time
	) {
		serviceStart = joining;
	}
	if (
		relieving &&
		serviceStart.time <= relieving.time &&
		relieving.time < serviceEnd.time
	) {
		serviceEnd = relieving;
	}
	const service = ceilingSlices(serviceStart, serviceEnd);
	const periodShares = toShares(period);
	const serviceShares = toShares(service);
	return revisedShare(serviceShares).gt(revisedShare(periodShares))
		? periodShares
		: serviceShares;
}

function cappedWage(
	wage: Amount,
	ceilings: readonly EpfWageCeilingShare[],
	epsOnly: boolean
): Amount {
	let total = R(0);
	for (const { ceiling, share } of ceilings) {
		const slice = epsOnly
			? wage.lte(ceiling)
				? mul(wage, share)
				: R(0)
			: mul(Decimal.min(wage, ceiling), share);
		total = add(total, slice);
	}
	return round2(total);
}

/** Day-weighted ceiling for a period; meaningful at or above every ceiling. */
export function getEpfWageCeiling(
	startDate: string,
	endDate?: string,
	options: EpfCeilingOptions = {}
): Amount {
	const ceilings = getEpfWageCeilings(startDate, endDate, options);
	return round2(
		ceilings.reduce<Amount>(
			(sum, { ceiling, share }) => add(sum, mul(ceiling, share)),
			R(0)
		)
	);
}

/** Cap the PF wage under each ceiling separately, weighted by days. */
export function capPfWage(
	pfWage: DecimalInput,
	ceilings: readonly EpfWageCeilingShare[]
): Amount {
	return cappedWage(decimal(pfWage, 'PF wage'), ceilings, false);
}

/** EPS wage: earned only on days whose ceiling the PF wage does not exceed. */
export function getEpsWage(
	pfWage: DecimalInput,
	ceilings: readonly EpfWageCeilingShare[]
): Amount {
	return cappedWage(decimal(pfWage, 'PF wage'), ceilings, true);
}

/** EPFO rounding: nearest rupee, halves away from zero (`_epfo_round`). */
export function epfoRound(amount: DecimalInput): Amount {
	return decimal(amount, 'EPFO amount').toDecimalPlaces(
		0,
		Decimal.ROUND_HALF_UP
	);
}

// ── EPF calculation core ──────────────────────────────────────────────────

type EpfEmployerAmounts = Readonly<{
	epf: Amount;
	eps: Amount;
	edli: Amount;
	admin: Amount;
}>;

type EpfCore = Readonly<{
	pfWage: Amount;
	pfWageCapped: Amount;
	epsWage: Amount;
	epfBase: Amount;
	employeeEpf: Amount;
	employer: EpfEmployerAmounts;
	ceilings: EpfWageCeilingShare[];
	hasWageComponent: boolean;
}>;

function epfCore(
	rows: readonly ParsedEarning[],
	field: WageField,
	contributeOnActual: boolean,
	start: ParsedDate,
	end: ParsedDate,
	joining: ParsedDate | null,
	relieving: ParsedDate | null
): EpfCore {
	const ceilings = getEpfWageCeilings(start.iso, end.iso, {
		joiningDate: joining?.iso ?? null,
		relievingDate: relieving?.iso ?? null,
	});
	const pfWage = wageSum(rows, field);
	const pfWageCapped = capPfWage(pfWage, ceilings);
	const epsWage = getEpsWage(pfWage, ceilings);
	const epfBase = contributeOnActual ? pfWage : pfWageCapped;
	const eps = pfWage.gt(0) ? epfoRound(mul(epsWage, EPS_RATE)) : R(0);
	const employerTotal = pfWage.gt(0)
		? epfoRound(mul(epfBase, EPF_EMPLOYEE_RATE))
		: R(0);
	const employerEpf = sub(employerTotal, eps);
	return {
		pfWage,
		pfWageCapped,
		epsWage,
		epfBase,
		employeeEpf: employerTotal,
		employer: {
			epf: employerEpf.lt(0) ? R(0) : employerEpf,
			eps,
			// EDLI always follows the capped wage, even on actual-wage election.
			edli: pfWage.gt(0) ? epfoRound(mul(pfWageCapped, EDLI_RATE)) : R(0),
			admin: pfWage.gt(0) ? epfoRound(mul(epfBase, EPF_ADMIN_RATE)) : R(0),
		},
		ceilings,
		hasWageComponent: rows.some(isWageRow),
	};
}

export type VpfElection =
	| Readonly<{ kind: 'amount'; amount: DecimalInput }>
	| Readonly<{ kind: 'percentage'; percentage: DecimalInput }>;

export type VpfDays = Readonly<{
	paymentDays?: DecimalInput;
	totalWorkingDays?: DecimalInput;
}>;

/**
 * Voluntary Provident Fund over the mandatory 12%. Amount mode prorates by
 * payment days when day evidence is supplied; percentage mode levies on the
 * EPF base. The employer never matches VPF.
 */
export function computeVpf(
	election: VpfElection | undefined,
	epfBase: DecimalInput,
	days: VpfDays = {}
): Amount {
	if (election === undefined) return R(0);
	const base = decimal(epfBase, 'EPF base for VPF');
	const kind: string = election.kind;
	if (election.kind === 'amount') {
		const amount = nonNegative(election.amount, 'VPF amount');
		if (amount.isZero()) return R(0);
		if (days.paymentDays === undefined && days.totalWorkingDays === undefined) {
			return epfoRound(amount);
		}
		const paymentDays = nonNegative(
			days.paymentDays as DecimalInput,
			'payment days for VPF proration'
		);
		const totalWorkingDays = nonNegative(
			days.totalWorkingDays as DecimalInput,
			'total working days for VPF proration'
		);
		if (totalWorkingDays.isZero()) {
			throw new Error(
				'Invalid total working days for VPF proration: must be positive'
			);
		}
		if (paymentDays.gt(totalWorkingDays)) {
			throw new Error(
				'Invalid payment days for VPF proration: exceeds total working days'
			);
		}
		return epfoRound(div(mul(amount, paymentDays), totalWorkingDays));
	}
	if (election.kind === 'percentage') {
		const percentage = nonNegative(election.percentage, 'VPF percentage');
		if (percentage.isZero()) return R(0);
		return epfoRound(div(mul(base, percentage), R(100)));
	}
	throw new Error(`Unsupported VPF election kind: ${kind}`);
}

// ── ESI ───────────────────────────────────────────────────────────────────

export const ESI_WAGE_CEILING = 21_000;
export const ESI_WAGE_CEILING_DISABILITY = 25_000;

const ESI_EMPLOYEE_RATE = '0.0075';
const ESI_EMPLOYER_RATE = '0.0325';

export type EsiSplit = Readonly<{
	covered: boolean;
	ceiling: Amount;
	employee: Amount;
	employer: Amount;
	total: Amount;
}>;

export type EsiSplitOptions = Readonly<{
	isPersonWithDisability?: boolean;
	/** Full-cycle wage that decides coverage; defaults to the paid wage. */
	ceilingWage?: DecimalInput | null;
}>;

/**
 * Split ESI on the paid wage. Coverage follows `ceilingWage` (the full-cycle
 * wage) when supplied, so LOP cannot pull a high earner into ESI; the
 * contribution follows the wage actually paid. Mirrors bench `get_esi_split`.
 */
export function getEsiSplit(
	gross: DecimalInput,
	options: EsiSplitOptions = {}
): EsiSplit {
	const wage = decimal(gross, 'ESI wage');
	const disability =
		options.isPersonWithDisability === undefined
			? false
			: requireBoolean(
					options.isPersonWithDisability,
					'isPersonWithDisability'
				);
	const ceiling = R(
		disability ? ESI_WAGE_CEILING_DISABILITY : ESI_WAGE_CEILING
	);
	const ceilingWage =
		options.ceilingWage === undefined || options.ceilingWage === null
			? wage
			: decimal(options.ceilingWage, 'ESI ceiling wage');
	const covered = ceilingWage.lte(ceiling) && wage.gt(0);
	if (!covered) {
		return {
			covered: false,
			ceiling,
			employee: R(0),
			employer: R(0),
			total: R(0),
		};
	}
	const employee = round2(mul(wage, ESI_EMPLOYEE_RATE));
	const employer = round2(mul(wage, ESI_EMPLOYER_RATE));
	return {
		covered: true,
		ceiling,
		employee,
		employer,
		total: round2(add(employee, employer)),
	};
}

const isPayableEarning = (row: ParsedEarning): boolean =>
	!row.statistical && !row.excludeFromTotal;

const isEsiWageRow = (row: ParsedEarning): boolean =>
	isPayableEarning(row) && !row.additionalSalary && isPfWageComponent(row.name);

/** ESI wage over the selected field: payable Basic/DA/RA earnings only. */
export function esiWage(
	earnings: readonly StatutoryEarning[],
	field: WageField = 'amount'
): Amount {
	if (field !== 'amount' && field !== 'defaultAmount') {
		throw new Error(`Unsupported wage field: ${String(field)}`);
	}
	return parseEarnings(earnings).reduce<Amount>(
		(sum, row) => (isEsiWageRow(row) ? add(sum, row[field]) : sum),
		R(0)
	);
}

function esiWages(rows: readonly ParsedEarning[]) {
	const paid = rows.reduce<Amount>(
		(sum, row) => (isEsiWageRow(row) ? add(sum, row.amount) : sum),
		R(0)
	);
	const fullCycle = rows.reduce<Amount>(
		(sum, row) => (isEsiWageRow(row) ? add(sum, row.defaultAmount) : sum),
		R(0)
	);
	return { paid, fullCycle, hasWageComponent: rows.some(isEsiWageRow) };
}

// ── Employer contribution registry (slip and CTC contexts) ────────────────

export type EmployerContributionConfig = Readonly<{
	/** Resolved `is_statutory_enabled` result for EPF (company gate applied). */
	epfEnabled: boolean;
	/** Resolved `is_statutory_enabled` result for ESIC (company gate applied). */
	esicEnabled: boolean;
	epfApplicable: boolean;
	contributeOnActualPfWage: boolean;
	isPersonWithDisability: boolean;
	startDate: string;
	endDate: string;
	joiningDate?: string | null;
	relievingDate?: string | null;
	/** `amount` on a slip; `defaultAmount` for a full-cycle CTC evaluation. */
	wageField?: WageField;
}>;

function employerEpfRecord(
	rows: readonly ParsedEarning[],
	config: EmployerContributionConfig
): Readonly<Record<string, Amount>> {
	const enabled = requireBoolean(config.epfEnabled, 'epfEnabled');
	if (!enabled) return {};
	const applicable = requireBoolean(config.epfApplicable, 'epfApplicable');
	if (!applicable) return {};
	const contributeOnActual = requireBoolean(
		config.contributeOnActualPfWage,
		'contributeOnActualPfWage'
	);
	const field = config.wageField ?? 'amount';
	if (field !== 'amount' && field !== 'defaultAmount') {
		throw new Error(`Unsupported wage field: ${String(field)}`);
	}
	const start = parseDate(config.startDate, 'period start date');
	const end = parseDate(config.endDate, 'period end date');
	if (dayDiff(end, start) < 0) {
		throw new Error('Invalid period: end date is before start date');
	}
	const core = epfCore(
		rows,
		field,
		contributeOnActual,
		start,
		end,
		optionalDate(config.joiningDate, 'joining date'),
		optionalDate(config.relievingDate, 'relieving date')
	);
	if (!core.hasWageComponent || core.pfWage.isZero()) {
		return {
			[EPF_EMPLOYER_COMPONENT]: R(0),
			[EPS_COMPONENT]: R(0),
			[EDLI_COMPONENT]: R(0),
			[EPF_ADMIN_COMPONENT]: R(0),
		};
	}
	return {
		[EPF_EMPLOYER_COMPONENT]: core.employer.epf,
		[EPS_COMPONENT]: core.employer.eps,
		[EDLI_COMPONENT]: core.employer.edli,
		[EPF_ADMIN_COMPONENT]: core.employer.admin,
	};
}

/**
 * Employer EPF/EPS/EDLI/Admin keyed by component, as bench
 * `epf.get_employer_contributions`. Returns an empty record when EPF is
 * disabled or not applicable, so structure rows stand in the bench slip hook.
 */
export function getEpfEmployerContributions(
	earnings: readonly StatutoryEarning[],
	config: EmployerContributionConfig
): Readonly<Record<string, Amount>> {
	return employerEpfRecord(parseEarnings(earnings), config);
}

/**
 * Employer ESI amount, as bench `esi.get_employer_contributions` (zero when
 * ESIC is disabled, so a stale structure row clears on the bench slip).
 */
export function getEsiEmployerContribution(
	earnings: readonly StatutoryEarning[],
	config: EmployerContributionConfig
): Amount {
	const enabled = requireBoolean(config.esicEnabled, 'esicEnabled');
	if (!enabled) return R(0);
	const disability = requireBoolean(
		config.isPersonWithDisability,
		'isPersonWithDisability'
	);
	const field = config.wageField ?? 'amount';
	if (field !== 'amount' && field !== 'defaultAmount') {
		throw new Error(`Unsupported wage field: ${String(field)}`);
	}
	const rows = parseEarnings(earnings);
	const paid = rows.reduce<Amount>(
		(sum, row) => (isEsiWageRow(row) ? add(sum, row[field]) : sum),
		R(0)
	);
	const fullCycle = esiWages(rows).fullCycle;
	return getEsiSplit(paid, {
		isPersonWithDisability: disability,
		ceilingWage: fullCycle,
	}).employer;
}

/**
 * Every employer contribution keyed by component, in bench registry order
 * (ESI sources first). `wageField` is `amount` for a slip and
 * `defaultAmount` for a full-cycle CTC evaluation.
 */
export function computeEmployerContributions(
	earnings: readonly StatutoryEarning[],
	config: EmployerContributionConfig
): Readonly<Record<string, Amount>> {
	const rows = parseEarnings(earnings);
	return {
		[ESI_EMPLOYER_COMPONENT]: getEsiEmployerContribution(earnings, config),
		...employerEpfRecord(rows, config),
	};
}

// ── Professional tax ──────────────────────────────────────────────────────

export type ProfessionalTaxSlab = Readonly<{
	upto: number | null;
	amount: number;
	monthAmounts?: Readonly<Partial<Record<number, number>>>;
}>;

export type ProfessionalTaxFrequency = 'monthly' | 'half-yearly' | 'yearly';

type PtRevision = Readonly<{
	effectiveFrom: string;
	slabs?: readonly ProfessionalTaxSlab[];
	specialRules?: Readonly<{ womenExemptionUpto?: number }>;
}>;

export type ProfessionalTaxStateConfig = Readonly<{
	frequency: ProfessionalTaxFrequency;
	slabs: readonly ProfessionalTaxSlab[];
	specialRules?: Readonly<{ womenExemptionUpto?: number }>;
	revisions?: readonly PtRevision[];
}>;

export type EffectiveProfessionalTaxConfig = Readonly<{
	frequency: ProfessionalTaxFrequency;
	slabs: readonly ProfessionalTaxSlab[];
	specialRules?: Readonly<{ womenExemptionUpto?: number }>;
	revisionEffectiveFrom: string | null;
}>;

// State slab tables ported from the pinned bench `professional_tax.py`
// `STATE_PT_CONFIG` (data, not code). Slabs evaluate in order: the first
// slab whose `upto` is null or at least the salary wins.
const PROFESSIONAL_TAX_CONFIG: Readonly<
	Record<string, ProfessionalTaxStateConfig>
> = {
	'Andhra Pradesh': {
		frequency: 'monthly',
		slabs: [
			{ upto: 15000, amount: 0 },
			{ upto: 20000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Assam: {
		frequency: 'monthly',
		slabs: [
			{ upto: 15000, amount: 0 },
			{ upto: 25000, amount: 180 },
			{ upto: null, amount: 208 },
		],
	},
	Gujarat: {
		frequency: 'monthly',
		slabs: [
			{ upto: 11999, amount: 0 },
			{ upto: null, amount: 200 },
		],
	},
	Jharkhand: {
		frequency: 'monthly',
		slabs: [
			{ upto: 25000, amount: 0 },
			{ upto: 41666, amount: 100 },
			{ upto: 66666, amount: 150 },
			{ upto: 83333, amount: 175 },
			{ upto: null, amount: 208, monthAmounts: { 3: 212 } },
		],
	},
	Karnataka: {
		frequency: 'monthly',
		slabs: [
			{ upto: 24999, amount: 0 },
			{ upto: null, amount: 200, monthAmounts: { 2: 300 } },
		],
	},
	'Madhya Pradesh': {
		frequency: 'monthly',
		slabs: [
			{ upto: 18750, amount: 0 },
			{ upto: 25000, amount: 125 },
			{ upto: 33333, amount: 166, monthAmounts: { 3: 174 } },
			{ upto: null, amount: 208, monthAmounts: { 3: 212 } },
		],
	},
	Maharashtra: {
		frequency: 'monthly',
		slabs: [
			{ upto: 7500, amount: 0 },
			{ upto: 10000, amount: 175 },
			{ upto: null, amount: 200, monthAmounts: { 2: 300 } },
		],
		specialRules: { womenExemptionUpto: 25000 },
	},
	Meghalaya: {
		frequency: 'monthly',
		slabs: [
			{ upto: 4166, amount: 0 },
			{ upto: 6250, amount: 16 },
			{ upto: 8333, amount: 25 },
			{ upto: 12500, amount: 41 },
			{ upto: 16666, amount: 62 },
			{ upto: 20833, amount: 83 },
			{ upto: 25000, amount: 104 },
			{ upto: 29166, amount: 125 },
			{ upto: 33333, amount: 150 },
			{ upto: 37500, amount: 175 },
			{ upto: 41666, amount: 200 },
			{ upto: null, amount: 208 },
		],
	},
	Odisha: {
		frequency: 'monthly',
		slabs: [
			{ upto: 13333, amount: 0 },
			{ upto: 25000, amount: 125 },
			{ upto: null, amount: 200, monthAmounts: { 3: 300 } },
		],
		// Professional tax repealed in Odisha from 1 April 2026.
		revisions: [{ effectiveFrom: '2026-04-01', slabs: [] }],
	},
	Sikkim: {
		frequency: 'monthly',
		slabs: [
			{ upto: 20000, amount: 0 },
			{ upto: 30000, amount: 125 },
			{ upto: 40000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Telangana: {
		frequency: 'monthly',
		slabs: [
			{ upto: 15000, amount: 0 },
			{ upto: 20000, amount: 150 },
			{ upto: null, amount: 200 },
		],
	},
	Tripura: {
		frequency: 'monthly',
		slabs: [
			{ upto: 7500, amount: 0 },
			{ upto: 15000, amount: 150 },
			{ upto: null, amount: 208 },
		],
	},
	'West Bengal': {
		frequency: 'monthly',
		slabs: [
			{ upto: 10000, amount: 0 },
			{ upto: 15000, amount: 110 },
			{ upto: 25000, amount: 130 },
			{ upto: 40000, amount: 150 },
			{ upto: null, amount: 200 },
		],
		revisions: [
			{
				effectiveFrom: '2026-10-01',
				slabs: [
					{ upto: 20000, amount: 0 },
					{ upto: 30000, amount: 100 },
					{ upto: 50000, amount: 140 },
					{ upto: 100000, amount: 170 },
					{ upto: null, amount: 208 },
				],
			},
		],
	},
	'Tamil Nadu': {
		frequency: 'half-yearly',
		slabs: [
			{ upto: 21000, amount: 0 },
			{ upto: 30000, amount: 180 },
			{ upto: 45000, amount: 425 },
			{ upto: 60000, amount: 930 },
			{ upto: 75000, amount: 1025 },
			{ upto: null, amount: 1250 },
		],
	},
	Kerala: {
		frequency: 'half-yearly',
		slabs: [
			{ upto: 11999, amount: 0 },
			{ upto: 17999, amount: 320 },
			{ upto: 29999, amount: 450 },
			{ upto: 44999, amount: 600 },
			{ upto: 99999, amount: 750 },
			{ upto: 124999, amount: 1000 },
			{ upto: null, amount: 1250 },
		],
	},
	Bihar: {
		frequency: 'yearly',
		slabs: [
			{ upto: 300000, amount: 0 },
			{ upto: 500000, amount: 1000 },
			{ upto: 1000000, amount: 2000 },
			{ upto: null, amount: 2500 },
		],
	},
};

function unsupportedPtState(state: string): Error {
	return new Error(
		`Unsupported employment state "${state}" for Professional Tax: no backed slab configuration in the pinned India Payroll source`
	);
}

/** Effective state configuration on a date, with the latest revision applied. */
export function getProfessionalTaxStateConfig(
	state: string,
	onDate: string
): EffectiveProfessionalTaxConfig {
	if (typeof state !== 'string' || state.trim() === '') {
		throw new Error('Missing employment state for Professional Tax');
	}
	const base = PROFESSIONAL_TAX_CONFIG[state];
	if (!base) throw unsupportedPtState(state);
	const date = parseDate(onDate, 'professional tax effective date');
	let effective = base;
	let revisionEffectiveFrom: string | null = null;
	for (const revision of base.revisions ?? []) {
		const from = parseDate(
			revision.effectiveFrom,
			'professional tax revision date'
		);
		if (
			from.time <= date.time &&
			(revisionEffectiveFrom === null || from.iso > revisionEffectiveFrom)
		) {
			effective = {
				frequency: base.frequency,
				slabs: revision.slabs ?? base.slabs,
				specialRules: revision.specialRules ?? base.specialRules,
				revisions: base.revisions,
			};
			revisionEffectiveFrom = revision.effectiveFrom;
		}
	}
	return {
		frequency: effective.frequency,
		slabs: effective.slabs,
		...(effective.specialRules ? { specialRules: effective.specialRules } : {}),
		revisionEffectiveFrom,
	};
}

type SelectedSlab = Readonly<{
	amount: Amount;
	upto: number | null;
	monthAmountApplied: boolean;
}>;

function selectSlab(
	salary: Amount,
	slabs: readonly ProfessionalTaxSlab[],
	month?: number
): SelectedSlab {
	for (const slab of slabs) {
		if (slab.upto === null || salary.lte(slab.upto)) {
			const monthAmount =
				month === undefined ? undefined : slab.monthAmounts?.[month];
			return {
				amount: R(monthAmount ?? slab.amount),
				upto: slab.upto,
				monthAmountApplied: monthAmount !== undefined,
			};
		}
	}
	return { amount: R(0), upto: null, monthAmountApplied: false };
}

/** Professional tax for a salary from ordered slabs (bench `_slab_amount`). */
export function professionalTaxSlabAmount(
	salary: DecimalInput,
	slabs: readonly ProfessionalTaxSlab[],
	month?: number
): Amount {
	const parsed = nonNegative(salary, 'professional tax salary');
	if (
		month !== undefined &&
		(!Number.isInteger(month) || month < 1 || month > 12)
	) {
		throw new Error(`Invalid professional tax month: ${String(month)}`);
	}
	return selectSlab(parsed, slabs, month).amount;
}

/** Half-year period containing a date: Apr-Sep or Oct-Mar (bench rule). */
export function halfYearPeriod(date: string): { start: string; end: string } {
	const parsed = parseDate(date, 'half-year period date');
	if (parsed.month >= 4 && parsed.month <= 9) {
		return {
			start: formatDate(parsed.year, 4, 1),
			end: formatDate(parsed.year, 9, 30),
		};
	}
	if (parsed.month >= 10) {
		return {
			start: formatDate(parsed.year, 10, 1),
			end: formatDate(parsed.year + 1, 3, 31),
		};
	}
	return {
		start: formatDate(parsed.year - 1, 10, 1),
		end: formatDate(parsed.year, 3, 31),
	};
}

/** Indian fiscal year period containing a date: Apr-Mar (bench rule). */
export function fiscalYearPeriod(date: string): { start: string; end: string } {
	const parsed = parseDate(date, 'fiscal year period date');
	const startYear = parsed.month >= 4 ? parsed.year : parsed.year - 1;
	return {
		start: formatDate(startYear, 4, 1),
		end: formatDate(startYear + 1, 3, 31),
	};
}

// ── Labour Welfare Fund ───────────────────────────────────────────────────

export type LwfFrequency = 'monthly' | 'half-yearly' | 'annual';

export type LwfStateConfig = Readonly<{
	employee: string;
	employer: string;
	frequency: LwfFrequency;
}>;

// State amounts ported from the pinned bench `lwf.py` `LWF_STATE_CONFIG`
// (as of May 2026 in that source). Employer share is register evidence only;
// `apply_lwf` writes only the employee deduction onto a slip.
const LWF_CONFIG: Readonly<Record<string, LwfStateConfig>> = {
	Haryana: { employee: '34', employer: '68', frequency: 'monthly' },
	Kerala: { employee: '50', employer: '50', frequency: 'monthly' },
	Punjab: { employee: '5', employer: '20', frequency: 'monthly' },
	Chandigarh: { employee: '5', employer: '20', frequency: 'monthly' },
	Chhattisgarh: { employee: '15', employer: '45', frequency: 'half-yearly' },
	Delhi: { employee: '0.75', employer: '2.25', frequency: 'half-yearly' },
	Goa: { employee: '60', employer: '180', frequency: 'half-yearly' },
	Gujarat: { employee: '6', employer: '12', frequency: 'half-yearly' },
	'Madhya Pradesh': {
		employee: '10',
		employer: '30',
		frequency: 'half-yearly',
	},
	Maharashtra: { employee: '25', employer: '75', frequency: 'half-yearly' },
	Odisha: { employee: '20', employer: '40', frequency: 'half-yearly' },
	'West Bengal': { employee: '3', employer: '30', frequency: 'half-yearly' },
	'Andhra Pradesh': { employee: '30', employer: '70', frequency: 'annual' },
	Karnataka: { employee: '50', employer: '100', frequency: 'annual' },
	'Tamil Nadu': { employee: '20', employer: '40', frequency: 'annual' },
	Telangana: { employee: '2', employer: '5', frequency: 'annual' },
};

export function isLwfDeductionMonth(
	frequency: LwfFrequency,
	month: number
): boolean {
	if (!Number.isInteger(month) || month < 1 || month > 12) {
		throw new Error(`Invalid LWF month: ${String(month)}`);
	}
	if (frequency === 'monthly') return true;
	if (frequency === 'half-yearly') return month === 6 || month === 12;
	if (frequency === 'annual') return month === 12;
	throw new Error(`Unsupported LWF frequency: ${String(frequency)}`);
}

// ── Calculator-facing combined calculation ────────────────────────────────

export type CompanyStatutorySettings = Readonly<{
	/** Master Payroll Settings toggles, resolved by the caller. */
	epfEnabled: boolean;
	esicEnabled: boolean;
	professionalTaxEnabled: boolean;
	lwfEnabled: boolean;
	multiCompanyEnabled: boolean;
	/**
	 * Whether this company has a row in multi-company Payroll Settings.
	 * Required when `multiCompanyEnabled` is true; ignored otherwise.
	 */
	companyConfigured?: boolean;
}>;

export type IndiaPayrollEmployeeConfig = Readonly<{
	epfApplicable: boolean;
	contributeOnActualPfWage: boolean;
	isPersonWithDisability: boolean;
	lwfExempted: boolean;
	/** Employment state from the effective assignment; required when PT or LWF applies. */
	employmentState?: string;
	/** Employee gender as in the bench Employee record; required for Maharashtra PT. */
	gender?: string;
	joiningDate?: string | null;
	relievingDate?: string | null;
	vpf?: VpfElection;
	/** Payment-day evidence, required for an Amount-mode VPF election. */
	paymentDays?: DecimalInput;
	totalWorkingDays?: DecimalInput;
	/**
	 * Submitted-slip aggregates for the current half-year/fiscal period,
	 * required for periodic-frequency professional tax states.
	 */
	priorPeriodProfessionalTax?: Readonly<{
		gross: DecimalInput;
		professionalTax: DecimalInput;
	}>;
}>;

export type IndiaPayrollContributionsInput = Readonly<{
	period: Readonly<{ startDate: string; endDate: string }>;
	company: CompanyStatutorySettings;
	employee: IndiaPayrollEmployeeConfig;
	earnings: readonly StatutoryEarning[];
	/** HRMS `gross_pay`: payable earnings total for the period. */
	grossPay: DecimalInput;
}>;

export type StatutoryLine = Readonly<{ component: string; amount: Amount }>;

export type EpfEvidence =
	| Readonly<{
			status: 'applied';
			ceilings: EpfWageCeilingShare[];
			weightedCeiling: Amount;
			pfWage: Amount;
			pfWageCapped: Amount;
			epsWage: Amount;
			epfBase: Amount;
			contributeOnActualPfWage: boolean;
			employeeEpf: Amount;
			vpf: Amount;
			employer: EpfEmployerAmounts;
			/** Bench returns no employer rows here, so structure rows stand. */
			employerDisposition: 'statutory-lines';
			leftOutOfOffer: readonly string[];
	  }>
	| Readonly<{
			status: 'company-disabled' | 'not-applicable';
			employerDisposition: 'structure-rows-kept';
	  }>;

export type EsiEvidence =
	| Readonly<{
			status: 'applied';
			covered: true;
			paidWage: Amount;
			fullCycleWage: Amount;
			ceiling: Amount;
			isPersonWithDisability: boolean;
			employee: Amount;
			employer: Amount;
			employerDisposition: 'statutory-lines';
	  }>
	| Readonly<{
			status: 'not-covered';
			covered: false;
			paidWage: Amount;
			fullCycleWage: Amount;
			ceiling: Amount;
			isPersonWithDisability: boolean;
			employee: Amount;
			employer: Amount;
			/** Bench writes a zero employer row, clearing any structure row. */
			employerDisposition: 'cleared';
	  }>
	| Readonly<{ status: 'company-disabled'; employerDisposition: 'cleared' }>;

export type ProfessionalTaxPeriodicEvidence = Readonly<{
	periodStart: string;
	periodEnd: string;
	priorGross: Amount;
	priorProfessionalTax: Amount;
	cumulativeGross: Amount;
	totalDue: Amount;
}>;

export type ProfessionalTaxEvidence =
	| Readonly<{
			status: 'applied';
			state: string;
			frequency: ProfessionalTaxFrequency;
			revisionEffectiveFrom: string | null;
			slabUpto: number | null;
			monthAmountApplied: boolean;
			womenExemptionApplied: boolean;
			grossPay: Amount;
			amount: Amount;
			periodic: ProfessionalTaxPeriodicEvidence | null;
	  }>
	| Readonly<{ status: 'company-disabled' }>;

export type LwfEvidence =
	| Readonly<{
			status: 'applied';
			state: string;
			frequency: LwfFrequency;
			employeeAmount: Amount;
			/** Register/remittance evidence; never a slip employer line. */
			employerAmount: Amount;
			totalAmount: Amount;
	  }>
	| Readonly<{
			status: 'exempted' | 'non-deduction-month';
			state: string;
			frequency: LwfFrequency;
			employeeAmount: Amount;
			employerAmount: Amount;
			totalAmount: Amount;
	  }>
	| Readonly<{
			status: 'no-lwf-state';
			state: string;
			frequency: null;
			employeeAmount: Amount;
			employerAmount: Amount;
			totalAmount: Amount;
	  }>
	| Readonly<{ status: 'company-disabled' }>;

export type IndiaPayrollContributionsResult = Readonly<{
	/** In bench hook order: professional tax, ESI, LWF, EPF, VPF. */
	deductions: StatutoryLine[];
	/** In bench registry order: employer ESI, then EPF/EPS/EDLI/Admin. */
	employerContributions: StatutoryLine[];
	epf: EpfEvidence;
	esi: EsiEvidence;
	professionalTax: ProfessionalTaxEvidence;
	lwf: LwfEvidence;
}>;

const NO_WAGE_COMPONENT_MESSAGE =
	'No Basic, Dearness Allowance or Retaining Allowance earning was found, so no statutory wage can be computed. EPF and ESI apply only to Basic, Dearness Allowance and Retaining Allowance earnings; rename the component accordingly if it is wage-eligible.';

function statuteGate(
	master: unknown,
	label: string,
	multiCompanyEnabled: boolean,
	companyConfigured: boolean | undefined
): boolean {
	const enabled = requireBoolean(master, label);
	if (!enabled) return false;
	if (!multiCompanyEnabled) return true;
	return companyConfigured === true;
}

function employmentState(
	value: string | undefined,
	statuteLabel: string
): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(
			`Missing employment state for ${statuteLabel}: employment state is required when ${statuteLabel} is enabled`
		);
	}
	return value;
}

export function calculateIndiaPayrollContributions(
	input: IndiaPayrollContributionsInput
): IndiaPayrollContributionsResult {
	if (!input || typeof input !== 'object') {
		throw new Error('Missing or invalid India Payroll contributions input');
	}
	const start = parseDate(input.period?.startDate, 'period start date');
	const end = parseDate(input.period?.endDate, 'period end date');
	if (dayDiff(end, start) < 0) {
		throw new Error('Invalid period: end date is before start date');
	}
	const company = input.company;
	if (!company || typeof company !== 'object') {
		throw new Error('Missing company statutory settings');
	}
	const multiCompanyEnabled = requireBoolean(
		company.multiCompanyEnabled,
		'multiCompanyEnabled'
	);
	let companyConfigured: boolean | undefined;
	if (multiCompanyEnabled) {
		companyConfigured = requireBoolean(
			company.companyConfigured,
			'companyConfigured (required when multiCompanyEnabled is true)'
		);
	}
	const epfGate = statuteGate(
		company.epfEnabled,
		'epfEnabled',
		multiCompanyEnabled,
		companyConfigured
	);
	const esiGate = statuteGate(
		company.esicEnabled,
		'esicEnabled',
		multiCompanyEnabled,
		companyConfigured
	);
	const ptGate = statuteGate(
		company.professionalTaxEnabled,
		'professionalTaxEnabled',
		multiCompanyEnabled,
		companyConfigured
	);
	const lwfGate = statuteGate(
		company.lwfEnabled,
		'lwfEnabled',
		multiCompanyEnabled,
		companyConfigured
	);

	const employee = input.employee;
	if (!employee || typeof employee !== 'object') {
		throw new Error('Missing employee statutory configuration');
	}
	const rows = parseEarnings(input.earnings);
	const joining = optionalDate(employee.joiningDate, 'joining date');
	const relieving = optionalDate(employee.relievingDate, 'relieving date');

	const deductions: StatutoryLine[] = [];
	const employerContributions: StatutoryLine[] = [];

	// ── Professional tax (first bench deduction hook) ────────────────────
	let professionalTax: ProfessionalTaxEvidence;
	if (!ptGate) {
		professionalTax = { status: 'company-disabled' };
	} else {
		const state = employmentState(employee.employmentState, 'Professional Tax');
		const config = getProfessionalTaxStateConfig(state, start.iso);
		const grossPay = nonNegative(input.grossPay, 'gross pay');
		let amount = R(0);
		let slabUpto: number | null = null;
		let monthAmountApplied = false;
		let womenExemptionApplied = false;
		let periodic: ProfessionalTaxPeriodicEvidence | null = null;

		if (config.frequency === 'monthly') {
			const womenUpto = config.specialRules?.womenExemptionUpto;
			if (womenUpto !== undefined) {
				if (
					typeof employee.gender !== 'string' ||
					employee.gender.trim() === ''
				) {
					throw new Error(
						`Missing gender for ${state} Professional Tax: the women exemption rule requires gender evidence`
					);
				}
				if (employee.gender === 'Female' && grossPay.lte(womenUpto)) {
					womenExemptionApplied = true;
				}
			}
			if (!womenExemptionApplied) {
				const selected = selectSlab(grossPay, config.slabs, start.month);
				amount = selected.amount;
				slabUpto = selected.upto;
				monthAmountApplied = selected.monthAmountApplied;
			}
		} else {
			const prior = employee.priorPeriodProfessionalTax;
			if (!prior) {
				throw new Error(
					`Missing prior-period Professional Tax figures for ${state}: cumulative gross and tax already deducted in submitted slips for the period are required`
				);
			}
			const priorGross = nonNegative(
				prior.gross,
				'prior-period gross for Professional Tax'
			);
			const priorTax = nonNegative(
				prior.professionalTax,
				'prior-period Professional Tax already deducted'
			);
			const period =
				config.frequency === 'yearly'
					? fiscalYearPeriod(start.iso)
					: halfYearPeriod(start.iso);
			const cumulativeGross = add(priorGross, grossPay);
			const selected = selectSlab(cumulativeGross, config.slabs);
			slabUpto = selected.upto;
			amount = sub(selected.amount, priorTax).lt(0)
				? R(0)
				: sub(selected.amount, priorTax);
			periodic = {
				periodStart: period.start,
				periodEnd: period.end,
				priorGross,
				priorProfessionalTax: priorTax,
				cumulativeGross,
				totalDue: selected.amount,
			};
		}
		professionalTax = {
			status: 'applied',
			state,
			frequency: config.frequency,
			revisionEffectiveFrom: config.revisionEffectiveFrom,
			slabUpto,
			monthAmountApplied,
			womenExemptionApplied,
			grossPay,
			amount,
			periodic,
		};
		if (amount.gt(0)) deductions.push({ component: PT_COMPONENT, amount });
	}

	// ── ESI (second bench deduction hook) ────────────────────────────────
	let esi: EsiEvidence;
	if (!esiGate) {
		esi = { status: 'company-disabled', employerDisposition: 'cleared' };
	} else {
		const disability = requireBoolean(
			employee.isPersonWithDisability,
			'isPersonWithDisability'
		);
		const { paid, fullCycle, hasWageComponent } = esiWages(rows);
		if (!hasWageComponent) {
			throw new Error(NO_WAGE_COMPONENT_MESSAGE);
		}
		const split = getEsiSplit(paid, {
			isPersonWithDisability: disability,
			ceilingWage: fullCycle,
		});
		if (split.covered) {
			esi = {
				status: 'applied',
				covered: true,
				paidWage: paid,
				fullCycleWage: fullCycle,
				ceiling: split.ceiling,
				isPersonWithDisability: disability,
				employee: split.employee,
				employer: split.employer,
				employerDisposition: 'statutory-lines',
			};
			if (split.employee.gt(0)) {
				deductions.push({
					component: ESI_EMPLOYEE_COMPONENT,
					amount: split.employee,
				});
			}
			if (split.employer.gt(0)) {
				employerContributions.push({
					component: ESI_EMPLOYER_COMPONENT,
					amount: split.employer,
				});
			}
		} else {
			esi = {
				status: 'not-covered',
				covered: false,
				paidWage: paid,
				fullCycleWage: fullCycle,
				ceiling: split.ceiling,
				isPersonWithDisability: disability,
				employee: split.employee,
				employer: split.employer,
				employerDisposition: 'cleared',
			};
		}
	}

	// ── Labour Welfare Fund (third bench deduction hook) ─────────────────
	let lwf: LwfEvidence;
	if (!lwfGate) {
		lwf = { status: 'company-disabled' };
	} else {
		const state = employmentState(
			employee.employmentState,
			'Labour Welfare Fund'
		);
		const config = LWF_CONFIG[state];
		if (!config) {
			lwf = {
				status: 'no-lwf-state',
				state,
				frequency: null,
				employeeAmount: R(0),
				employerAmount: R(0),
				totalAmount: R(0),
			};
		} else {
			const exempted = requireBoolean(employee.lwfExempted, 'lwfExempted');
			const employeeAmount = round2(R(config.employee));
			const employerAmount = round2(R(config.employer));
			if (exempted) {
				// Bench register zeroes both shares for exempted rows.
				lwf = {
					status: 'exempted',
					state,
					frequency: config.frequency,
					employeeAmount: R(0),
					employerAmount: R(0),
					totalAmount: R(0),
				};
			} else if (!isLwfDeductionMonth(config.frequency, start.month)) {
				lwf = {
					status: 'non-deduction-month',
					state,
					frequency: config.frequency,
					employeeAmount: R(0),
					employerAmount: R(0),
					totalAmount: R(0),
				};
			} else {
				lwf = {
					status: 'applied',
					state,
					frequency: config.frequency,
					employeeAmount,
					employerAmount,
					totalAmount: round2(add(employeeAmount, employerAmount)),
				};
				if (employeeAmount.gt(0)) {
					deductions.push({ component: LWF_COMPONENT, amount: employeeAmount });
				}
			}
		}
	}

	// ── EPF (fourth bench deduction hook, employer registry) ─────────────
	let epf: EpfEvidence;
	if (!epfGate) {
		epf = {
			status: 'company-disabled',
			employerDisposition: 'structure-rows-kept',
		};
	} else {
		const applicable = requireBoolean(employee.epfApplicable, 'epfApplicable');
		if (!applicable) {
			epf = {
				status: 'not-applicable',
				employerDisposition: 'structure-rows-kept',
			};
		} else {
			const contributeOnActual = requireBoolean(
				employee.contributeOnActualPfWage,
				'contributeOnActualPfWage'
			);
			const core = epfCore(
				rows,
				'amount',
				contributeOnActual,
				start,
				end,
				joining,
				relieving
			);
			if (!core.hasWageComponent) {
				throw new Error(NO_WAGE_COMPONENT_MESSAGE);
			}
			let vpf = R(0);
			if (employee.vpf !== undefined) {
				if (employee.vpf.kind === 'amount') {
					const elected = nonNegative(employee.vpf.amount, 'VPF amount');
					if (
						elected.gt(0) &&
						(employee.paymentDays === undefined ||
							employee.totalWorkingDays === undefined)
					) {
						throw new Error(
							'Missing payment days for Amount-mode VPF: paymentDays and totalWorkingDays evidence is required to prorate the election'
						);
					}
				}
				vpf = computeVpf(employee.vpf, core.epfBase, {
					paymentDays: employee.paymentDays,
					totalWorkingDays: employee.totalWorkingDays,
				});
			}
			epf = {
				status: 'applied',
				ceilings: core.ceilings,
				weightedCeiling: getEpfWageCeiling(start.iso, end.iso, {
					joiningDate: joining?.iso ?? null,
					relievingDate: relieving?.iso ?? null,
				}),
				pfWage: core.pfWage,
				pfWageCapped: core.pfWageCapped,
				epsWage: core.epsWage,
				epfBase: core.epfBase,
				contributeOnActualPfWage: contributeOnActual,
				employeeEpf: core.employeeEpf,
				vpf,
				employer: core.employer,
				employerDisposition: 'statutory-lines',
				leftOutOfOffer: EPF_COMPONENTS_LEFT_OUT_OF_OFFER,
			};
			if (core.employeeEpf.gt(0)) {
				deductions.push({
					component: EPF_EMPLOYEE_COMPONENT,
					amount: core.employeeEpf,
				});
			}
			if (vpf.gt(0)) {
				deductions.push({ component: VPF_COMPONENT, amount: vpf });
			}
			const employerLines: Array<[string, Amount]> = [
				[EPF_EMPLOYER_COMPONENT, core.employer.epf],
				[EPS_COMPONENT, core.employer.eps],
				[EDLI_COMPONENT, core.employer.edli],
				[EPF_ADMIN_COMPONENT, core.employer.admin],
			];
			for (const [component, amount] of employerLines) {
				if (amount.gt(0)) employerContributions.push({ component, amount });
			}
		}
	}

	return { deductions, employerContributions, epf, esi, professionalTax, lwf };
}
