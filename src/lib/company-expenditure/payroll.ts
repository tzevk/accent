/**
 * Recorded employer-cost allocation — ADR-0016, ticket #307.
 *
 * One deep implementation of "what does the month's employee cost mean":
 *
 *  - A Payroll Slip's recorded employer cost is allocated across the
 *    Employee's eligible monthly Logged Hours. Each Project's share is its
 *    hours' share of the month's total; hours without a Project stay in the
 *    denominator and their share is Unallocated Employee Cost ("No project").
 *  - With no Logged Hours the whole recorded cost stays unallocated ("No
 *    logged hours") — it is never spread over known Projects.
 *  - Shares are deterministic cents that sum exactly to the slip: the
 *    largest-remainder step and the cent it applies are persisted.
 *  - Before Payroll Finalize (and for months without a finalized allocation)
 *    the month is an estimate computed by the corrected payroll calculation —
 *    never by client billing rates or a full-CTC redistribution.
 *
 * The freeze is written by `freezeMonthAllocations` inside Payroll Finalize's
 * transaction, so the run lock and the allocation snapshot are one atomic
 * write. Every read function takes the caller's connection: the later
 * financial close (#322) must be able to read one coherent snapshot.
 */

import Decimal from 'decimal.js';
import { add, div, mul, R, toNumber } from '@/lib/money';
import { sumLoggedHoursForMonth } from '@/lib/logged-hours';
import {
	resolveLoggedHoursEmployeeId,
	type AssignmentResolutionRow,
} from '@/lib/logged-hours-source';
import {
	loadFrozenPayrollRunRoster,
	loadPayrollRunRoster,
	type FrozenPayrollRunRoster,
	type PayrollRunMember,
	type PayrollRunProfileSource,
	type PayrollRunSalaryIssue,
} from '@/lib/payroll-run-roster';
import type { SalaryCtcSource } from '@/lib/salary-ctc';
import { calculatePayroll } from '@/utils/payroll-calculation';
import {
	discoverPayrollGenerationCandidates,
	resolvePayrollGenerationActivation,
	type PayrollGenerationCandidate,
} from '@/server/payroll/generation-wiring';
import type { PoolConnection } from 'mysql2/promise';
import {
	getEffectivePayrollSchedule,
	getWorkingDaysForMonth,
	type EffectivePayrollSchedule,
} from '@/utils/payroll-calculator';
import type { SqlConnection } from './records';
import type {
	CoverageNotice,
	PayrollEmployeeCost,
	PayrollEmploymentIssue,
	PayrollExpenditure,
	PayrollHourLine,
	PayrollProjectShare,
	PayrollReconstructionSummary,
	PayrollRosterState,
} from './types';

/** The currency Payroll Slips are recorded in — the company's own payroll. */
export const PAYROLL_CURRENCY = 'INR';

/** One Logged-Hours destination considered by the allocation. */
export interface AllocationLine {
	project_id: number | null;
	project_code?: string | null;
	project_name?: string | null;
	client_name?: string | null;
	hours: number;
}

export interface AllocationOutcome {
	shares: PayrollProjectShare[];
	/** Total cent the largest-remainder step applied. */
	roundingAdjustment: number;
}

function round2(value: Decimal.Value): number {
	return toNumber(R(value).toDecimalPlaces(2));
}

/**
 * Merge duplicate destinations and drop non-positive hours, ordered by
 * Project id with No project last, so the input to the largest-remainder step
 * (and therefore its tie-break) is canonical.
 */
function mergeAllocationLines(
	lines: readonly AllocationLine[]
): AllocationLine[] {
	const merged = new Map<string, AllocationLine>();
	for (const line of lines) {
		const hours = R(line.hours);
		if (hours.lte(0)) continue;
		const key =
			line.project_id === null ? 'no-project' : String(line.project_id);
		const existing = merged.get(key);
		if (existing) {
			existing.hours = round2(add(existing.hours, hours));
		} else {
			merged.set(key, { ...line, hours: round2(hours) });
		}
	}
	return [...merged.values()].sort((a, b) => {
		if (a.project_id === b.project_id) return 0;
		if (a.project_id === null) return 1;
		if (b.project_id === null) return -1;
		return a.project_id - b.project_id;
	});
}

/**
 * Allocate one recorded employer cost across the month's Logged Hours.
 *
 * Deterministic cents: every exact share is floored to the cent, and the
 * remaining cents (always fewer than the number of destinations) go one each
 * to the largest fractional remainders — ties broken by larger hours, then by
 * the canonical destination order. The result sums exactly to `amount`, and
 * each share carries the cent it was given, so the adjustment is attributable.
 */
export function allocateEmployerCost(
	amount: number,
	lines: readonly AllocationLine[]
): AllocationOutcome {
	const money = R(amount).toDecimalPlaces(2);
	const merged = mergeAllocationLines(lines);
	const total = merged.reduce<Decimal>(
		(sum, line) => add(sum, line.hours),
		R(0)
	);

	// No destination to divide across — or a cost that cannot be attributed
	// (a negative slip figure is bad data, not a Project cost) — stays wholly
	// unallocated.
	if (merged.length === 0 || total.lte(0) || money.lt(0)) {
		return {
			shares: [
				{
					project_id: null,
					project_code: null,
					project_name: null,
					client_name: null,
					hours: 0,
					amount: round2(money),
					rounding_adjustment: 0,
					basis: 'no_logged_hours',
				},
			],
			roundingAdjustment: 0,
		};
	}

	const exact = merged.map((line) => mul(money, div(line.hours, total)));
	const floors = exact.map((share) =>
		share.toDecimalPlaces(2, Decimal.ROUND_DOWN)
	);
	const floorSum = floors.reduce<Decimal>(
		(sum, share) => add(sum, share),
		R(0)
	);
	const leftoverCents = money
		.minus(floorSum)
		.times(100)
		.toDecimalPlaces(0, Decimal.ROUND_DOWN)
		.toNumber();

	const order = merged
		.map((line, index) => ({
			index,
			remainder: exact[index].minus(floors[index]),
			hours: R(line.hours),
		}))
		.sort(
			(a, b) =>
				b.remainder.comparedTo(a.remainder) ||
				b.hours.comparedTo(a.hours) ||
				a.index - b.index
		);

	const applied = floors.map(() => R(0));
	for (let cent = 0; cent < leftoverCents; cent++) {
		const target = order[cent % order.length].index;
		applied[target] = add(applied[target], 0.01);
	}

	let roundingAdjustment = R(0);
	const shares: PayrollProjectShare[] = merged.map((line, index) => {
		roundingAdjustment = add(roundingAdjustment, applied[index]);
		return {
			project_id: line.project_id,
			project_code: line.project_code ?? null,
			project_name: line.project_name ?? null,
			client_name: line.client_name ?? null,
			hours: round2(line.hours),
			amount: round2(add(floors[index], applied[index])),
			rounding_adjustment: round2(applied[index]),
			basis: line.project_id === null ? 'no_project' : 'project',
		};
	});

	return { shares, roundingAdjustment: round2(roundingAdjustment) };
}

/* ── database reads ────────────────────────────────────────────────── */

type DbRow = Record<string, unknown>;

function num(row: DbRow, key: string): number | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	const parsed = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function str(row: DbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined) return null;
	return typeof value === 'string' ? value : String(value);
}

interface SlipRow {
	id: number;
	employeeId: number;
	employerCost: number;
}

interface FrozenAllocation {
	id: number;
	allocationUid: string;
	slipId: number;
	employeeId: number;
	employeeCode: string;
	employeeName: string;
	payStream: 'payroll' | 'contract';
	version: number;
	kind: 'finalization' | 'reconstruction' | 'revision';
	recordedEmployerCost: number;
	totalLoggedHours: number;
	projectHours: number;
	noProjectHours: number;
	roundingAdjustment: number;
	shares: PayrollProjectShare[];
}

interface MonthHours {
	byEmployee: Map<number, PayrollHourLine[]>;
}

/** The payroll calculator's month working-day figures the estimate reads. */
interface MonthWorkingDays {
	workingDays: number;
}

/** The pay stream the shared roster resolved for the month. */
function payStreamOf(
	salaryType: string | null | undefined
): 'payroll' | 'contract' {
	return String(salaryType ?? 'monthly').toLowerCase() === 'contract'
		? 'contract'
		: 'payroll';
}

async function loadSlips(
	db: SqlConnection,
	monthDay: string
): Promise<SlipRow[]> {
	const [rows] = await db.execute(
		`SELECT id, employee_id, employer_cost FROM payroll_slips WHERE month = ?`,
		[monthDay]
	);
	return (rows as DbRow[]).map((row) => ({
		id: Number(num(row, 'id') ?? 0),
		employeeId: Number(num(row, 'employee_id') ?? 0),
		employerCost: Number(num(row, 'employer_cost') ?? 0),
	}));
}

/** The month's latest Payroll Run status, or null when none exists. */
export async function loadRunStatus(
	db: SqlConnection,
	monthDay: string
): Promise<string | null> {
	const [year, month] = monthDay.split('-').map(Number);
	const [rows] = await db.execute(
		`SELECT status FROM payroll_runs
      WHERE year = ? AND month = ?
      ORDER BY run_number DESC LIMIT 1`,
		[year, month]
	);
	const row = (rows as DbRow[])[0];
	return row ? str(row, 'status') : null;
}

async function loadFrozenAllocations(
	db: SqlConnection,
	monthDay: string
): Promise<FrozenAllocation[]> {
	const [rows] = await db.execute(
		`SELECT a.id, a.allocation_uid, a.payroll_slip_id, a.employee_id,
            a.employee_code, a.employee_name, a.pay_stream, a.version, a.kind,
            a.recorded_employer_cost, a.total_logged_hours, a.project_hours,
            a.no_project_hours, a.rounding_adjustment
       FROM payroll_employee_allocations a
      WHERE a.month = ?
        AND a.version = (
          SELECT MAX(a2.version) FROM payroll_employee_allocations a2
           WHERE a2.payroll_slip_id = a.payroll_slip_id
        )`,
		[monthDay]
	);
	const allocations = (rows as DbRow[]).map((row) => ({
		id: Number(num(row, 'id') ?? 0),
		allocationUid: str(row, 'allocation_uid') ?? '',
		slipId: Number(num(row, 'payroll_slip_id') ?? 0),
		employeeId: Number(num(row, 'employee_id') ?? 0),
		employeeCode: str(row, 'employee_code') ?? '',
		employeeName: str(row, 'employee_name') ?? '',
		payStream: (str(row, 'pay_stream') ?? 'payroll') as 'payroll' | 'contract',
		version: Number(num(row, 'version') ?? 1),
		kind: (str(row, 'kind') ?? 'finalization') as
			| 'finalization'
			| 'reconstruction'
			| 'revision',
		recordedEmployerCost: Number(num(row, 'recorded_employer_cost') ?? 0),
		totalLoggedHours: Number(num(row, 'total_logged_hours') ?? 0),
		projectHours: Number(num(row, 'project_hours') ?? 0),
		noProjectHours: Number(num(row, 'no_project_hours') ?? 0),
		roundingAdjustment: Number(num(row, 'rounding_adjustment') ?? 0),
		shares: [] as PayrollProjectShare[],
	}));
	if (allocations.length === 0) return allocations;

	const byId = new Map(allocations.map((entry) => [entry.id, entry]));
	const [shareRows] = await db.execute(
		`SELECT s.allocation_id, s.project_id, s.project_code, s.project_name,
            s.client_name, s.hours, s.amount, s.rounding_adjustment, s.basis
       FROM payroll_employee_allocation_shares s
       JOIN payroll_employee_allocations a ON a.id = s.allocation_id
      WHERE a.month = ?
        AND a.version = (
          SELECT MAX(a2.version) FROM payroll_employee_allocations a2
           WHERE a2.payroll_slip_id = a.payroll_slip_id
        )
      ORDER BY s.id`,
		[monthDay]
	);
	for (const row of shareRows as DbRow[]) {
		const allocation = byId.get(Number(num(row, 'allocation_id') ?? 0));
		if (!allocation) continue;
		allocation.shares.push({
			project_id: num(row, 'project_id'),
			project_code: str(row, 'project_code'),
			project_name: str(row, 'project_name'),
			client_name: str(row, 'client_name'),
			hours: Number(num(row, 'hours') ?? 0),
			amount: Number(num(row, 'amount') ?? 0),
			rounding_adjustment: Number(num(row, 'rounding_adjustment') ?? 0),
			basis: (str(row, 'basis') ?? 'project') as PayrollProjectShare['basis'],
		});
	}
	return allocations;
}

/**
 * Every Logged Hour of the month, per Employee and Project. Reads the effective
 * `daily_entries` projection (legacy records plus Work Period attribution) and
 * uses the same canonical parser and employee-resolution rule as the payroll
 * calculator's batch reader, so the allocation denominator cannot drift from
 * the hours the slip was priced at. A Project that no longer exists is not a
 * reliable destination: its hours stay in the denominator as No project.
 */
async function loadMonthHours(
	db: SqlConnection,
	monthDay: string
): Promise<MonthHours> {
	const monthPrefix = monthDay.slice(0, 7);
	const [assignmentRows] = await db.execute(
		`SELECT uaa.employee_id, uaa.project_id, uaa.daily_entries,
            u.employee_id AS user_employee_id,
            p.project_code, COALESCE(p.project_title, p.name) AS project_name,
            p.client_name
       FROM logged_activity_assignments uaa
       LEFT JOIN users u ON u.id = uaa.user_id AND u.isDelete = 0
       LEFT JOIN projects p ON p.project_id = uaa.project_id AND p.isDelete = 0
      WHERE uaa.status <> 'Cancelled'
        AND uaa.daily_entries IS NOT NULL AND uaa.daily_entries NOT IN ('', '[]')`
	);

	const byEmployee = new Map<number, Map<string, PayrollHourLine>>();
	for (const row of assignmentRows as DbRow[]) {
		const employeeId = resolveLoggedHoursEmployeeId(
			row as unknown as AssignmentResolutionRow
		);
		if (!employeeId) continue;
		const hours = sumLoggedHoursForMonth([row.daily_entries], monthPrefix);
		if (hours <= 0) continue;
		const projectCode = str(row, 'project_code');
		const projectName = str(row, 'project_name');
		const rawProjectId = num(row, 'project_id');
		// A project id without a live Project row is not a reliable destination.
		const projectId =
			rawProjectId !== null && (projectCode || projectName)
				? rawProjectId
				: null;
		const key = projectId === null ? 'no-project' : String(projectId);
		const destinations = byEmployee.get(employeeId) ?? new Map();
		const existing = destinations.get(key);
		if (existing) {
			existing.hours = round2(add(existing.hours, hours));
		} else {
			destinations.set(key, {
				project_id: projectId,
				project_code: projectId === null ? null : projectCode,
				project_name: projectId === null ? null : projectName,
				client_name: projectId === null ? null : str(row, 'client_name'),
				hours: round2(hours),
			});
		}
		byEmployee.set(employeeId, destinations);
	}

	const result: MonthHours = { byEmployee: new Map() };
	for (const [employeeId, destinations] of byEmployee) {
		result.byEmployee.set(
			employeeId,
			[...destinations.values()].sort((a, b) => {
				if (a.project_id === b.project_id) return 0;
				if (a.project_id === null) return 1;
				if (b.project_id === null) return -1;
				return a.project_id - b.project_id;
			})
		);
	}
	return result;
}

/* ── reconstruction basis (#308) ───────────────────────────────────── */

/** One Payroll Slip's reconstruction basis: identity, hours, and run lock. */
export interface AllocationBasis {
	slip: {
		id: number;
		employeeId: number;
		/** The slip's recorded employer cost — the one amount allocated. */
		employerCost: number;
		/** The slip's month as `YYYY-MM-01`. */
		monthDay: string;
	};
	runStatus: string | null;
	employeeCode: string;
	employeeName: string;
	/**
	 * The Salary Profile stream observed now (reconstructed metadata from the
	 * repaired canonical-first selection) — never used for pricing.
	 */
	payStream: 'payroll' | 'contract';
	/** The same eligible monthly Logged Hours the freeze allocates from. */
	hours: PayrollHourLine[];
}

/**
 * The reconstruction basis for one Payroll Slip (#308): the recorded employer
 * cost, the snapshotted identity, the run lock, and the canonical month hours.
 * Uses exactly the helpers the freeze uses, so a reconstruction cannot derive
 * a different denominator or a second pricing rule.
 */
export async function loadAllocationBasis(
	db: SqlConnection,
	slipId: number
): Promise<AllocationBasis | null> {
	const [slipRows] = await db.execute(
		`SELECT id, employee_id, employer_cost, month
       FROM payroll_slips WHERE id = ?`,
		[slipId]
	);
	const row = (slipRows as DbRow[])[0];
	if (!row) return null;
	const employeeId = Number(num(row, 'employee_id') ?? 0);
	const monthDay = (str(row, 'month') ?? '').slice(0, 10);
	const employerCost = Number(num(row, 'employer_cost') ?? 0);

	const [liveRoster, frozenRoster, hours, runStatus] = await Promise.all([
		monthDay ? loadPayrollRunRoster(db, monthDay) : Promise.resolve(null),
		monthDay
			? loadFrozenPayrollRunRoster(db, monthDay)
			: Promise.resolve<FrozenPayrollRunRoster | null>(null),
		monthDay
			? loadMonthHours(db, monthDay)
			: Promise.resolve<MonthHours>({ byEmployee: new Map() }),
		monthDay
			? loadRunStatus(db, monthDay)
			: Promise.resolve<string | null>(null),
	]);
	const savedMember =
		frozenRoster?.members.find((member) => member.employee_id === employeeId) ??
		null;
	const liveMember =
		liveRoster?.members.find((member) => member.employee_id === employeeId) ??
		null;
	const identityMember = savedMember ?? liveMember;
	const payStream: AllocationBasis['payStream'] = savedMember
		? payStreamOf(savedMember.salary_type)
		: liveMember
			? payStreamOf(liveMember.salary_type)
			: 'payroll';
	return {
		slip: {
			id: Number(num(row, 'id') ?? 0),
			employeeId,
			employerCost: round2(employerCost),
			monthDay,
		},
		runStatus,
		employeeCode: identityMember?.employee_code ?? `#${employeeId}`,
		employeeName: identityMember?.name ?? `Employee #${employeeId}`,
		payStream,
		hours: (hours.byEmployee.get(employeeId) ?? []).map((line) => ({
			...line,
		})),
	};
}

/* ── reconstruction summary seam (#308) ────────────────────────────── */

/**
 * Reads the month's latest reconstruction proposals, keyed by
 * `payroll_slips.id`. Registered by the barrel with the reconstruction module
 * so this interpretation stays free of a module cycle; without a registration
 * the month simply carries no reconstruction state.
 */
export type ReconstructionSummaryReader = (
	db: SqlConnection,
	monthDay: string
) => Promise<Map<number, PayrollReconstructionSummary>>;

let reconstructionSummaryReader: ReconstructionSummaryReader | null = null;

export function registerReconstructionSummaryReader(
	reader: ReconstructionSummaryReader
): void {
	reconstructionSummaryReader = reader;
}

/* ── salary availability of the month's cost rows ──────────────────── */

/**
 * How a row's salary evidence stands. `recorded` is frozen cost, where the
 * live Salary Profile is never consulted; `not_consulted` is a locked month
 * priced from other evidence; the remaining states are the draft estimate's
 * explicit salary outcomes, never a silent zero.
 */
export type PayrollSalaryAvailability =
	| 'recorded'
	| 'not_consulted'
	| 'available'
	| 'missing'
	| 'ambiguous'
	| 'ctc_missing'
	| 'ctc_invalid'
	| 'unavailable';

/** The salary evidence behind one employee-month cost row. */
export interface PayrollSalaryEvidence {
	availability: PayrollSalaryAvailability;
	/** The shared roster's salary readiness issue, if any. */
	issue: PayrollRunSalaryIssue | null;
	/** The selected agreement's identity, when one was selected. */
	profile_id: number | null;
	profile_source: PayrollRunProfileSource | null;
	salary_type: string | null;
	/** Which field supplied the CTC; `none` when unresolved. */
	ctc_source: SalaryCtcSource;
	/** Sorted covering agreement ids behind an ambiguity; empty otherwise. */
	conflict_ids: number[];
	/** True only when the amount comes from a legacy gross field, not agreed CTC. */
	legacy_fallback: boolean;
}

/** One employee-month cost row with its salary evidence. */
export interface PayrollEmployeeCostRow extends PayrollEmployeeCost {
	salary: PayrollSalaryEvidence;
}

/** The salary population behind the month's rows, for partial-total disclosure. */
export interface PayrollSalarySummary {
	available_count: number;
	missing_count: number;
	ambiguous_count: number;
	ctc_missing_count: number;
	ctc_invalid_count: number;
	unavailable_count: number;
	legacy_fallback_count: number;
	/** Rows whose cost is frozen/recorded, so live salary was not consulted. */
	recorded_count: number;
	/** Locked rows priced from other evidence, without a live salary read. */
	not_consulted_count: number;
	/**
	 * Every row whose cost depends on live salary has resolved salary terms.
	 * Totals stay partial when this is false, even though they exclude the gaps.
	 */
	complete: boolean;
}

export interface PayrollMonthInterpretation {
	month: string;
	monthLabel: string;
	currency: string;
	totals: PayrollExpenditure;
	employees: PayrollEmployeeCostRow[];
	/** How much of the salary population is priced, and why the rest is not. */
	salary: PayrollSalarySummary;
	coverage: CoverageNotice[];
	/** The membership evidence behind the rows. */
	roster: PayrollRosterState;
}

const SALARY_AVAILABILITY_ORDER: PayrollSalaryAvailability[] = [
	'recorded',
	'not_consulted',
	'available',
	'missing',
	'ambiguous',
	'ctc_missing',
	'ctc_invalid',
	'unavailable',
];

function emptySalaryEvidence(
	availability: PayrollSalaryAvailability
): PayrollSalaryEvidence {
	return {
		availability,
		issue: null,
		profile_id: null,
		profile_source: null,
		salary_type: null,
		ctc_source: 'none',
		conflict_ids: [],
		legacy_fallback: false,
	};
}

/** Map one live roster member's selection to its disclosed salary evidence. */
function draftSalaryEvidence(
	member: PayrollRunMember | null
): PayrollSalaryEvidence {
	if (member === null) return emptySalaryEvidence('unavailable');
	const selected: PayrollSalaryAvailability =
		member.salary_issue === 'salary_profile_missing'
			? 'missing'
			: member.salary_issue === 'salary_profile_ambiguous'
				? 'ambiguous'
				: member.salary_issue === 'salary_ctc_missing'
					? 'ctc_missing'
					: member.salary_issue === 'salary_ctc_invalid'
						? 'ctc_invalid'
						: member.salary_issue === 'salary_agreed_amount_missing'
							? 'unavailable'
							: 'available';
	// A roster row that claims availability without selected terms is not
	// priceable; disclose the gap instead of deriving an estimate from null.
	const availability: PayrollSalaryAvailability =
		selected === 'available' && member.salary_profile === null
			? 'unavailable'
			: selected;
	return {
		availability,
		issue: member.salary_issue,
		profile_id: member.profile_id,
		profile_source: member.profile_source,
		salary_type: member.salary_type,
		ctc_source: member.salary_ctc_source,
		conflict_ids: [...member.salary_conflict_ids],
		legacy_fallback:
			member.salary_ctc_source === 'gross_salary' ||
			member.salary_ctc_source === 'gross',
	};
}

/**
 * Salary evidence for an activated (#501) draft candidate: priced by a
 * reviewed Payroll Agreement, never by a legacy Salary Profile, so no legacy
 * CTC is substituted and the draft estimate stays unknown until a Payroll
 * Slip is recorded for the month.
 */
function agreementSalaryEvidence(
	candidate: PayrollGenerationCandidate
): PayrollSalaryEvidence {
	return {
		availability: 'unavailable',
		issue: null,
		profile_id: null,
		profile_source: 'payroll_agreements',
		salary_type: candidate.salaryType,
		ctc_source: 'none',
		conflict_ids: [],
		legacy_fallback: false,
	};
}

function salarySummaryOf(
	rows: readonly PayrollEmployeeCostRow[]
): PayrollSalarySummary {
	const counts = new Map<PayrollSalaryAvailability, number>(
		SALARY_AVAILABILITY_ORDER.map(
			(availability): [PayrollSalaryAvailability, number] => [availability, 0]
		)
	);
	let legacyFallbackCount = 0;
	for (const row of rows) {
		counts.set(
			row.salary.availability,
			(counts.get(row.salary.availability) ?? 0) + 1
		);
		if (row.salary.legacy_fallback) legacyFallbackCount++;
	}
	const count = (availability: PayrollSalaryAvailability) =>
		counts.get(availability) ?? 0;
	return {
		available_count: count('available'),
		missing_count: count('missing'),
		ambiguous_count: count('ambiguous'),
		ctc_missing_count: count('ctc_missing'),
		ctc_invalid_count: count('ctc_invalid'),
		unavailable_count: count('unavailable'),
		legacy_fallback_count: legacyFallbackCount,
		recorded_count: count('recorded'),
		not_consulted_count: count('not_consulted'),
		complete:
			count('missing') +
				count('ambiguous') +
				count('ctc_missing') +
				count('ctc_invalid') +
				count('unavailable') ===
			0,
	};
}

function monthLabelOf(month: string): string {
	const names = [
		'January',
		'February',
		'March',
		'April',
		'May',
		'June',
		'July',
		'August',
		'September',
		'October',
		'November',
		'December',
	];
	const [year, monthNumber] = month.split('-').map(Number);
	if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12)
		return month;
	return `${names[monthNumber - 1]} ${year}`;
}

/** A locked run (`finalized`/`paid`) is what makes an allocation applicable. */
export function isLockedStatus(status: string | null): boolean {
	return status === 'finalized' || status === 'paid';
}

/**
 * The month's employee-cost interpretation: recorded allocations where they
 * are frozen and applicable, payroll-based estimates otherwise, and every gap
 * disclosed. Reads through the caller's connection.
 */
export async function loadPayrollMonth(
	db: SqlConnection,
	month: string
): Promise<PayrollMonthInterpretation> {
	const monthDay = `${month}-01`;
	const summaryReader = reconstructionSummaryReader;
	const [
		liveRoster,
		frozenRoster,
		slips,
		runStatus,
		allocations,
		hours,
		reconstructions,
	] = await Promise.all([
		loadPayrollRunRoster(db, month),
		loadFrozenPayrollRunRoster(db, month),
		loadSlips(db, monthDay),
		loadRunStatus(db, monthDay),
		loadFrozenAllocations(db, monthDay),
		loadMonthHours(db, monthDay),
		summaryReader
			? summaryReader(db, monthDay)
			: Promise.resolve(new Map<number, PayrollReconstructionSummary>()),
	]);

	const locked = isLockedStatus(runStatus);
	const basis: PayrollRosterState['basis'] = !locked
		? 'draft'
		: frozenRoster
			? 'saved'
			: 'unavailable';

	// Estimates are a draft-only statement. A locked month is never re-priced
	// from today's Salary Profile: its saved roster, slips, and frozen
	// allocations are the evidence.
	let workingDays: MonthWorkingDays | null = null;
	let schedule: EffectivePayrollSchedule | null = null;
	if (basis === 'draft') {
		[workingDays, schedule] = await Promise.all([
			getWorkingDaysForMonth(month, db),
			getEffectivePayrollSchedule(monthDay, db),
		]);
	}

	// Activated (#501) draft months report the generation candidate population
	// (legacy roster plus reviewed-agreement-only employees), read without
	// locks — the same population Finalize gates on. Locked months never
	// consult activation: the saved/legacy evidence above stands untouched.
	// Blocked activation fails closed instead of silently reporting the legacy
	// population for an activated period.
	const agreementCandidates = new Map<number, PayrollGenerationCandidate>();
	let activatedDraft = false;
	if (basis === 'draft') {
		const generationDb = db as unknown as PoolConnection;
		const activation = await resolvePayrollGenerationActivation(
			generationDb,
			monthDay
		);
		if (activation.kind === 'blocked') {
			throw Object.assign(new Error(activation.message), {
				code: activation.code,
				status: 409,
			});
		}
		if (activation.kind === 'found') {
			activatedDraft = true;
			const [yearText, monthText] = monthDay.split('-');
			const lastDay = new Date(
				Date.UTC(Number(yearText), Number(monthText), 0)
			).getUTCDate();
			const candidates = await discoverPayrollGenerationCandidates(
				generationDb,
				{
					month: monthDay,
					start: monthDay,
					end: `${monthDay.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`,
					scopeIds: null,
					lock: false,
				}
			);
			for (const candidate of candidates) {
				agreementCandidates.set(candidate.employeeId, candidate);
			}
		}
	}

	const slipByEmployee = new Map(slips.map((slip) => [slip.employeeId, slip]));
	const allocationBySlip = new Map(
		allocations.map((allocation) => [allocation.slipId, allocation])
	);
	const liveById = new Map(
		liveRoster.members.map((member) => [member.employee_id, member])
	);
	const savedById = new Map(
		(frozenRoster?.members ?? []).map((member) => [member.employee_id, member])
	);
	const savedMemberIds = basis === 'saved' ? new Set(savedById.keys()) : null;

	const population = new Set<number>();

	if (basis === 'draft') {
		for (const member of liveRoster.members) {
			const hasEvidence =
				member.salary_profile !== null ||
				slipByEmployee.has(member.employee_id) ||
				(hours.byEmployee.get(member.employee_id)?.length ?? 0) > 0;
			// A Payroll/Contract person with no agreement and no month evidence
			// belongs to the readiness gate, not to the cost rows.
			if (hasEvidence) population.add(member.employee_id);
		}
		// Agreement-only candidates (#501) belong to the draft rows even before
		// a slip or Logged Hours exists: generation would price them, so the
		// report must not drop them for lacking a legacy Salary Profile.
		for (const candidate of agreementCandidates.values()) {
			population.add(candidate.employeeId);
		}
	} else {
		// Locked membership is the saved set (when it exists) plus the actual
		// slips and allocations. A legacy run without a snapshot keeps only
		// that real evidence; today's employee list is never promoted into it.
		for (const member of frozenRoster?.members ?? [])
			population.add(member.employee_id);
		for (const allocation of allocations) population.add(allocation.employeeId);
	}
	for (const slip of slips) population.add(slip.employeeId);
	for (const employeeId of hours.byEmployee.keys()) population.add(employeeId);

	const rows: PayrollEmployeeCostRow[] = [];
	for (const employeeId of [...population].sort((a, b) => a - b)) {
		const slip = slipByEmployee.get(employeeId) ?? null;
		const allocation = slip ? (allocationBySlip.get(slip.id) ?? null) : null;
		const savedMember =
			basis === 'saved' ? (savedById.get(employeeId) ?? null) : null;
		const liveMember = liveById.get(employeeId) ?? null;
		const agreementCandidate = agreementCandidates.get(employeeId) ?? null;
		const inSaved = basis === 'saved' ? savedMember !== null : null;
		// A saved member's dates were validated at Finalize. Everyone else is
		// described by the roster evidence available now, for review disclosure.
		const employmentIssue: PayrollEmploymentIssue | null =
			savedMember === null
				? (liveMember?.issue ??
					(agreementCandidate?.employmentIssue as PayrollEmploymentIssue | null) ??
					null)
				: null;
		const destinations = hours.byEmployee.get(employeeId) ?? [];
		const hourLines = destinations.map((line) => ({ ...line }));
		const loggedHours = round2(
			destinations.reduce((sum, line) => add(sum, line.hours), R(0))
		);
		const projectHours = round2(
			destinations
				.filter((line) => line.project_id !== null)
				.reduce((sum, line) => add(sum, line.hours), R(0))
		);
		const noProjectHours = round2(loggedHours - projectHours);

		const recorded =
			slip !== null && allocation !== null && locked ? allocation : null;
		// A recorded month is frozen cost: today's agreements are never read.
		// A locked month without a recorded allocation is unknown for its own
		// stated reason, not re-priced from live salary.
		const salary =
			recorded !== null
				? emptySalaryEvidence('recorded')
				: basis === 'draft'
					? agreementCandidate !== null
						? agreementSalaryEvidence(agreementCandidate)
						: draftSalaryEvidence(liveMember)
					: emptySalaryEvidence('not_consulted');
		// An employment-date issue blocks pricing until it is reviewed; the
		// row stays visible with its evidence instead of disappearing. A salary
		// gap or invalid CTC is already unavailable and never priced.
		const profile =
			basis === 'draft' &&
			!activatedDraft &&
			employmentIssue === null &&
			salary.availability === 'available'
				? (liveMember?.salary_profile ?? null)
				: null;
		const payStream: PayrollEmployeeCost['pay_stream'] = recorded
			? recorded.payStream
			: savedMember
				? payStreamOf(savedMember.salary_type)
				: agreementCandidate?.salaryType
					? payStreamOf(agreementCandidate.salaryType)
					: basis === 'draft' && liveMember?.salary_type
						? payStreamOf(liveMember.salary_type)
						: 'unknown';

		let estimatedAmount: number | null = null;
		if (!recorded && profile !== null && workingDays && schedule) {
			try {
				const estimate = calculatePayroll({
					employeeId,
					month: monthDay,
					salaryProfile: profile,
					payrollSchedule: schedule,
					attendance: {
						standardWorkingDays: workingDays.workingDays,
						loggedHours,
					},
					includeBonus: true,
				}) as { employer_cost?: number } | null;
				estimatedAmount =
					estimate && Number.isFinite(Number(estimate.employer_cost))
						? Number(estimate.employer_cost)
						: null;
			} catch {
				estimatedAmount = null;
			}
		}

		const missingSlip =
			slip === null &&
			runStatus !== null &&
			(basis === 'saved'
				? savedMember !== null
				: basis === 'draft' &&
					(salary.availability === 'available' ||
						(agreementCandidate !== null && employmentIssue === null)));
		// Salary-unavailable pricing is a draft statement: a locked row is never
		// priced from a live profile, so it is unknown for its own stated reason
		// (outside roster, missing allocation, or legacy roster). Missing,
		// ambiguous, absent and invalid salary all stay unknown, never zero.
		const missingPricing =
			!recorded &&
			basis === 'draft' &&
			salary.availability !== 'available' &&
			(slip !== null || loggedHours > 0);
		const allocationMissing = slip !== null && locked && allocation === null;
		const workedOutsideFinalizedRun =
			basis === 'saved' &&
			savedMember === null &&
			slip === null &&
			allocation === null &&
			loggedHours > 0;
		const identityMember =
			savedMember ??
			liveMember ??
			(agreementCandidate
				? {
						employee_code: agreementCandidate.employeeCode,
						name: agreementCandidate.name,
					}
				: null);
		const employeeCode =
			recorded?.employeeCode ??
			identityMember?.employee_code ??
			`#${employeeId}`;
		const employeeName =
			recorded?.employeeName ??
			identityMember?.name ??
			`Employee #${employeeId}`;
		// The slip's latest reconstruction proposal: pending and rejected
		// proposals stay beside the row as proposals; an approved one attaches
		// only while its freeze is the current recorded allocation.
		const summary = slip ? (reconstructions.get(slip.id) ?? null) : null;
		const reconstruction =
			summary === null
				? null
				: summary.status === 'approved'
					? recorded?.kind === 'reconstruction'
						? summary
						: null
					: summary;

		let shares: PayrollProjectShare[];
		if (recorded) {
			shares = recorded.shares;
		} else if (estimatedAmount !== null) {
			shares = allocateEmployerCost(estimatedAmount, hourLines).shares;
		} else if (loggedHours > 0) {
			// Hours stay visible while cost is unknown, never stated as zero.
			shares = allocateEmployerCost(0, hourLines).shares;
		} else {
			shares = [];
		}
		// A recorded Employee's hours are the frozen allocation's hours: a later
		// timesheet edit must not change the hours shown beside frozen cost.
		const shownHours: PayrollHourLine[] = recorded
			? recorded.shares
					.filter((share) => share.basis !== 'no_logged_hours')
					.map((share) => ({
						project_id: share.project_id,
						project_code: share.project_code,
						project_name: share.project_name,
						client_name: share.client_name,
						hours: share.hours,
					}))
			: hourLines;

		const status: PayrollEmployeeCost['status'] = recorded
			? recorded.recordedEmployerCost === 0
				? 'known_zero'
				: 'recorded'
			: estimatedAmount !== null
				? 'estimated'
				: 'unknown';

		rows.push({
			employee_id: employeeId,
			employee_code: employeeCode,
			employee_name: employeeName,
			pay_stream: payStream,
			status,
			recorded_amount: recorded ? recorded.recordedEmployerCost : null,
			estimated_amount: recorded ? null : estimatedAmount,
			slip_amount: slip ? round2(slip.employerCost) : null,
			in_saved_roster: inSaved,
			worked_outside_finalized_run: workedOutsideFinalizedRun,
			employment_issue: employmentIssue,
			salary,
			logged_hours: recorded ? recorded.totalLoggedHours : loggedHours,
			project_hours: recorded ? recorded.projectHours : projectHours,
			no_project_hours: recorded ? recorded.noProjectHours : noProjectHours,
			no_logged_hours: recorded
				? recorded.totalLoggedHours === 0
				: loggedHours === 0,
			missing_slip: missingSlip,
			missing_pricing: missingPricing,
			allocation_missing: allocationMissing,
			source: {
				payroll_slip_id: slip?.id ?? null,
				allocation_id: recorded?.id ?? null,
				allocation_version: recorded?.version ?? null,
				allocation_kind: recorded?.kind ?? null,
				month,
			},
			shares,
			hours_by_project: shownHours,
			reconstruction,
		});
	}

	const notInSavedRoster =
		basis === 'saved' && savedMemberIds
			? liveRoster.members.filter(
					(member) =>
						!savedMemberIds.has(member.employee_id) &&
						member.salary_profile !== null &&
						!slipByEmployee.has(member.employee_id) &&
						(hours.byEmployee.get(member.employee_id)?.length ?? 0) === 0
				).length
			: 0;
	const roster: PayrollRosterState = {
		basis,
		member_count: frozenRoster?.members.length ?? null,
		not_in_saved_roster_count: notInSavedRoster,
		worked_outside_count: rows.filter((row) => row.worked_outside_finalized_run)
			.length,
	};

	const totals = summarizePayroll(rows);
	const coverage = payrollNotices(
		rows,
		totals,
		runStatus,
		allocations,
		slips,
		roster,
		monthLabelOf(month)
	);
	return {
		month,
		monthLabel: monthLabelOf(month),
		currency: PAYROLL_CURRENCY,
		totals,
		employees: rows,
		salary: salarySummaryOf(rows),
		coverage,
		roster,
	};
}

/** Month totals over the given rows — a filtered drilldown states its own. */
export function summarizePayroll(
	rows: readonly PayrollEmployeeCost[]
): PayrollExpenditure {
	let recordedTotal = R(0);
	let estimatedTotal = R(0);
	let allocated = R(0);
	let unallocated = R(0);
	let estimatedAllocated = R(0);
	let estimatedUnallocated = R(0);
	let hours = R(0);
	let projectHours = R(0);
	let noProjectHours = R(0);
	let rounding = R(0);
	let recordedCount = 0;
	let knownZeroCount = 0;
	let estimatedCount = 0;
	let missingSlip = 0;
	let missingPricing = 0;
	let allocationMissing = 0;
	let unpricedCount = 0;

	for (const row of rows) {
		if (row.recorded_amount !== null) {
			recordedTotal = add(recordedTotal, row.recorded_amount);
			if (row.recorded_amount === 0) knownZeroCount++;
			else recordedCount++;
			for (const share of row.shares) {
				rounding = add(rounding, share.rounding_adjustment);
				if (share.basis === 'project') allocated = add(allocated, share.amount);
				else unallocated = add(unallocated, share.amount);
			}
		} else if (row.estimated_amount !== null) {
			estimatedTotal = add(estimatedTotal, row.estimated_amount);
			estimatedCount++;
			for (const share of row.shares) {
				if (share.basis === 'project')
					estimatedAllocated = add(estimatedAllocated, share.amount);
				else estimatedUnallocated = add(estimatedUnallocated, share.amount);
			}
		} else {
			unpricedCount++;
		}
		hours = add(hours, row.logged_hours);
		projectHours = add(projectHours, row.project_hours);
		noProjectHours = add(noProjectHours, row.no_project_hours);
		if (row.missing_slip) missingSlip++;
		if (row.missing_pricing) missingPricing++;
		if (row.allocation_missing) allocationMissing++;
	}

	return {
		currency: PAYROLL_CURRENCY,
		recorded_total: round2(recordedTotal),
		estimated_total: round2(estimatedTotal),
		allocated_total: round2(allocated),
		unallocated_total: round2(unallocated),
		estimated_allocated_total: round2(estimatedAllocated),
		estimated_unallocated_total: round2(estimatedUnallocated),
		total_logged_hours: round2(hours),
		project_hours: round2(projectHours),
		no_project_hours: round2(noProjectHours),
		rounding_adjustment: round2(rounding),
		recorded_count: recordedCount,
		known_zero_count: knownZeroCount,
		estimated_count: estimatedCount,
		missing_slip_count: missingSlip,
		missing_pricing_count: missingPricing,
		allocation_missing_count: allocationMissing,
		unpriced_count: unpricedCount,
	};
}

/** The coverage the employee-cost section discloses, never silently. */
function payrollNotices(
	rows: readonly PayrollEmployeeCostRow[],
	totals: PayrollExpenditure,
	runStatus: string | null,
	allocations: readonly FrozenAllocation[],
	slips: readonly SlipRow[],
	roster: PayrollRosterState,
	monthLabel: string
): CoverageNotice[] {
	const notices: CoverageNotice[] = [];
	const locked = isLockedStatus(runStatus);
	const recordedRows = rows.filter((row) => row.recorded_amount !== null);
	const employmentIssueRows = rows.filter(
		(row) => row.employment_issue !== null
	);
	const workedOutsideRows = rows.filter(
		(row) => row.worked_outside_finalized_run
	);

	if (runStatus === null) {
		notices.push({
			code: 'payroll_not_generated',
			label: 'Payroll has not been generated for this month',
			detail:
				'No Payroll Run exists for the month, so employee cost is shown as a payroll-based estimate, not recorded cost.',
			severity: 'warning',
		});
	} else if (!locked && recordedRows.length === 0) {
		notices.push({
			code: 'payroll_not_finalized',
			label: 'Payroll not finalized for this month',
			detail:
				'The month’s Payroll Run is not finalized, so employee cost is an estimate; Payroll Finalize freezes the recorded allocation.',
			severity: 'warning',
		});
	}
	if (roster.basis === 'unavailable') {
		notices.push({
			code: 'payroll_roster_unavailable',
			label: 'Finalized roster unavailable for this legacy run',
			detail:
				'This finalized Payroll Run predates the saved validated roster, so its original membership cannot be verified. Only actual Payroll Slips, frozen allocations, and real Logged Hours are shown; people without a Payroll Slip are not priced from today’s Salary Profiles. Treat the original roster as unavailable, not as the current employee list.',
			severity: 'warning',
		});
	}
	if (workedOutsideRows.length > 0) {
		notices.push({
			code: 'payroll_work_outside_finalized_run',
			label: 'Worked in month — not included in finalized payroll',
			detail: `${workedOutsideRows.length} employee(s) have Logged Hours in ${monthLabel} but are not in the finalized run’s saved roster. Their hours and Projects stay visible; their cost is unknown, not zero, and is not priced from a current Salary Profile.`,
			severity: 'warning',
		});
	}
	if (roster.basis === 'saved' && roster.not_in_saved_roster_count > 0) {
		notices.push({
			code: 'payroll_outside_finalized_roster',
			label: 'Employees outside the finalized roster',
			detail: `${roster.not_in_saved_roster_count} employee(s) match today’s payroll eligibility but have no Payroll Slip or Logged Hours in this finalized month and are not in its saved roster. They are not included, and no historical cost is invented for them.`,
			severity: 'info',
		});
	}
	if (employmentIssueRows.length > 0) {
		notices.push({
			code: 'payroll_employment_issue',
			label: 'Employment dates need review',
			detail: `${employmentIssueRows.length} employee(s) have missing, invalid, or out-of-employment work dates for ${monthLabel}. Their cost is unknown until the payroll owner reviews the dates; Payroll Generate and Finalize name the affected people.`,
			severity: 'warning',
		});
	}
	if (totals.missing_slip_count > 0) {
		notices.push({
			code: 'payroll_slip_missing',
			label: 'Payroll Slips missing from the finalized roster',
			detail: locked
				? `${totals.missing_slip_count} employee(s) in the finalized run’s saved roster have no Payroll Slip. Their cost is unknown, not zero; no current Salary Profile is used to fill a finalized month. Ask the payroll owner to review this gap.`
				: `${totals.missing_slip_count} employee(s) have a Salary Profile covering the month but no Payroll Slip; their cost stays an estimate until Generate and Finalize.`,
			severity: 'warning',
		});
	}
	const salaryGapCount = (availability: PayrollSalaryAvailability) =>
		rows.filter((row) => row.salary.availability === availability).length;
	if (salaryGapCount('missing') > 0) {
		notices.push({
			code: 'payroll_pricing_missing',
			label: 'No Salary Profile covers this month',
			detail: `${salaryGapCount('missing')} employee(s) have no Salary Profile covering the month, so their cost is unknown, not zero; add the covering profile, then Generate and Finalize.`,
			severity: 'warning',
		});
	}
	if (salaryGapCount('ambiguous') > 0) {
		notices.push({
			code: 'payroll_salary_ambiguous',
			label: 'Several Salary Profiles cover this month',
			detail: `${salaryGapCount('ambiguous')} employee(s) have more than one Salary Profile covering the month, so no single agreement is chosen and their cost is unknown, not zero. Resolve the overlapping agreements, then Generate and Finalize.`,
			severity: 'warning',
		});
	}
	if (salaryGapCount('ctc_missing') > 0) {
		notices.push({
			code: 'payroll_salary_ctc_missing',
			label: 'Salary Profile has no monthly CTC',
			detail: `${salaryGapCount('ctc_missing')} employee(s) have a Salary Profile covering the month without an explicit monthly CTC, so their cost is unknown, not zero. Record the agreed CTC, then Generate and Finalize.`,
			severity: 'warning',
		});
	}
	if (salaryGapCount('ctc_invalid') > 0) {
		notices.push({
			code: 'payroll_salary_ctc_invalid',
			label: 'Salary Profile CTC is invalid',
			detail: `${salaryGapCount('ctc_invalid')} employee(s) have an invalid monthly CTC in the Salary Profile covering the month, so their cost is unknown, not zero and never repriced from a gross field. Correct the CTC, then Generate and Finalize.`,
			severity: 'warning',
		});
	}
	if (salaryGapCount('unavailable') > 0) {
		notices.push({
			code: 'payroll_salary_unavailable',
			label: 'Salary evidence unavailable for this month',
			detail: `${salaryGapCount('unavailable')} employee(s) have payroll evidence in the month but no current roster salary record, so their cost is unknown, not zero. Review the Employee’s record and salary agreement.`,
			severity: 'warning',
		});
	}
	if (totals.allocation_missing_count > 0) {
		notices.push({
			code: 'payroll_allocation_missing',
			label: 'Finalized Payroll Slips without a frozen allocation',
			detail: `${totals.allocation_missing_count} finalized Payroll Slip(s) have no saved Project allocation. Their recorded slip cost is stated on the employee row, but Project attribution is unknown and no current Salary Profile is used to price it. Propose a reviewed reconstruction to attribute the recorded cost; paid slips prevent reopening.`,
			severity: 'warning',
		});
	}
	if (
		locked &&
		slips.length > 0 &&
		allocations.length === 0 &&
		totals.allocation_missing_count === 0
	) {
		notices.push({
			code: 'payroll_allocation_missing',
			label: 'Finalized Payroll Slips without a frozen allocation',
			detail:
				'The month is finalized but no Payroll Slip has a saved Project allocation; recorded slip cost is preserved, while Project attribution stays unknown pending a reviewed reconstruction.',
			severity: 'warning',
		});
	}
	const reconstructedRows = rows.filter(
		(row) => row.reconstruction?.status === 'approved'
	);
	if (reconstructedRows.length > 0) {
		notices.push({
			code: 'payroll_reconstructed',
			label: 'Reviewed reconstructed Project allocations',
			detail: `${reconstructedRows.length} employee(s) carry reviewed reconstructed allocations built from recorded employer cost and available monthly timesheets; reconstruction time, reviewer, and evidence limitations are stated in the employee detail.`,
			severity: 'info',
		});
	}
	const pendingReconstruction = rows.filter(
		(row) => row.reconstruction?.status === 'pending'
	);
	if (pendingReconstruction.length > 0) {
		notices.push({
			code: 'payroll_reconstruction_pending',
			label: 'Reconstruction proposals awaiting review',
			detail: `${pendingReconstruction.length} reconstruction proposal(s) await review; they are not recorded cost until an authorized reviewer approves them.`,
			severity: 'info',
		});
	}
	const noHours = recordedRows.filter((row) => row.no_logged_hours);
	if (noHours.length > 0) {
		notices.push({
			code: 'payroll_no_logged_hours',
			label: 'Recorded cost without Logged Hours',
			detail: `${noHours.length} employee(s) have recorded employer cost but no Logged Hours this month; the whole amount stays Unallocated Employee Cost.`,
			severity: 'info',
		});
	}
	const noProject = recordedRows.filter((row) => row.no_project_hours > 0);
	if (noProject.length > 0) {
		notices.push({
			code: 'payroll_no_project_hours',
			label: 'Logged Hours without a Project',
			detail: `${noProject.length} employee(s) logged hours without a Project; those hours stay in the allocation denominator and their share remains Unallocated Employee Cost.`,
			severity: 'info',
		});
	}
	// A corrected attribution is disclosed like every other evidence state: the
	// report shows the selected version and the revision history stays readable
	// (#309).
	const revised = allocations.filter(
		(allocation) => allocation.kind === 'revision'
	);
	if (locked && revised.length > 0) {
		notices.push({
			code: 'payroll_allocation_revised',
			label: 'Project cost allocation revised',
			detail: `${revised.length} recorded allocation(s) were corrected through an explicit revision; the report shows the selected version and the full history remains available.`,
			severity: 'info',
		});
	}
	return notices;
}

/** The employee-cost drilldown, optionally narrowed to one Employee. */
export async function loadPayrollDrilldown(
	db: SqlConnection,
	month: string,
	employeeId: number | null
): Promise<{
	interpretation: PayrollMonthInterpretation;
	employees: PayrollEmployeeCostRow[];
	totals: PayrollExpenditure;
}> {
	const interpretation = await loadPayrollMonth(db, month);
	const employees =
		employeeId === null
			? interpretation.employees
			: interpretation.employees.filter(
					(row) => row.employee_id === employeeId
				);
	return {
		interpretation,
		employees,
		totals:
			employeeId === null ? interpretation.totals : summarizePayroll(employees),
	};
}

/**
 * Confirmed recorded employee cost per Project and currency, for the
 * previous-month comparison. Only applicable (locked-run) allocations count.
 */
export async function loadMonthAllocatedProjectCost(
	db: SqlConnection,
	month: string
): Promise<Map<number, Map<string, number | null>>> {
	const monthDay = `${month}-01`;
	const runStatus = await loadRunStatus(db, monthDay);
	if (!isLockedStatus(runStatus)) return new Map();
	const [rows] = await db.execute(
		`SELECT s.project_id, SUM(s.amount) AS amount
       FROM payroll_employee_allocation_shares s
       JOIN payroll_employee_allocations a ON a.id = s.allocation_id
      WHERE a.month = ?
        AND a.version = (
          SELECT MAX(a2.version) FROM payroll_employee_allocations a2
           WHERE a2.payroll_slip_id = a.payroll_slip_id
        )
        AND s.project_id IS NOT NULL
      GROUP BY s.project_id`,
		[monthDay]
	);
	const costs = new Map<number, Map<string, number | null>>();
	for (const row of rows as DbRow[]) {
		const projectId = num(row, 'project_id');
		if (projectId === null) continue;
		costs.set(
			projectId,
			new Map([[PAYROLL_CURRENCY, Number(num(row, 'amount') ?? 0)]])
		);
	}
	return costs;
}

/**
 * The same recorded cost of every month before `month`: the Cost to Date
 * base's employee-cost side. A frozen allocation exists only for a month
 * whose run was locked, so the allocation row is its own lock evidence.
 */
export async function loadAllocatedProjectCostBefore(
	db: SqlConnection,
	month: string
): Promise<Map<number, Map<string, number | null>>> {
	const [rows] = await db.execute(
		`SELECT s.project_id, SUM(s.amount) AS amount
       FROM payroll_employee_allocation_shares s
       JOIN payroll_employee_allocations a ON a.id = s.allocation_id
      WHERE a.month < ?
        AND a.version = (
          SELECT MAX(a2.version) FROM payroll_employee_allocations a2
           WHERE a2.payroll_slip_id = a.payroll_slip_id
        )
        AND s.project_id IS NOT NULL
      GROUP BY s.project_id`,
		[`${month}-01`]
	);
	const costs = new Map<number, Map<string, number | null>>();
	for (const row of rows as DbRow[]) {
		const projectId = num(row, 'project_id');
		if (projectId === null) continue;
		costs.set(
			projectId,
			new Map([[PAYROLL_CURRENCY, Number(num(row, 'amount') ?? 0)]])
		);
	}
	return costs;
}

/** Months that carry recorded employee cost, newest first. */
export async function loadPayrollAllocationMonths(
	db: SqlConnection
): Promise<string[]> {
	const [rows] = await db.execute(
		`SELECT DISTINCT DATE_FORMAT(month, '%Y-%m') AS month
       FROM payroll_employee_allocations`
	);
	return (rows as DbRow[])
		.map((row) => str(row, 'month'))
		.filter((month): month is string => !!month);
}

/* ── freeze at Payroll submission ──────────────────────────────────── */

export interface FreezeSummary {
	allocations: number;
	total: number;
}

/** One Payroll Slip's recorded employer cost, before its allocation is frozen. */
export interface AllocatableSlip {
	id: number;
	employeeId: number;
	employerCost: number;
}

/** One frozen allocation, as written for a single Payroll Slip. */
export interface SlipFreezeResult {
	allocation_uid: string;
	version: number;
	recorded_employer_cost: number;
	rounding_adjustment: number;
	shares: PayrollProjectShare[];
}

/**
 * The month sources a per-slip freeze reads: the live and frozen rosters and
 * every Logged Hour of the month.
 *
 * Loading them once is what lets per-slip submission freeze each Payroll Slip
 * in its own savepoint without re-reading the month for every slip. The month
 * wrapper and the per-slip caller therefore share one evaluation.
 */
export type AllocationFreezeMember = Pick<
	PayrollRunMember,
	'employee_id' | 'employee_code' | 'name' | 'salary_type'
>;

export interface AllocationFreezeSources {
	monthDay: string;
	actorId: number | null;
	liveById: Map<number, AllocationFreezeMember>;
	frozenById: Map<number, AllocationFreezeMember>;
	hours: MonthHours;
}

/** Read the rostered identity, stream, and Logged Hours a freeze needs. */
export async function loadAllocationFreezeSources(
	db: SqlConnection,
	monthDay: string,
	actorId: number | null,
	options: { liveRoster?: { members: readonly PayrollRunMember[] } } = {}
): Promise<AllocationFreezeSources> {
	const [liveRoster, frozenRoster, hours] = await Promise.all([
		options.liveRoster ?? loadPayrollRunRoster(db, monthDay),
		loadFrozenPayrollRunRoster(db, monthDay),
		loadMonthHours(db, monthDay),
	]);
	return {
		monthDay,
		actorId,
		liveById: new Map<number, AllocationFreezeMember>(
			liveRoster.members.map(
				(member): [number, AllocationFreezeMember] => [
					member.employee_id,
					member,
				]
			)
		),
		frozenById: new Map<number, AllocationFreezeMember>(
			(frozenRoster?.members ?? []).map(
				(member): [number, AllocationFreezeMember] => [
					member.employee_id,
					member,
				]
			)
		),
		hours,
	};
}

/**
 * Freeze one Payroll Slip's recorded employer cost, in the caller's
 * transaction or savepoint (#494).
 *
 * The version is per slip: a re-submission after an authorized reopen appends
 * the next version and the unique key refuses duplicates. A per-slip caller
 * uses the sources loaded once, so a failed slip's savepoint rollback leaves
 * the other slips' allocations untouched.
 */
export async function freezeSlipAllocation(
	db: SqlConnection,
	slip: AllocatableSlip,
	sources: AllocationFreezeSources
): Promise<SlipFreezeResult> {
	const { monthDay, actorId, liveById, frozenById, hours } = sources;
	const [existing] = await db.execute(
		`SELECT COALESCE(MAX(version), 0) AS version
       FROM payroll_employee_allocations
      WHERE payroll_slip_id = ?`,
		[slip.id]
	);
	const version =
		Number(num((existing as DbRow[])[0] ?? {}, 'version') ?? 0) + 1;
	// The saved snapshot is the immutable submission-time identity and stream;
	// the live roster is only the same-transaction fallback when the caller
	// freezes before (or without) saving a snapshot.
	const frozenMember = frozenById.get(slip.employeeId) ?? null;
	const liveMember = liveById.get(slip.employeeId) ?? null;
	const member = frozenMember ?? liveMember;
	const payStream = frozenMember
		? payStreamOf(frozenMember.salary_type)
		: liveMember
			? payStreamOf(liveMember.salary_type)
			: 'payroll';
	const employeeCode = member?.employee_code ?? `#${slip.employeeId}`;
	const employeeName = member?.name ?? `Employee #${slip.employeeId}`;
	const outcome = allocateEmployerCost(
		slip.employerCost,
		hours.byEmployee.get(slip.employeeId) ?? []
	);
	const projectHours = outcome.shares
		.filter((share) => share.basis === 'project')
		.reduce((sum, share) => add(sum, share.hours), R(0));
	const noProjectHours = outcome.shares
		.filter((share) => share.basis === 'no_project')
		.reduce((sum, share) => add(sum, share.hours), R(0));
	const allocationUid = `payroll-alloc-${slip.id}-v${version}`;

	const [inserted] = await db.execute(
		`INSERT INTO payroll_employee_allocations
       (allocation_uid, payroll_slip_id, month, employee_id, employee_code,
        employee_name, pay_stream, version, kind, recorded_employer_cost,
        currency, total_logged_hours, project_hours, no_project_hours,
        rounding_adjustment, frozen_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'finalization', ?, ?, ?, ?, ?, ?, ?)`,
		[
			allocationUid,
			slip.id,
			monthDay,
			slip.employeeId,
			employeeCode,
			employeeName,
			payStream,
			version,
			round2(slip.employerCost),
			PAYROLL_CURRENCY,
			outcome.shares
				.reduce((sum, share) => add(sum, share.hours), R(0))
				.toNumber(),
			projectHours.toNumber(),
			noProjectHours.toNumber(),
			outcome.roundingAdjustment,
			actorId,
		]
	);
	// mysql2's INSERT result carries the new id; this connection type erases it.
	const insertResult = inserted as { insertId?: number };
	const allocationId = Number(insertResult.insertId ?? 0);
	for (const share of outcome.shares) {
		await db.execute(
			`INSERT INTO payroll_employee_allocation_shares
         (allocation_id, project_id, project_code, project_name, client_name,
          hours, amount, rounding_adjustment, basis)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				allocationId,
				share.project_id,
				share.project_code,
				share.project_name,
				share.client_name,
				share.hours,
				share.amount,
				share.rounding_adjustment,
				share.basis,
			]
		);
	}
	await db.execute(
		`INSERT INTO payroll_allocation_events
       (allocation_uid, source_table, source_id, version, command, actor_user_id, snapshot)
     VALUES (?, 'payroll_slips', ?, ?, 'frozen', ?, ?)`,
		[
			allocationUid,
			slip.id,
			version,
			actorId,
			JSON.stringify({
				payroll_slip_id: slip.id,
				month: monthDay,
				employee_id: slip.employeeId,
				recorded_employer_cost: round2(slip.employerCost),
				rounding_adjustment: outcome.roundingAdjustment,
				shares: outcome.shares,
			}),
		]
	);
	return {
		allocation_uid: allocationUid,
		version,
		recorded_employer_cost: round2(slip.employerCost),
		rounding_adjustment: outcome.roundingAdjustment,
		shares: outcome.shares,
	};
}

/**
 * Freeze the month's recorded employer cost for every Payroll Slip, in the
 * caller's transaction. The month wrapper keeps the pre-#494 contract: every
 * slip gets the next allocation version and one `frozen` event.
 */
export async function freezeMonthAllocations(
	db: SqlConnection,
	monthDay: string,
	actorId: number | null
): Promise<FreezeSummary> {
	const slips = await loadSlips(db, monthDay);
	if (slips.length === 0) {
		return { allocations: 0, total: 0 };
	}
	const sources = await loadAllocationFreezeSources(db, monthDay, actorId);
	let total = R(0);
	for (const slip of slips) {
		await freezeSlipAllocation(db, slip, sources);
		total = add(total, slip.employerCost);
	}
	return { allocations: slips.length, total: round2(total) };
}
