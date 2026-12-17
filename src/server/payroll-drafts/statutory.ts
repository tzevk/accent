/**
 * Built-in India statutory pricing for payroll drafts (issue #511).
 *
 * Pinned against upstream India Payroll 16.3.0 (2026-12-04,
 * india_payroll/india_payroll/{epf,esi,professional_tax,lwf}.py and
 * their tests). Accent departures, intentional and documented here:
 *
 * - The PF/ESI wage (`pfWagePaid`/`pfWageFull`) is supplied by the
 *   caller: recorded Basic+DA for monthly agreements, or hourly regular
 *   pay / prorated Monthly earnings where no Basic+DA head exists
 *   (Accent has no Retaining Allowance earning head and no per-component
 *   statutory flag, so upstream's name heuristic has no Accent analogue).
 *   Amounts are the amounts actually paid; the full-cycle wage is used
 *   only to judge ESI coverage, as upstream does. The gratuity provision
 *   alone prices on `basicPaid` — prorated recorded Basic only, ₹0 when
 *   no Basic was recorded — never on the PF/ESI wage, so hourly regular
 *   pay cannot invent a Basic for it.
 * - Professional tax for half-yearly/yearly states (Tamil Nadu, Kerala,
 *   Bihar) prices on cumulative period income across slips, which one
 *   monthly draft cannot know; those drafts block with
 *   `pt_periodic_evidence_missing` instead of guessing a monthly slab.
 *   Monthly states price exactly as upstream.
 * - Statutory evidence (employment state, gender, date of birth, EPS
 *   membership, disability, exemptions, PF wage election) is recorded
 *   on the dated Salary Profile by HR. Missing evidence blocks only
 *   the affected draft by name; it is never inferred from earnings or
 *   CTC. Explicit manual-override amounts recorded on the profile
 *   still win over the computed amount for their own field, as before.
 * - Employer contributions (PF employer split, ESI employer, EDLI, PF
 *   admin, gratuity provision, LWF employer) are recorded in the slip
 *   totals and the snapshot breakdown but never subtracted from net pay.
 *   Income tax stays separate (#512): this module prices no TDS.
 */

import { createHash } from 'node:crypto';
import {
	R,
	add,
	flagEnabled,
	mul,
	moneyOrNull,
	moneyOrZero,
	pctOf,
	round2,
	toNumber,
} from '@/lib/money';

export interface PayrollDraftBlockerLike {
	code: string;
	message: string;
	action: string | null;
}

/** Amounts the built-in rules price; mirrors the slip's statutory fields. */
export interface BuiltInStatutoryAmounts {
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
	/** Employer LWF share for non-Maharashtra states (snapshot-only). */
	lwf_employer: number;
}

/** HR-recorded statutory evidence normalized from one Salary Profile row. */
export interface StatutoryEvidence {
	employment_state: string | null;
	employee_gender: string | null;
	date_of_birth: string | null;
	/** Tri-state: explicit false is evidence, null is missing. */
	eps_member: boolean | null;
	contribute_on_actual_pf_wage: boolean | null;
	is_person_with_disability: boolean | null;
	lwf_exempted: boolean | null;
	pt_exempted: boolean | null;
	pf_wage_ceiling: string | null;
}

export interface PayrollStatutoryEvidenceSnapshot extends StatutoryEvidence {
	fingerprint: string;
	pf: {
		wage_base_paid: number;
		wage_base_full: number;
		capped_wage: number;
		eps_wage: number;
		employer_epf: number;
		employer_eps: number;
	} | null;
	esic: {
		wage_paid: number;
		wage_full: number;
		ceiling: number;
		covered: boolean;
	} | null;
	pt: {
		state: string | null;
		amount: number;
		women_exempt: boolean;
		senior_citizen_exempt: boolean;
	} | null;
	lwf: {
		state: string;
		frequency: string;
		due: boolean;
		employee: number;
		employer: number;
	} | null;
}

/**
 * Tri-state flag reader: explicit true/false spellings are evidence,
 * anything absent or unrecognized is missing (null), never defaulted.
 */
function flagOrNull(value: unknown): boolean | null {
	if (flagEnabled(value)) return true;
	return value === false || value === 0 || value === '0' || value === 'false'
		? false
		: null;
}

function textOrNull(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	return text === '' ? null : text;
}

function dateText(value: unknown): string | null {
	const text = textOrNull(value instanceof Date ? value.toISOString() : value);
	if (text === null) return null;
	const date = text.slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
}

/* ------------------------------------------------------------ date math */

function parseDate(text: string): Date {
	return new Date(`${text}T00:00:00Z`);
}

function formatDate(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function addDays(text: string, days: number): string {
	const date = parseDate(text);
	date.setUTCDate(date.getUTCDate() + days);
	return formatDate(date);
}

function dayDiff(end: string, start: string): number {
	return Math.round(
		(parseDate(end).getTime() - parseDate(start).getTime()) / 86_400_000
	);
}

function addYears(text: string, years: number): string {
	const date = parseDate(text);
	const year = date.getUTCFullYear() + years;
	const month = date.getUTCMonth();
	// Clamp Feb 29 to Feb 28 in a non-leap target year (relativedelta parity).
	const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	date.setUTCFullYear(year, month, Math.min(date.getUTCDate(), lastDay));
	return formatDate(date);
}

function monthEndOf(month: string): string {
	const [year, monthNumber] = month.split('-').map(Number);
	return formatDate(new Date(Date.UTC(year, monthNumber, 0)));
}

/** Attained age on `onDate`: an age is attained the day before the birthday. */
function attainedAge(dob: string, onDate: string): number {
	const attainedOn = addDays(onDate, 1);
	let age = Number(attainedOn.slice(0, 4)) - Number(dob.slice(0, 4));
	if (addYears(dob, age) > attainedOn) age -= 1;
	return age;
}

/* ------------------------------------------------------- evidence model */

type PtSlab = {
	upto: number | null;
	amount: number;
	monthAmounts?: Record<number, number>;
};

const PT_CONFIG: Record<
	string,
	{
		frequency: 'monthly' | 'half-yearly' | 'yearly';
		slabs: Array<{
			upto: number | null;
			amount: number;
			monthAmounts?: Record<number, number>;
		}>;
		revisions?: Array<{
			effectiveFrom: string;
			slabs: Array<{
				upto: number | null;
				amount: number;
				monthAmounts?: Record<number, number>;
			}>;
		}>;
		womenExemptionUpto?: number;
		seniorCitizenExemptionAge?: number;
	}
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
		seniorCitizenExemptionAge: 65,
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
		seniorCitizenExemptionAge: 60,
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
		womenExemptionUpto: 25000,
		seniorCitizenExemptionAge: 65,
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

const LWF_CONFIG: Record<
	string,
	{ employee: number; employer: number; frequency: string }
> = {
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

/** Canonical employment-state names HR can record (PT and LWF states). */
export const EMPLOYMENT_STATES: readonly string[] = Array.from(
	new Set([...Object.keys(PT_CONFIG), ...Object.keys(LWF_CONFIG)])
).sort();

function canonicalState(raw: string | null): string | null {
	if (raw === null) return null;
	const wanted = raw.toLowerCase();
	const known = EMPLOYMENT_STATES.find(
		(state) => state.toLowerCase() === wanted
	);
	return known ?? raw;
}

/** Normalize the statutory evidence recorded on one Salary Profile row. */
export function statutoryEvidenceOf(
	profile: Record<string, unknown>
): StatutoryEvidence {
	const ceiling = textOrNull(profile.pf_wage_ceiling);
	return {
		employment_state: canonicalState(textOrNull(profile.employment_state)),
		employee_gender:
			textOrNull(profile.employee_gender) ?? textOrNull(profile.gender),
		date_of_birth: dateText(profile.date_of_birth),
		eps_member: flagOrNull(profile.eps_member),
		contribute_on_actual_pf_wage:
			flagOrNull(profile.contribute_on_actual_pf_wage) === true ||
			ceiling === 'actual'
				? true
				: flagOrNull(profile.contribute_on_actual_pf_wage),
		is_person_with_disability: flagOrNull(profile.is_person_with_disability),
		lwf_exempted: flagOrNull(profile.lwf_exempted),
		pt_exempted: flagOrNull(profile.pt_exempted),
		pf_wage_ceiling: ceiling,
	};
}

/**
 * Fingerprint of the evidence inputs only. Changing any recorded
 * statutory evidence (state, gender, DOB, EPS/disability/exempt flags,
 * PF election) changes it, so a saved draft can be flagged stale
 * without repricing it.
 */
export function statutoryEvidenceFingerprint(
	evidence: StatutoryEvidence
): string {
	const lines = [
		`state=${evidence.employment_state ?? ''}`,
		`gender=${evidence.employee_gender ?? ''}`,
		`dob=${evidence.date_of_birth ?? ''}`,
		`eps_member=${evidence.eps_member === null ? 'null' : evidence.eps_member ? 1 : 0}`,
		`actual_pf_wage=${evidence.contribute_on_actual_pf_wage === null ? 'null' : evidence.contribute_on_actual_pf_wage ? 1 : 0}`,
		`disability=${evidence.is_person_with_disability === null ? 'null' : evidence.is_person_with_disability ? 1 : 0}`,
		`lwf_exempted=${evidence.lwf_exempted === null ? 'null' : evidence.lwf_exempted ? 1 : 0}`,
		`pt_exempted=${evidence.pt_exempted === null ? 'null' : evidence.pt_exempted ? 1 : 0}`,
		`pf_wage_ceiling=${evidence.pf_wage_ceiling ?? ''}`,
	];
	return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/* ------------------------------------------------------------------ EPF */

export const EPF_PREVIOUS_WAGE_CEILING = 15000;
export const EPF_WAGE_CEILING = 25000;
export const EPF_WAGE_CEILING_REVISED_ON = '2026-09-17';

interface CeilingShare {
	ceiling: number;
	share: number;
}

function ceilingShares(start: string, end: string): CeilingShare[] {
	if (start >= EPF_WAGE_CEILING_REVISED_ON) {
		return [{ ceiling: EPF_WAGE_CEILING, share: 1 }];
	}
	if (end < EPF_WAGE_CEILING_REVISED_ON) {
		return [{ ceiling: EPF_PREVIOUS_WAGE_CEILING, share: 1 }];
	}
	const totalDays = dayDiff(end, start) + 1;
	const revisedDays = dayDiff(end, EPF_WAGE_CEILING_REVISED_ON) + 1;
	return [
		{
			ceiling: EPF_PREVIOUS_WAGE_CEILING,
			share: (totalDays - revisedDays) / totalDays,
		},
		{ ceiling: EPF_WAGE_CEILING, share: revisedDays / totalDays },
	];
}

function serviceWindow(
	periodStart: string,
	periodEnd: string,
	joining: string | null,
	relieving: string | null
): [string, string] {
	let start = periodStart;
	let end = periodEnd;
	if (joining !== null && start < joining && joining <= end) start = joining;
	if (relieving !== null && start <= relieving && relieving < end)
		end = relieving;
	return [start, end];
}

function revisedShare(ceilings: readonly CeilingShare[]): number {
	return ceilings.reduce(
		(sum, entry) =>
			sum + (entry.ceiling === EPF_WAGE_CEILING ? entry.share : 0),
		0
	);
}

/**
 * Day-weighted PF wage ceilings for a pay period. Joining/leaving inside
 * the period weights the days in service, but never yields a larger
 * revised share than the whole period (upstream get_epf_wage_ceilings).
 */
export function epfCeilingsForPeriod(
	periodStart: string,
	periodEnd: string,
	joining: string | null,
	relieving: string | null
): CeilingShare[] {
	const period = ceilingShares(periodStart, periodEnd);
	const [start, end] = serviceWindow(
		periodStart,
		periodEnd,
		joining,
		relieving
	);
	const service = ceilingShares(start, end);
	return revisedShare(service) > revisedShare(period) ? period : service;
}

export function capPfWage(
	wage: number,
	ceilings: readonly CeilingShare[]
): number {
	return round2(
		toNumber(
			ceilings.reduce(
				(sum, entry) =>
					add(sum, mul(Math.min(wage, entry.ceiling), entry.share)),
				R(0)
			)
		)
	);
}

function epsCeilingsForPeriod(
	ceilings: readonly CeilingShare[],
	periodStart: string,
	periodEnd: string,
	dob: string | null,
	joining: string | null,
	relieving: string | null
): CeilingShare[] {
	if (dob === null) return [...ceilings];
	const [start, end] = serviceWindow(
		periodStart,
		periodEnd,
		joining,
		relieving
	);
	const turns58 = addYears(dob, 58);
	if (turns58 > end) return [...ceilings];
	if (turns58 <= start) return [];
	const eligibleTill = addDays(turns58, -1);
	const share = (dayDiff(eligibleTill, start) + 1) / (dayDiff(end, start) + 1);
	return ceilingShares(start, eligibleTill).map((entry) => ({
		ceiling: entry.ceiling,
		share: entry.share * share,
	}));
}

function epsWageFor(
	pfWage: number,
	ceilings: readonly CeilingShare[],
	epsMember: boolean
): number {
	if (epsMember) return capPfWage(pfWage, ceilings);
	return round2(
		toNumber(
			ceilings.reduce(
				(sum, entry) =>
					pfWage <= entry.ceiling ? add(sum, mul(pfWage, entry.share)) : sum,
				R(0)
			)
		)
	);
}

/**
 * EPFO amount: a percentage of a wage, priced in Decimal and rounded
 * to the nearest rupee half-up (upstream _epfo_round) — never a float
 * product rounded afterwards, which degrades exact .50 boundaries.
 */
function epfoRoundPct(amount: number, percent: number): number {
	return toNumber(pctOf(amount, percent, 0));
}

/* ------------------------------------------------------------------ ESI */

export const ESI_WAGE_CEILING = 21000;
export const ESI_WAGE_CEILING_DISABILITY = 25000;

/**
 * ESI split for a paid wage whose coverage is judged on the full-cycle
 * wage (upstream get_esi_split): LOP cannot pull a high earner in, and
 * a covered employee contributes only on the wage actually paid.
 */
export function esiSplit(
	wagePaid: number,
	wageFull: number,
	isPersonWithDisability: boolean
): { covered: boolean; ceiling: number; employee: number; employer: number } {
	const ceiling = isPersonWithDisability
		? ESI_WAGE_CEILING_DISABILITY
		: ESI_WAGE_CEILING;
	if (wagePaid <= 0 || wageFull > ceiling) {
		return { covered: false, ceiling, employee: 0, employer: 0 };
	}
	return {
		covered: true,
		ceiling,
		employee: round2(toNumber(pctOf(wagePaid, 0.75, 2))),
		employer: round2(toNumber(pctOf(wagePaid, 3.25, 2))),
	};
}

/* ------------------------------------------------------------------- PT */

function slabAmount(
	salary: number,
	slabs: readonly PtSlab[],
	month: number | null
): number {
	for (const slab of slabs) {
		if (slab.upto === null || salary <= slab.upto) {
			return slab.monthAmounts?.[month ?? -1] ?? slab.amount;
		}
	}
	return 0;
}

/* ------------------------------------------------------------- combined */

export function calculateBuiltInStatutory(input: {
	profile: Record<string, unknown>;
	/** Payroll month, `YYYY-MM-01`. */
	month: string;
	employmentStart: string | null;
	employmentEnd: string | null;
	/** Total earnings the PT slab prices from (gross before deductions). */
	earningsBase: number;
	/** Wage actually paid: the PF/ESI wage base (see header). */
	pfWagePaid: number;
	/** Full-cycle wage before proration: the ESI coverage wage. */
	pfWageFull: number;
	/**
	 * Prorated recorded Basic alone, for the gratuity provision only.
	 * Never the PF/ESI wage: hourly regular pay and the Monthly
	 * earnings fallback must not be passed here.
	 */
	basicPaid: number;
}): {
	statutory: BuiltInStatutoryAmounts;
	blockers: PayrollDraftBlockerLike[];
	evidence: PayrollStatutoryEvidenceSnapshot;
} {
	const { profile, earningsBase, pfWagePaid, pfWageFull, basicPaid } = input;
	const blockers: PayrollDraftBlockerLike[] = [];
	const evidence = statutoryEvidenceOf(profile);
	const overrideMode = flagEnabled(profile.is_manual_override);
	const explicit = (field: string): number | null =>
		overrideMode ? moneyOrNull(profile[field]) : null;

	const month = input.month.slice(0, 7);
	const monthNumber = Number(month.slice(5, 7));
	const periodStart = `${month}-01`;
	const periodEnd = monthEndOf(month);
	const joining = dateText(input.employmentStart);
	const relieving = dateText(input.employmentEnd);

	const statutory: BuiltInStatutoryAmounts = {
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
		gratuity: round2(toNumber(pctOf(basicPaid, 4.81, 0))),
		pf_admin: 0,
		edli: 0,
		lwf_employer: 0,
	};
	const snapshot: PayrollStatutoryEvidenceSnapshot = {
		...evidence,
		fingerprint: statutoryEvidenceFingerprint(evidence),
		pf: null,
		esic: null,
		pt: null,
		lwf: null,
	};

	/* PF ---------------------------------------------------------------- */
	if (flagEnabled(profile.pf_applicable)) {
		const ceilingRaw = evidence.pf_wage_ceiling;
		const ceilingSupported =
			ceilingRaw === null || ceilingRaw === '15000' || ceilingRaw === 'actual';
		if (!ceilingSupported) {
			blockers.push({
				code: 'pf_wage_ceiling_unsupported',
				message: `The Salary Profile records an unsupported PF wage ceiling (${ceilingRaw}), so PF cannot be priced`,
				action:
					'Record the PF wage ceiling as 15000 or actual on the Salary Profile.',
			});
		}
		const hasWageComponent = pfWageFull > 0 || pfWagePaid > 0;
		if (!hasWageComponent) {
			blockers.push({
				code: 'pf_wage_base_missing',
				message:
					'PF is marked applicable but no priced wage base is recorded, so the PF wage base cannot be priced',
				action:
					'Record Basic/DA components or the agreed Monthly earnings on the Salary Profile (hourly agreements price PF from regular pay), or supply the statutory result through the statutory seam.',
			});
		}
		// Explicit evidence, never a false default: EPS membership changes
		// the employer EPF/EPS split, and the capped-vs-actual wage
		// election changes the amount whenever the wage exceeds the
		// ceiling. Missing evidence blocks only where it could change
		// either amount.
		const ceilings = epfCeilingsForPeriod(
			periodStart,
			periodEnd,
			joining,
			relieving
		);
		const cappedWage = capPfWage(pfWagePaid, ceilings);
		const electionUnknown =
			evidence.contribute_on_actual_pf_wage === null &&
			ceilingRaw === null &&
			pfWagePaid > cappedWage;
		if (evidence.eps_member === null && pfWagePaid > 0) {
			blockers.push({
				code: 'pf_eps_evidence_missing',
				message:
					'PF is marked applicable but EPS membership is not recorded, so the employer EPF/EPS split cannot be priced',
				action:
					'Record whether the employee is an EPS member on the Salary Profile (explicit yes or no).',
			});
		}
		if (electionUnknown) {
			blockers.push({
				code: 'pf_wage_election_missing',
				message:
					'PF is marked applicable above the wage ceiling but neither the actual-wage election nor a wage ceiling is recorded, so the PF base cannot be priced',
				action:
					'Record the PF wage election on the Salary Profile: contribute on the actual wage, or on the statutory ceiling.',
			});
		}
		if (
			ceilingSupported &&
			hasWageComponent &&
			pfWagePaid > 0 &&
			evidence.eps_member !== null &&
			!electionUnknown
		) {
			const epfBase =
				evidence.contribute_on_actual_pf_wage === true
					? pfWagePaid
					: cappedWage;
			const epsCeilings = epsCeilingsForPeriod(
				ceilings,
				periodStart,
				periodEnd,
				evidence.date_of_birth,
				joining,
				relieving
			);
			const epsWage = epsWageFor(
				pfWagePaid,
				epsCeilings,
				evidence.eps_member === true
			);
			const employerEps = epfoRoundPct(epsWage, 8.33);
			const employerTotal = epfoRoundPct(epfBase, 12);
			statutory.pf_employee =
				explicit('pf_employee') ?? epfoRoundPct(epfBase, 12);
			statutory.pf_employer = explicit('pf_employer') ?? employerTotal;
			statutory.pf_admin = explicit('pf_admin') ?? epfoRoundPct(epfBase, 0.5);
			statutory.edli = explicit('edli') ?? epfoRoundPct(cappedWage, 0.5);
			snapshot.pf = {
				wage_base_paid: round2(pfWagePaid),
				wage_base_full: round2(pfWageFull),
				capped_wage: cappedWage,
				eps_wage: epsWage,
				employer_epf: Math.max(0, employerTotal - employerEps),
				employer_eps: employerEps,
			};
		} else if (hasWageComponent) {
			snapshot.pf = {
				wage_base_paid: round2(pfWagePaid),
				wage_base_full: round2(pfWageFull),
				capped_wage: 0,
				eps_wage: 0,
				employer_epf: 0,
				employer_eps: 0,
			};
		}
	}

	/* ESI --------------------------------------------------------------- */
	if (flagEnabled(profile.esic_applicable)) {
		if (pfWageFull <= 0 && pfWagePaid <= 0) {
			blockers.push({
				code: 'esi_wage_base_missing',
				message:
					'ESIC is marked applicable but no priced wage base is recorded, so the ESI wage cannot be priced',
				action:
					'Record Basic/DA components or the agreed Monthly earnings on the Salary Profile (hourly agreements price ESI from regular pay), or supply the statutory result through the statutory seam.',
			});
		} else {
			// Disability raises the coverage ceiling (₹21,000 → ₹25,000):
			// missing evidence blocks only inside that grey zone, where
			// the answer could change coverage.
			if (
				evidence.is_person_with_disability === null &&
				pfWageFull > ESI_WAGE_CEILING &&
				pfWageFull <= ESI_WAGE_CEILING_DISABILITY
			) {
				blockers.push({
					code: 'esi_disability_evidence_missing',
					message:
						'ESIC is marked applicable and the full wage sits between the standard and disability ceilings, but disability status is not recorded, so ESI coverage cannot be priced',
					action:
						'Record whether the employee is a person with a disability on the Salary Profile (explicit yes or no).',
				});
			}
			const split = esiSplit(
				pfWagePaid,
				pfWageFull,
				evidence.is_person_with_disability === true
			);
			// An explicit HR override is evidence for its own field and wins
			// even outside the computed coverage ceiling (for example a
			// client-mandated ESIC deduction on a recorded profile).
			statutory.esic_employee =
				explicit('esic_employee') ?? (split.covered ? split.employee : 0);
			statutory.esic_employer =
				explicit('esic_employer') ?? (split.covered ? split.employer : 0);
			snapshot.esic = {
				wage_paid: round2(pfWagePaid),
				wage_full: round2(pfWageFull),
				ceiling: split.ceiling,
				covered: split.covered,
			};
		}
	}

	/* Professional tax --------------------------------------------------- */
	if (flagEnabled(profile.pt_applicable)) {
		const overridePt = explicit('pt');
		if (evidence.pt_exempted === true) {
			statutory.pt = 0;
			snapshot.pt = {
				state: evidence.employment_state,
				amount: 0,
				women_exempt: false,
				senior_citizen_exempt: false,
			};
		} else if (overridePt !== null) {
			statutory.pt = overridePt;
			snapshot.pt = {
				state: evidence.employment_state,
				amount: overridePt,
				women_exempt: false,
				senior_citizen_exempt: false,
			};
		} else if (evidence.employment_state === null) {
			blockers.push({
				code: 'pt_state_missing',
				message:
					'Professional Tax is marked applicable but no employment state is recorded, so the applicable slab cannot be priced',
				action:
					'Record the employment state on the Salary Profile, or record a Professional Tax exemption.',
			});
		} else {
			const stateConfig = PT_CONFIG[evidence.employment_state];
			if (!stateConfig) {
				blockers.push({
					code: 'pt_state_unsupported',
					message: `The Salary Profile records an employment state (${evidence.employment_state}) with no supported Professional Tax slab, so Professional Tax cannot be priced`,
					action:
						'Correct the employment state on the Salary Profile, or record a Professional Tax exemption if none applies.',
				});
			} else if (stateConfig.frequency !== 'monthly') {
				blockers.push({
					code: 'pt_periodic_evidence_missing',
					message: `Professional Tax in ${evidence.employment_state} is ${stateConfig.frequency} on cumulative period income, so this month alone cannot price it`,
					action:
						'Supply the statutory result with cumulative period Professional Tax evidence, or record a Professional Tax exemption.',
				});
			} else if (
				(stateConfig.womenExemptionUpto !== undefined &&
					earningsBase <= stateConfig.womenExemptionUpto &&
					evidence.employee_gender === null) ||
				(stateConfig.seniorCitizenExemptionAge !== undefined &&
					evidence.date_of_birth === null)
			) {
				// A missing gender/DOB could turn the slab amount into an
				// exemption (₹0): name the missing evidence instead of
				// silently evaluating the exemptions as false. Gender
				// blocks only at or below the women-exemption ceiling,
				// where it could change the amount.
				if (
					stateConfig.womenExemptionUpto !== undefined &&
					earningsBase <= stateConfig.womenExemptionUpto &&
					evidence.employee_gender === null
				) {
					blockers.push({
						code: 'pt_gender_evidence_missing',
						message: `Professional Tax in ${evidence.employment_state} exempts women up to ${stateConfig.womenExemptionUpto}, but no gender is recorded, so the exemption cannot be priced`,
						action:
							'Record the employee gender on the Salary Profile, or record a Professional Tax exemption.',
					});
				}
				if (
					stateConfig.seniorCitizenExemptionAge !== undefined &&
					evidence.date_of_birth === null
				) {
					blockers.push({
						code: 'pt_date_of_birth_evidence_missing',
						message: `Professional Tax in ${evidence.employment_state} exempts senior citizens from age ${stateConfig.seniorCitizenExemptionAge}, but no date of birth is recorded, so the exemption cannot be priced`,
						action:
							'Record the date of birth on the Salary Profile, or record a Professional Tax exemption.',
					});
				}
			} else {
				const revisions = (stateConfig.revisions ?? []).filter(
					(revision) => revision.effectiveFrom <= periodStart
				);
				const slabs = revisions.at(-1)?.slabs ?? stateConfig.slabs;
				const seniorExempt =
					stateConfig.seniorCitizenExemptionAge !== undefined &&
					evidence.date_of_birth !== null &&
					attainedAge(evidence.date_of_birth, periodEnd) >=
						stateConfig.seniorCitizenExemptionAge;
				const womenExempt =
					stateConfig.womenExemptionUpto !== undefined &&
					(evidence.employee_gender ?? '').toLowerCase() === 'female' &&
					earningsBase <= stateConfig.womenExemptionUpto;
				const amount =
					seniorExempt || womenExempt
						? 0
						: slabAmount(earningsBase, slabs, monthNumber);
				statutory.pt = amount;
				snapshot.pt = {
					state: evidence.employment_state,
					amount,
					women_exempt: womenExempt,
					senior_citizen_exempt: seniorExempt,
				};
			}
		}
	}

	/* Labour welfare (MLWF/LWF) ------------------------------------------ */
	if (evidence.lwf_exempted !== true && flagEnabled(profile.mlwf_applicable)) {
		const state = evidence.employment_state;
		const stateConfig = state !== null ? LWF_CONFIG[state] : undefined;
		const legacyDue = monthNumber === 6 || monthNumber === 12;
		if (stateConfig) {
			const due =
				stateConfig.frequency === 'monthly'
					? true
					: stateConfig.frequency === 'half-yearly'
						? legacyDue
						: monthNumber === 12;
			const employeeAmount =
				explicit('mlwf') ?? (due ? stateConfig.employee : 0);
			const employerAmount =
				explicit('mlwf_employer') ?? (due ? stateConfig.employer : 0);
			snapshot.lwf = {
				state: state as string,
				frequency: stateConfig.frequency,
				due,
				employee: employeeAmount,
				employer: employerAmount,
			};
			if (state === 'Maharashtra') {
				statutory.mlwf = employeeAmount;
				statutory.mlwf_employer = employerAmount;
			} else {
				statutory.lwf = employeeAmount;
				statutory.lwf_employer = employerAmount;
			}
		} else if (state === null && legacyDue) {
			const mlwfAmount = explicit('mlwf');
			if (mlwfAmount === null) {
				blockers.push({
					code: 'mlwf_amount_missing',
					message:
						'MLWF is marked applicable for June/December but no MLWF amount or employment state is recorded, so MLWF cannot be priced',
					action:
						'Record the employment state (or the MLWF amount in manual override) on the Salary Profile.',
				});
			} else {
				statutory.mlwf = mlwfAmount;
				statutory.mlwf_employer = explicit('mlwf_employer') ?? 0;
			}
			statutory.lwf = moneyOrZero(profile.lwf);
		} else {
			// A recorded state with no LWF rules, or a non-deduction month
			// with no state: nothing is due.
			statutory.lwf = state === null ? moneyOrZero(profile.lwf) : 0;
		}
	} else if (evidence.lwf_exempted !== true) {
		statutory.lwf = moneyOrZero(profile.lwf);
	}

	/* Retention and insurance: recorded amounts only, as before ---------- */
	if (flagEnabled(profile.retention_applicable)) {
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
	if (flagEnabled(profile.insurance_applicable)) {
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

	return { statutory, blockers, evidence: snapshot };
}
