/**
 * Draft Frappe Payroll Slip adjustment (ADR-0039, ADR-0040).
 *
 * A Frappe-priced slip in a draft Payroll Run may be reviewed before
 * submission: payroll can adjust one existing earning/deduction line by its
 * exact identity (component type + name + abbreviation) with a reason, or
 * recalculate the whole draft from current reviewed inputs. A draft edit
 * never touches the Timesheet, attendance source rows, or the Salary
 * Profile; it rewrites the slip's own stored component rows and money
 * columns atomically, under the Payroll Run lock, then the Employee lock,
 * then the slip row — the repository's lock order — with a mandatory
 * (`required: true`) payroll audit row in the same transaction.
 *
 * Repricing honesty rules:
 * - Statutory and income-tax lines are never edited directly, statistical
 *   lines and correction-sourced Additional Salary lines are refused, and
 *   a line excluded from totals is refused.
 * - Every adjustment reprices from the snapshot's ORIGINAL frozen pricing
 *   inputs (`pricingInput`, written by generation) through
 *   `priceFrappePayrollFromSnapshot`: overrides replace component row
 *   amounts before gross, India and income-tax calculation, so statutory
 *   and tax figures are recomputed from the edited rows — never forged,
 *   never carried stale. There is no fallback path: a snapshot without
 *   frozen inputs refuses `pricing_input_unavailable` and the caller is
 *   routed to recalculation.
 * - `recalculate` reprices from CURRENT reviewed inputs through the same
 *   generation loaders (`loadFrappePayrollInputs`,
 *   `prepareFrappeGeneration`), discarding prior manual adjustments; the
 *   audit row keeps their history.
 */

import { createHash } from 'node:crypto';

import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import {
	findPayrollRun,
	isRunLocked,
	payrollPeriod,
} from '@/app/api/payroll/_lib/payroll-run';
import { R } from '@/lib/money';
import { loadPayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	lockSalaryEmployees,
	type SalaryStoreDb,
} from '@/lib/salary-profile-store';
import { prepareFrappeGeneration } from './frappe-generation';
import { loadFrappePayrollInputs } from './frappe-input-store';
import {
	FrappePriceOverrideError,
	FrappeSnapshotPricingInputError,
	frappeSnapshotPricingInput,
	isFrappeStatutoryComponentName,
	priceFrappePayrollFromSnapshot,
	type FrappeComponentOverride,
	type FrappePricedSlip,
} from './frappe-price';

export { isFrappeStatutoryComponentName };
export type { FrappeComponentOverride };

export type FrappeDraftAdjustmentDb = SalaryStoreDb;

export type FrappeAdjustableComponentType = 'earning' | 'deduction';

/** The slip money/attendance columns an adjustment rewrites, as numbers. */
export interface FrappeSlipFigures {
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
	full_month_gross: number;
	standard_working_days: number;
	days_present: number;
	days_absent: number;
	days_leave: number;
	payable_days: number;
	lop_days: number;
	overtime_hours: number;
}

export interface RepricedFrappeSlip {
	figures: FrappeSlipFigures;
	snapshot: Record<string, unknown>;
}

/**
 * The repricing seam between this adapter and the pricing owner. The
 * default implementation below reprices provable cases from the stored
 * frozen inputs via `priceFrappePayrollFromSnapshot`.
 */
export interface FrappeDraftRepricingSeam {
	repriceWithOverrides(input: {
		snapshot: FrappeSlipSnapshotV1;
		slip: FrappeDraftSlipRow;
		override: FrappeComponentOverride;
		reason: string;
		actorId: number;
		now: Date;
	}): Promise<RepricedFrappeSlip> | RepricedFrappeSlip;
	repriceFromCurrentInputs(input: {
		db: FrappeDraftAdjustmentDb;
		slip: FrappeDraftSlipRow;
		month: string;
	}): Promise<RepricedFrappeSlip>;
}

export interface FrappeSnapshotComponentRow {
	name: string;
	abbreviation: string;
	amount: number;
	defaultAmount: number;
	excludeFromTotal: boolean;
	taxable: boolean;
	[key: string]: unknown;
}

export interface FrappeSnapshotAdjustment {
	action: 'adjust_component';
	component_type: FrappeAdjustableComponentType;
	component_name: string;
	component_abbreviation: string;
	previous_amount: number;
	new_amount: number;
	reason: string;
	adjusted_by: number;
	adjusted_at: string;
}

export interface FrappeSlipSnapshotV1 {
	version: 1;
	basis?: unknown;
	earnings: FrappeSnapshotComponentRow[];
	deductions: FrappeSnapshotComponentRow[];
	employerContributions: FrappeSnapshotComponentRow[];
	statutoryEvidence?: Record<string, unknown> | null;
	incomeTaxEvidence?: unknown;
	epfEnabled?: unknown;
	esiEnabled?: unknown;
	lwfEnabled?: unknown;
	employmentState?: unknown;
	correctionIds?: unknown;
	payableHours?: unknown;
	adjustments?: FrappeSnapshotAdjustment[];
	[key: string]: unknown;
}

export interface FrappeDraftSlipRow {
	id: number;
	employee_id: number;
	month: unknown;
	payment_status: string | null;
	frappe_snapshot: unknown;
	frappe_submitted_at: unknown;
	salary_profile_id?: unknown;
	[key: string]: unknown;
}

export class FrappeDraftAdjustmentError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly details?: Record<string, unknown>
	) {
		super(message);
	}
}

const FIGURE_COLUMNS = [
	'gross',
	'ctc_used',
	'basis_hours',
	'hourly_rate',
	'logged_hours',
	'da_used',
	'da',
	'basic',
	'hra',
	'conveyance',
	'call_allowance',
	'other_allowances',
	'bonus',
	'incentive',
	'ot_rate',
	'total_earnings',
	'pf_employee',
	'esic_employee',
	'pt',
	'mlwf',
	'retention',
	'lwf',
	'tds',
	'other_deductions',
	'total_deductions',
	'net_pay',
	'pf_employer',
	'esic_employer',
	'mlwf_employer',
	'insurance',
	'gratuity',
	'pf_admin',
	'edli',
	'total_employer_contributions',
	'employer_cost',
	'full_month_gross',
	'standard_working_days',
	'days_present',
	'days_absent',
	'days_leave',
	'payable_days',
	'lop_days',
	'overtime_hours',
] as const satisfies readonly (keyof FrappeSlipFigures)[];

const SLIP_SELECT_COLUMNS = `id, employee_id, month, salary_profile_id,
	gross, ctc_used, basis_hours, hourly_rate, logged_hours, da_used, da,
	basic, hra, conveyance, call_allowance, other_allowances, bonus,
	incentive, ot_rate, total_earnings, pf_employee, esic_employee, pt,
	mlwf, retention, lwf, tds, other_deductions, total_deductions, net_pay,
	pf_employer, esic_employer, mlwf_employer, insurance, gratuity,
	pf_admin, edli, total_employer_contributions, employer_cost,
	full_month_gross, standard_working_days, days_present, days_absent,
	days_leave, payable_days, lop_days, overtime_hours,
	payment_status, frappe_snapshot, frappe_submitted_at`;

function refusal(
	status: number,
	code: string,
	message: string,
	details?: Record<string, unknown>
): FrappeDraftAdjustmentError {
	return new FrappeDraftAdjustmentError(status, code, message, details);
}

function moneyNumber(value: unknown): number {
	if (value === null || value === undefined) return 0;
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric : 0;
}

function moneyText(value: unknown): string {
	const numeric = Number(value ?? 0);
	if (!Number.isFinite(numeric)) return '0.00';
	return R(String(numeric)).toDecimalPlaces(2).toFixed(2);
}

function parseSnapshotValue(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		try {
			return JSON.parse(value.toString('utf8')) as unknown;
		} catch {
			return null;
		}
	}
	if (typeof value === 'string') {
		try {
			return JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	}
	return value;
}

function parseComponentRows(
	value: unknown,
	label: string
): FrappeSnapshotComponentRow[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		throw refusal(
			422,
			'snapshot_invalid',
			`The Payroll Slip snapshot is invalid (${label} lines are missing). Recalculate the draft.`
		);
	}
	return value.map((row, index) => {
		if (typeof row !== 'object' || row === null || Array.isArray(row)) {
			throw refusal(
				422,
				'snapshot_invalid',
				`The Payroll Slip snapshot is invalid (${label} line ${index + 1}). Recalculate the draft.`
			);
		}
		const name: unknown = 'name' in row ? row.name : undefined;
		// India/tax engine rows are stored as {name, amount} only (see
		// frappe-price regional replacements); their abbreviation is empty
		// and statutory eligibility refuses them regardless.
		const abbreviation: unknown = 'abbreviation' in row ? row.abbreviation : '';
		const amountValue: unknown = 'amount' in row ? row.amount : undefined;
		const defaultValue: unknown =
			'defaultAmount' in row ? row.defaultAmount : amountValue;
		const amount = Number(amountValue);
		const defaultAmount = Number(defaultValue);
		if (
			typeof name !== 'string' ||
			typeof abbreviation !== 'string' ||
			!Number.isFinite(amount) ||
			!Number.isFinite(defaultAmount)
		) {
			throw refusal(
				422,
				'snapshot_invalid',
				`The Payroll Slip snapshot is invalid (${label} line ${index + 1}). Recalculate the draft.`
			);
		}
		const parsedRow: FrappeSnapshotComponentRow = {
			name,
			abbreviation,
			amount,
			defaultAmount,
			excludeFromTotal:
				'excludeFromTotal' in row ? row.excludeFromTotal === true : false,
			taxable: 'taxable' in row ? row.taxable !== false : true,
		};
		// Preserve engine/correction provenance keys (additionalSalary, sourceMonth).
		for (const [key, entryValue] of Object.entries(row)) {
			if (!(key in parsedRow)) parsedRow[key] = entryValue;
		}
		return parsedRow;
	});
}

/** Parse and shape-check a stored v1 Frappe snapshot, or refuse named. */
export function parseFrappeSlipSnapshot(value: unknown): FrappeSlipSnapshotV1 {
	const parsed = parseSnapshotValue(value);
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		Array.isArray(parsed) ||
		!('version' in parsed) ||
		parsed.version !== 1
	) {
		throw refusal(
			422,
			'snapshot_invalid',
			'The Payroll Slip snapshot is invalid or unsupported. Recalculate the draft.'
		);
	}
	const adjustments: unknown =
		'adjustments' in parsed ? parsed.adjustments : undefined;
	if (adjustments !== undefined && !Array.isArray(adjustments)) {
		throw refusal(
			422,
			'snapshot_invalid',
			'The Payroll Slip snapshot adjustment history is invalid. Recalculate the draft.'
		);
	}
	const preserved: Record<string, unknown> = { ...parsed };
	return {
		...preserved,
		version: 1,
		earnings: parseComponentRows(
			'earnings' in parsed ? parsed.earnings : undefined,
			'earning'
		),
		deductions: parseComponentRows(
			'deductions' in parsed ? parsed.deductions : undefined,
			'deduction'
		),
		employerContributions: parseComponentRows(
			'employerContributions' in parsed
				? parsed.employerContributions
				: undefined,
			'employer contribution'
		),
		adjustments: adjustments as FrappeSnapshotAdjustment[] | undefined,
	};
}

function rowsOf(
	snapshot: FrappeSlipSnapshotV1,
	type: FrappeAdjustableComponentType
): FrappeSnapshotComponentRow[] {
	return type === 'earning' ? snapshot.earnings : snapshot.deductions;
}

/** Every row matching the exact (type, name, abbreviation) identity. */
export function locateSnapshotComponents(
	snapshot: FrappeSlipSnapshotV1,
	override: Pick<
		FrappeComponentOverride,
		'componentType' | 'name' | 'abbreviation'
	>
): { row: FrappeSnapshotComponentRow; index: number }[] {
	const rows = rowsOf(snapshot, override.componentType);
	const found: { row: FrappeSnapshotComponentRow; index: number }[] = [];
	rows.forEach((row, index) => {
		if (
			row.name === override.name &&
			row.abbreviation === override.abbreviation
		) {
			found.push({ row, index });
		}
	});
	return found;
}

export interface ComponentEditability {
	editable: boolean;
	code?: string;
	message?: string;
}

/** Line-level editability: statutory/statistical/correction/excluded lines are never manual targets. */
export function componentEditability(
	row: FrappeSnapshotComponentRow,
	type: FrappeAdjustableComponentType
): ComponentEditability {
	if (row.statistical === true || row.statisticalComponent === true) {
		return {
			editable: false,
			code: 'statistical_component_not_editable',
			message:
				'A statistical component is a calculation input only and cannot be edited.',
		};
	}
	if (row.additionalSalary !== undefined && row.additionalSalary !== null) {
		return {
			editable: false,
			code: 'correction_component_not_editable',
			message:
				'This line comes from a Payroll Correction. Amend the correction instead of editing the slip line.',
		};
	}
	if (type === 'deduction' && isFrappeStatutoryComponentName(row.name)) {
		return {
			editable: false,
			code: 'statutory_component_not_editable',
			message:
				'A statutory or tax deduction is calculated, not edited. Recalculate the draft from current inputs if its inputs changed.',
		};
	}
	if (row.excludeFromTotal) {
		return {
			editable: false,
			code: 'excluded_component_not_editable',
			message:
				'This line is excluded from the slip totals, so editing it cannot be priced from the stored snapshot.',
		};
	}
	return { editable: true };
}

function figuresOfRow(row: FrappeDraftSlipRow): FrappeSlipFigures {
	const figures = {} as FrappeSlipFigures;
	for (const column of FIGURE_COLUMNS) {
		figures[column] = moneyNumber(row[column]);
	}
	return figures;
}

function monthTextOf(value: unknown): string | null {
	if (typeof value === 'string' && value.length >= 7) {
		return `${value.slice(0, 7)}-01`;
	}
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		const month = String(value.getMonth() + 1).padStart(2, '0');
		return `${value.getFullYear()}-${month}-01`;
	}
	return null;
}

/**
 * Stale-edit fingerprint: every figure and component row the adjustment
 * reprices from, plus the submitted/paid state. Any concurrent change to
 * the draft changes the fingerprint and the next adjustment conflicts.
 */
export function computeDraftFingerprint(
	row: FrappeDraftSlipRow,
	snapshot: FrappeSlipSnapshotV1
): string {
	const rowsText = (rows: readonly FrappeSnapshotComponentRow[]) =>
		rows.map((entry) => [
			entry.name,
			entry.abbreviation,
			moneyText(entry.amount),
			moneyText(entry.defaultAmount),
			entry.taxable ? 1 : 0,
			entry.excludeFromTotal ? 1 : 0,
		]);
	const figures: Record<string, string> = {};
	for (const column of FIGURE_COLUMNS) {
		figures[column] = moneyText(row[column]);
	}
	const payload = {
		v: 1,
		id: row.id,
		employee_id: row.employee_id,
		month: monthTextOf(row.month),
		payment_status: row.payment_status ?? null,
		submitted: row.frappe_submitted_at != null,
		basis: snapshot.basis ?? null,
		payable_hours: snapshot.payableHours ?? null,
		correction_ids: snapshot.correctionIds ?? [],
		figures,
		rows: {
			earnings: rowsText(snapshot.earnings),
			deductions: rowsText(snapshot.deductions),
			employer_contributions: rowsText(snapshot.employerContributions),
		},
	};
	return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function correctionIdsOf(snapshot: FrappeSlipSnapshotV1): number[] {
	if (!Array.isArray(snapshot.correctionIds)) return [];
	const ids: number[] = [];
	for (const id of snapshot.correctionIds) {
		const numeric = Number(id);
		if (Number.isInteger(numeric) && numeric > 0 && !ids.includes(numeric)) {
			ids.push(numeric);
		}
	}
	return ids;
}

const OVERRIDE_ERROR_STATUS: Record<string, number> = {
	component_not_found: 404,
	component_ambiguous: 409,
	override_duplicate: 409,
};

/**
 * Default repricer, wired to the pricing seam: reprice from the snapshot's
 * frozen original inputs with this override applied, then append the
 * adjustment entry. Snapshots without frozen inputs refuse by name — there
 * is no stored-row fallback.
 */
export function repriceWithOverrideFromSnapshot(input: {
	snapshot: FrappeSlipSnapshotV1;
	slip: FrappeDraftSlipRow;
	override: FrappeComponentOverride;
	reason: string;
	actorId: number;
	now: Date;
}): RepricedFrappeSlip {
	const { snapshot, override } = input;
	const found = locateSnapshotComponents(snapshot, override);
	if (found.length === 0) {
		throw refusal(
			404,
			'component_not_found',
			`No ${override.componentType} line "${override.name}" (${override.abbreviation}) exists on this draft.`
		);
	}
	if (found.length > 1) {
		throw refusal(
			409,
			'component_ambiguous',
			`More than one ${override.componentType} line "${override.name}" (${override.abbreviation}) exists on this draft; the line cannot be identified exactly.`
		);
	}
	const { row } = found[0];
	const editability = componentEditability(row, override.componentType);
	if (!editability.editable) {
		throw refusal(
			422,
			editability.code ?? 'component_not_editable',
			editability.message ?? 'This line cannot be edited.'
		);
	}
	let priced: FrappePricedSlip;
	try {
		priced = priceFrappePayrollFromSnapshot(snapshot, [override]);
	} catch (error) {
		if (error instanceof FrappeSnapshotPricingInputError) {
			throw refusal(422, error.code, error.message);
		}
		if (error instanceof FrappePriceOverrideError) {
			throw refusal(
				OVERRIDE_ERROR_STATUS[error.code] ?? 422,
				error.code,
				error.message
			);
		}
		throw refusal(
			422,
			'snapshot_invalid',
			'The Payroll Slip snapshot cannot be repriced from its frozen inputs. Recalculate the draft.'
		);
	}
	const adjustment: FrappeSnapshotAdjustment = {
		action: 'adjust_component',
		component_type: override.componentType,
		component_name: override.name,
		component_abbreviation: override.abbreviation,
		previous_amount: row.amount,
		new_amount: override.amount,
		reason: input.reason,
		adjusted_by: input.actorId,
		adjusted_at: input.now.toISOString(),
	};
	const snapshotOut: Record<string, unknown> = {
		...priced.frappe_snapshot,
		adjustments: [...(snapshot.adjustments ?? []), adjustment],
	};
	return {
		figures: figuresOfPriced(priced),
		snapshot: snapshotOut,
	};
}

function figuresOfPriced(priced: FrappePricedSlip): FrappeSlipFigures {
	return {
		gross: priced.gross,
		ctc_used: priced.ctc_used,
		basis_hours: priced.basis_hours,
		hourly_rate: priced.hourly_rate,
		logged_hours: priced.logged_hours,
		da_used: priced.da_used,
		da: priced.da,
		basic: priced.basic,
		hra: priced.hra,
		conveyance: priced.conveyance,
		call_allowance: priced.call_allowance,
		other_allowances: priced.other_allowances,
		bonus: priced.bonus,
		incentive: priced.incentive,
		ot_rate: priced.ot_rate,
		total_earnings: priced.total_earnings,
		pf_employee: priced.pf_employee,
		esic_employee: priced.esic_employee,
		pt: priced.pt,
		mlwf: priced.mlwf,
		retention: priced.retention,
		lwf: priced.lwf,
		tds: priced.tds,
		other_deductions: priced.other_deductions,
		total_deductions: priced.total_deductions,
		net_pay: priced.net_pay,
		pf_employer: priced.pf_employer,
		esic_employer: priced.esic_employer,
		mlwf_employer: priced.mlwf_employer,
		insurance: priced.insurance,
		gratuity: priced.gratuity,
		pf_admin: priced.pf_admin,
		edli: priced.edli,
		total_employer_contributions: priced.total_employer_contributions,
		employer_cost: priced.employer_cost,
		full_month_gross: priced.full_month.gross,
		standard_working_days: priced.attendance.standard_working_days,
		days_present: priced.attendance.days_present,
		days_absent: priced.attendance.days_absent,
		days_leave: priced.attendance.days_leave,
		payable_days: priced.attendance.payable_days,
		lop_days: priced.attendance.lop_days,
		overtime_hours: priced.attendance.overtime_hours,
	};
}

function namedInputRefusal(error: unknown): FrappeDraftAdjustmentError | null {
	if (
		error instanceof Error &&
		typeof error === 'object' &&
		'status' in error &&
		'code' in error &&
		typeof error.status === 'number' &&
		typeof error.code === 'string'
	) {
		return refusal(error.status, error.code, error.message);
	}
	return null;
}

/**
 * Default recalculation: reprice the draft from current reviewed inputs
 * through the generation loaders. Input blockers keep their named codes;
 * pricing failures refuse as `recalculation_failed` with the pricing
 * message (which already names the Employee).
 */
export async function repriceFromCurrentInputsDefault(input: {
	db: FrappeDraftAdjustmentDb;
	slip: FrappeDraftSlipRow;
	month: string;
}): Promise<RepricedFrappeSlip> {
	const { db, slip, month } = input;
	const employeeId = slip.employee_id;
	let priced: FrappePricedSlip;
	try {
		const roster = await loadPayrollRunRoster(db, month, {
			employeeIds: [employeeId],
		});
		const member = roster.members.find(
			(candidate) => candidate.employee_id === employeeId
		);
		if (!member) {
			const excluded = roster.excluded.find(
				(candidate) => candidate.employee_id === employeeId
			);
			throw refusal(
				422,
				'recalculation_unavailable',
				excluded
					? `This Employee is excluded from the ${month} roster: ${excluded.reason}`
					: `This Employee is not on the ${month} roster, so the draft cannot be recalculated.`
			);
		}
		if (member.issue || member.salary_issue) {
			throw refusal(
				422,
				'recalculation_unavailable',
				'The Employee cannot be priced from current inputs. Review the Salary Profile and roster.',
				{
					issue: member.issue,
					salary_issue: member.salary_issue,
				}
			);
		}
		const inputs = await loadFrappePayrollInputs(db, month, [
			{
				employee_id: employeeId,
				profile_id: member.profile_id,
				profile_source: member.profile_source,
			},
		]);
		const employeeInput = inputs.get(employeeId);
		if (!employeeInput) {
			throw refusal(
				422,
				'recalculation_unavailable',
				'Reviewed pay inputs are unavailable for this Employee. Review the Salary Profile.'
			);
		}
		// Generation loaders take the caller's mysql2 connection; the route
		// transaction supplies it, so this boundary only widens the execute
		// surface the adjustment adapter is typed against.
		const generationDb = db as unknown as Parameters<
			typeof prepareFrappeGeneration
		>[0];
		const price = await prepareFrappeGeneration(
			generationDb,
			month,
			[member],
			inputs
		);
		priced = price(member);
	} catch (error) {
		if (error instanceof FrappeDraftAdjustmentError) throw error;
		const named = namedInputRefusal(error);
		if (named) throw named;
		throw refusal(
			422,
			'recalculation_failed',
			error instanceof Error
				? error.message
				: 'The draft could not be recalculated from current inputs.'
		);
	}
	// The priced snapshot is a fresh JSON-safe object from the price module.
	const pricedSnapshot: Record<string, unknown> =
		priced.frappe_snapshot as Record<string, unknown>;
	return {
		figures: figuresOfPriced(priced),
		snapshot: pricedSnapshot,
	};
}

export const defaultFrappeDraftRepricingSeam: FrappeDraftRepricingSeam = {
	repriceWithOverrides: repriceWithOverrideFromSnapshot,
	repriceFromCurrentInputs: repriceFromCurrentInputsDefault,
};

export interface AdjustDraftFrappeSlipInput {
	slipId: number;
	action: 'adjust_component' | 'recalculate';
	componentType?: FrappeAdjustableComponentType;
	componentName?: string;
	componentAbbreviation?: string;
	amount?: number;
	reason: string;
	fingerprint: string;
	actorId: number;
	now?: () => Date;
	seam?: FrappeDraftRepricingSeam;
}

export interface AdjustedDraftFrappeSlip {
	slip_id: number;
	employee_id: number;
	month: string;
	action: AdjustDraftFrappeSlipInput['action'];
	reason: string;
	fingerprint: string;
	figures: {
		gross: number;
		total_earnings: number;
		total_deductions: number;
		net_pay: number;
		total_employer_contributions: number;
		employer_cost: number;
	};
	component?: {
		component_type: FrappeAdjustableComponentType;
		component_name: string;
		component_abbreviation: string;
		previous_amount: number;
		new_amount: number;
	};
	adjustments_reset?: boolean;
	profile_changed?: boolean;
	correction_ids_changed?: boolean;
}

async function readSlipRow(
	db: FrappeDraftAdjustmentDb,
	slipId: number,
	options: { forUpdate: boolean }
): Promise<FrappeDraftSlipRow | null> {
	const [rows] = await db.execute(
		`SELECT ${SLIP_SELECT_COLUMNS}
		   FROM payroll_slips
		  WHERE id = ?${options.forUpdate ? ' FOR UPDATE' : ''}
		  LIMIT 1`,
		[slipId]
	);
	const list = rows as FrappeDraftSlipRow[];
	return list[0] ?? null;
}

function assertAdjustableAmount(
	override: FrappeComponentOverride,
	previousAmount: number
): void {
	if (!Number.isFinite(override.amount)) {
		throw refusal(422, 'amount_invalid', 'The amount must be a finite number.');
	}
	if (!R(String(override.amount)).toDecimalPlaces(2).equals(override.amount)) {
		throw refusal(
			422,
			'amount_precision',
			'The amount must have at most two decimal places.'
		);
	}
	if (override.componentType === 'earning' && override.amount < 0) {
		throw refusal(
			422,
			'negative_earning_not_editable',
			'An earning amount cannot be negative. Record a recovery as a Payroll Correction instead.'
		);
	}
	if (override.amount === previousAmount) {
		throw refusal(
			422,
			'amount_unchanged',
			'The amount is already the draft line amount; nothing to adjust.'
		);
	}
}

/**
 * Adjust or recalculate one draft Frappe slip inside the caller's
 * transaction. Lock order: Payroll Run row (`FOR UPDATE`), then the
 * Employee mutex (`lockSalaryEmployees`), then the slip row (`FOR UPDATE`).
 * The slip update and the required audit row commit or roll back together.
 */
export async function adjustDraftFrappeSlip(
	db: FrappeDraftAdjustmentDb,
	input: AdjustDraftFrappeSlipInput
): Promise<AdjustedDraftFrappeSlip> {
	const seam = input.seam ?? defaultFrappeDraftRepricingSeam;
	const now = (input.now ?? (() => new Date()))();
	const preliminary = await readSlipRow(db, input.slipId, {
		forUpdate: false,
	});
	if (!preliminary) {
		throw refusal(404, 'slip_not_found', 'Payroll Slip not found.');
	}
	const month = monthTextOf(preliminary.month);
	const period = month ? payrollPeriod(month) : null;
	if (!period) {
		throw refusal(
			422,
			'slip_month_invalid',
			'The Payroll Slip month is invalid, so its Payroll Run cannot be locked.'
		);
	}
	const run = await findPayrollRun(db, period, { forUpdate: true });
	if (!run) {
		throw refusal(
			409,
			'run_not_draft',
			`No Payroll Run exists for ${period.month}; a Frappe draft adjustment requires a draft run.`
		);
	}
	if (isRunLocked(run)) {
		throw refusal(
			409,
			'payroll_run_locked',
			`The Payroll Run for ${period.month} is locked, so its draft slips cannot be adjusted.`
		);
	}
	if (run.status !== 'draft') {
		throw refusal(
			409,
			'run_not_draft',
			`The Payroll Run for ${period.month} is not in draft, so its slips cannot be adjusted.`
		);
	}
	const employeeId = Number(preliminary.employee_id);
	const locked = await lockSalaryEmployees(db, [employeeId]);
	if (locked.locks.length === 0) {
		throw refusal(
			409,
			'employee_unavailable',
			'The slip Employee no longer exists, so the draft cannot be adjusted.'
		);
	}
	const slip = await readSlipRow(db, input.slipId, { forUpdate: true });
	if (!slip) {
		throw refusal(404, 'slip_not_found', 'Payroll Slip not found.');
	}
	if (slip.frappe_snapshot === null || slip.frappe_snapshot === undefined) {
		throw refusal(
			422,
			'not_frappe_priced',
			'Only a Frappe-priced Payroll Slip can be adjusted as a draft. Legacy slips keep their recorded figures.'
		);
	}
	if (
		slip.frappe_submitted_at !== null &&
		slip.frappe_submitted_at !== undefined
	) {
		throw refusal(
			409,
			'slip_submitted',
			'A submitted Payroll Slip is the recorded slip and cannot be adjusted. Reopen the run to cancel it back to draft.'
		);
	}
	if (slip.payment_status === 'paid') {
		throw refusal(
			409,
			'slip_paid',
			'A paid Payroll Slip cannot be adjusted. Record a Payroll Correction instead.'
		);
	}
	const snapshot = parseFrappeSlipSnapshot(slip.frappe_snapshot);
	const currentFingerprint = computeDraftFingerprint(slip, snapshot);
	if (input.fingerprint !== currentFingerprint) {
		throw refusal(
			409,
			'stale_fingerprint',
			'The draft has changed since it was read. Re-read the slip and review the current figures before adjusting.',
			{ current_fingerprint: currentFingerprint }
		);
	}

	let repriced: RepricedFrappeSlip;
	let override: FrappeComponentOverride | undefined;
	let previousAmount: number | undefined;
	if (input.action === 'adjust_component') {
		if (
			input.componentType === undefined ||
			input.componentName === undefined ||
			input.componentAbbreviation === undefined ||
			input.amount === undefined
		) {
			throw refusal(
				400,
				'invalid_input',
				'component_type, component_name, component_abbreviation and amount are required.'
			);
		}
		override = {
			componentType: input.componentType,
			name: input.componentName,
			abbreviation: input.componentAbbreviation,
			amount: input.amount,
		};
		const found = locateSnapshotComponents(snapshot, override);
		if (found.length === 0) {
			throw refusal(
				404,
				'component_not_found',
				`No ${override.componentType} line "${override.name}" (${override.abbreviation}) exists on this draft.`
			);
		}
		if (found.length > 1) {
			throw refusal(
				409,
				'component_ambiguous',
				`More than one ${override.componentType} line "${override.name}" (${override.abbreviation}) exists on this draft; the line cannot be identified exactly.`
			);
		}
		previousAmount = found[0].row.amount;
		assertAdjustableAmount(override, previousAmount);
		repriced = await seam.repriceWithOverrides({
			snapshot,
			slip,
			override,
			reason: input.reason,
			actorId: input.actorId,
			now,
		});
	} else {
		repriced = await seam.repriceFromCurrentInputs({
			db,
			slip,
			month: period.month,
		});
	}

	const before = figuresOfRow(slip);
	const setClause = FIGURE_COLUMNS.map((column) => `${column} = ?`).join(', ');
	const params: (string | number)[] = FIGURE_COLUMNS.map(
		(column) => repriced.figures[column]
	);
	// Recalculation may price from a newer covering agreement; keep the
	// slip's recorded agreement column aligned with the snapshot it stores.
	const pricedProfileId = Number(repriced.snapshot.profileId);
	params.push(
		Number.isInteger(pricedProfileId) && pricedProfileId > 0
			? pricedProfileId
			: moneyNumber(slip.salary_profile_id),
		JSON.stringify(repriced.snapshot),
		slip.id
	);
	const [updateResult] = await db.execute(
		`UPDATE payroll_slips
		    SET ${setClause}, salary_profile_id = ?, frappe_snapshot = ?
		  WHERE id = ?
		    AND frappe_submitted_at IS NULL
		    AND payment_status <> 'paid'
		    AND frappe_snapshot IS NOT NULL`,
		params
	);
	const updateHead: { affectedRows?: unknown } = updateResult as {
		affectedRows?: unknown;
	};
	const affected = Number(updateHead.affectedRows ?? 0);
	if (affected === 0) {
		throw refusal(
			409,
			'slip_changed',
			'The draft changed while it was being adjusted. Re-read the slip and try again.'
		);
	}

	const profileChanged =
		input.action === 'recalculate' &&
		Number(repriced.snapshot.profileId ?? NaN) !==
			Number(snapshot.profileId ?? NaN);
	const previousCorrectionIds = correctionIdsOf(snapshot);
	const nextCorrectionIds = correctionIdsOf(
		repriced.snapshot as FrappeSlipSnapshotV1
	);
	const correctionIdsChanged =
		JSON.stringify(previousCorrectionIds) !== JSON.stringify(nextCorrectionIds);
	const adjustmentsReset =
		input.action === 'recalculate' && (snapshot.adjustments?.length ?? 0) > 0;
	const newRow: FrappeDraftSlipRow = {
		...slip,
		...repriced.figures,
		frappe_snapshot: repriced.snapshot,
	};
	const newSnapshot = parseFrappeSlipSnapshot(repriced.snapshot);
	const newFingerprint = computeDraftFingerprint(newRow, newSnapshot);

	const auditBase = {
		action: input.action,
		slip_id: slip.id,
		employee_id: slip.employee_id,
		month: period.month,
		reason: input.reason,
		previous_fingerprint: currentFingerprint,
		fingerprint: newFingerprint,
	};
	const auditFigures = (figures: FrappeSlipFigures) => ({
		gross: figures.gross,
		total_earnings: figures.total_earnings,
		total_deductions: figures.total_deductions,
		net_pay: figures.net_pay,
		total_employer_contributions: figures.total_employer_contributions,
		employer_cost: figures.employer_cost,
	});
	await recordPayrollAudit(db, {
		entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
		entityId: slip.id,
		action: PAYROLL_AUDIT_ACTION.UPDATE,
		employeeId: slip.employee_id,
		payrollRunId: run.id,
		month: period.monthNumber,
		year: period.year,
		performedBy: input.actorId,
		required: true,
		oldValues: auditSnapshot({
			...auditBase,
			...(override && previousAmount !== undefined
				? {
						component_type: override.componentType,
						component_name: override.name,
						component_abbreviation: override.abbreviation,
						previous_amount: previousAmount,
					}
				: {}),
			...auditFigures(before),
		}),
		newValues: auditSnapshot({
			...auditBase,
			...(override
				? {
						component_type: override.componentType,
						component_name: override.name,
						component_abbreviation: override.abbreviation,
						new_amount: override.amount,
					}
				: {
						adjustments_reset: adjustmentsReset,
						profile_changed: profileChanged,
						correction_ids_changed: correctionIdsChanged,
					}),
			...auditFigures(repriced.figures),
		}),
	});

	return {
		slip_id: slip.id,
		employee_id: slip.employee_id,
		month: period.month.slice(0, 7),
		action: input.action,
		reason: input.reason,
		fingerprint: newFingerprint,
		figures: auditFigures(repriced.figures),
		...(override && previousAmount !== undefined
			? {
					component: {
						component_type: override.componentType,
						component_name: override.name,
						component_abbreviation: override.abbreviation,
						previous_amount: previousAmount,
						new_amount: override.amount,
					},
				}
			: {}),
		...(input.action === 'recalculate'
			? {
					adjustments_reset: adjustmentsReset,
					profile_changed: profileChanged,
					correction_ids_changed: correctionIdsChanged,
				}
			: {}),
	};
}

export interface DraftAdjustmentComponentContext {
	component_type: FrappeAdjustableComponentType;
	component_name: string;
	component_abbreviation: string;
	amount: number;
	default_amount: number;
	taxable: boolean;
	exclude_from_total: boolean;
	editable: boolean;
	refusal_code: string | null;
}

export interface DraftAdjustmentContext {
	slip_id: number;
	employee_id: number;
	month: string;
	payment_status: string | null;
	submitted: boolean;
	frappe_priced: boolean;
	fingerprint: string | null;
	blockers: string[];
	earning_edit_refusal_code: string | null;
	components: DraftAdjustmentComponentContext[];
}

/** Build the read context for one slip (pure; the caller supplies the row). */
export function buildDraftAdjustmentContext(
	row: FrappeDraftSlipRow
): DraftAdjustmentContext {
	const month = monthTextOf(row.month) ?? '';
	const blockers: string[] = [];
	if (row.frappe_snapshot === null || row.frappe_snapshot === undefined) {
		blockers.push('not_frappe_priced');
	} else if (row.frappe_submitted_at != null) {
		blockers.push('slip_submitted');
	} else if (row.payment_status === 'paid') {
		blockers.push('slip_paid');
	}
	const base = {
		slip_id: row.id,
		employee_id: row.employee_id,
		month: month.slice(0, 7),
		payment_status: row.payment_status ?? null,
		submitted: row.frappe_submitted_at != null,
		frappe_priced: !blockers.includes('not_frappe_priced'),
	};
	if (blockers.includes('not_frappe_priced')) {
		return {
			...base,
			fingerprint: null,
			blockers,
			earning_edit_refusal_code: null,
			components: [],
		};
	}
	let snapshot: FrappeSlipSnapshotV1;
	try {
		snapshot = parseFrappeSlipSnapshot(row.frappe_snapshot);
	} catch {
		return {
			...base,
			fingerprint: null,
			blockers: [...blockers, 'snapshot_invalid'],
			earning_edit_refusal_code: null,
			components: [],
		};
	}
	const earningRefusal =
		frappeSnapshotPricingInput(snapshot) === null
			? 'pricing_input_unavailable'
			: null;
	const stateBlocker = blockers[0] ?? null;
	const components: DraftAdjustmentComponentContext[] = [];
	for (const type of ['earning', 'deduction'] as const) {
		for (const entry of rowsOf(snapshot, type)) {
			const editability = componentEditability(entry, type);
			const blockedByRepricing =
				editability.editable && type === 'earning' && earningRefusal !== null;
			const blockedByState = editability.editable && stateBlocker !== null;
			components.push({
				component_type: type,
				component_name: entry.name,
				component_abbreviation: entry.abbreviation,
				amount: entry.amount,
				default_amount: entry.defaultAmount,
				taxable: entry.taxable,
				exclude_from_total: entry.excludeFromTotal,
				editable:
					editability.editable && !blockedByRepricing && !blockedByState,
				refusal_code: !editability.editable
					? (editability.code ?? 'component_not_editable')
					: blockedByState
						? stateBlocker
						: blockedByRepricing
							? earningRefusal
							: null,
			});
		}
	}
	return {
		...base,
		fingerprint: computeDraftFingerprint(row, snapshot),
		blockers,
		earning_edit_refusal_code: earningRefusal,
		components,
	};
}

/** Read the draft-adjustment context for one slip on the caller's connection. */
export async function readFrappeDraftAdjustmentContext(
	db: FrappeDraftAdjustmentDb,
	slipId: number
): Promise<DraftAdjustmentContext> {
	const row = await readSlipRow(db, slipId, { forUpdate: false });
	if (!row) {
		throw refusal(404, 'slip_not_found', 'Payroll Slip not found.');
	}
	return buildDraftAdjustmentContext(row);
}
