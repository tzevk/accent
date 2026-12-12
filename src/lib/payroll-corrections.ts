import { R, toNumber } from '@/lib/money';
import {
	slipLineComponent,
	type SlipComponentKind,
	type SlipLineComponent,
} from '@/lib/payroll-slip-lines';
import {
	parsePricedFrom,
	type PricedAdditionalSalary,
	type PricedFrom,
	type StaleReason,
} from '@/lib/payroll-slip-provenance';

/**
 * Payroll Correction and Additional Salary vocabulary (#495, ADR-0039).
 *
 * A correction records a signed delta to one earning or deduction component of
 * a published Payroll Slip. The linked Additional Salary line carries the same
 * signed delta and is applied by a later Payroll Slip (#496), at most once.
 *
 * Sign convention: `amount` is a delta to the component's stored amount, not a
 * net-pay delta. An earning `+500` pays ₹500 more; an earning `-500` recovers
 * ₹500. A deduction `-500` refunds ₹500 (net pay rises); a deduction `+500`
 * deducts ₹500 more. `correctionNetEffect` converts the component delta into
 * the amount a later slip adds to net pay.
 */

export const CORRECTION_STATUS = Object.freeze({
	PENDING: 'pending',
	APPLIED: 'applied',
	CANCELLED: 'cancelled',
});

export const ADDITIONAL_SALARY_STATUS = Object.freeze({
	PENDING: 'pending',
	RESERVED: 'reserved',
	APPLIED: 'applied',
	CANCELLED: 'cancelled',
});

/** A former/inactive Employee's line is finance-settled, never payroll-paid. */
export const ADDITIONAL_SALARY_SETTLEMENT = Object.freeze({
	PAYROLL: 'payroll',
	FINANCE_SETTLEMENT: 'finance_settlement',
});

export const SETTLEMENT_REASON = Object.freeze({
	FORMER_EMPLOYEE: 'former_employee',
	INACTIVE_EMPLOYEE: 'inactive_employee',
});

export const MAX_CORRECTION_AMOUNT = '9999999999.99';
export const MAX_CORRECTION_REASON = 1000;
export const MAX_CORRECTION_EVIDENCE = 8000;
export const MAX_IDEMPOTENCY_KEY = 128;
/** The furthest a correction looks ahead for an open payroll month. */
export const DESTINATION_MONTH_LOOKAHEAD = 120;

export type SettlementState =
	(typeof ADDITIONAL_SALARY_SETTLEMENT)[keyof typeof ADDITIONAL_SALARY_SETTLEMENT];

export interface CorrectionAmount {
	/** Normalised signed DECIMAL(12,2) text. */
	amount: string;
	/** Signed integer-paise-safe number, for arithmetic and display. */
	value: number;
}

export type ParsedCorrectionAmount =
	| ({ ok: true } & CorrectionAmount)
	| { ok: false; error: string };

/**
 * Parse a correction amount: a signed decimal with at most two places, never
 * zero, and within the DECIMAL(12,2) money range.
 */
export function parseCorrectionAmount(value: unknown): ParsedCorrectionAmount {
	const text =
		value === null || value === undefined ? '' : String(value).trim();
	if (text === '') return { ok: false, error: 'Enter a correction amount.' };
	if (!/^-?\d+(?:\.\d{1,2})?$/.test(text)) {
		return {
			ok: false,
			error:
				'Enter a signed amount with at most two decimal places, without separators or an exponent.',
		};
	}
	let amount;
	try {
		amount = R(text);
	} catch {
		return { ok: false, error: 'Enter a valid correction amount.' };
	}
	if (!amount.isFinite()) {
		return { ok: false, error: 'Enter a valid correction amount.' };
	}
	if (amount.isZero()) {
		return { ok: false, error: 'A correction amount cannot be zero.' };
	}
	if (amount.abs().gt(MAX_CORRECTION_AMOUNT)) {
		return {
			ok: false,
			error: `A correction amount cannot exceed ${MAX_CORRECTION_AMOUNT}.`,
		};
	}
	const rounded = amount.toDecimalPlaces(2);
	return {
		ok: true,
		amount: rounded.isNegative()
			? `-${rounded.abs().toFixed(2)}`
			: rounded.toFixed(2),
		value: toNumber(rounded),
	};
}

/**
 * The signed effect the line has on the destination slip's net pay: an earning
 * delta is added, a deduction delta is subtracted.
 */
export function correctionNetEffect(
	componentKind: SlipComponentKind | string,
	amount: CorrectionAmount | string | number
): number {
	const value =
		typeof amount === 'object' && amount !== null && 'value' in amount
			? amount.value
			: toNumber(R(String(amount)));
	return componentKind === 'deduction' ? -value : value;
}

/** Resolve the one supported earning/deduction component a correction names. */
export function correctionComponent(value: unknown): SlipLineComponent | null {
	return slipLineComponent(value);
}

/** Normalise `YYYY-MM` / `YYYY-MM-01` to the first day of the month. */
export function correctionMonth(value: unknown): string | null {
	const match = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const monthNumber = Number(match[2]);
	if (monthNumber < 1 || monthNumber > 12) return null;
	return `${match[1]}-${match[2]}-01`;
}

/** The calendar month after `month`, as a first-of-month date string. */
export function nextCorrectionMonth(month: string): string | null {
	const normalised = correctionMonth(month);
	if (!normalised) return null;
	const year = Number(normalised.slice(0, 4));
	const monthNumber = Number(normalised.slice(5, 7));
	return monthNumber === 12
		? `${year + 1}-01-01`
		: `${year}-${String(monthNumber + 1).padStart(2, '0')}-01`;
}

/**
 * Whether a payroll month may receive an Additional Salary line: it has no
 * Payroll Run yet or only a draft one, and no financial close is recorded.
 * `processing`, `finalized`, `paid`, and `cancelled` runs all close the month.
 */
export function isOpenCorrectionMonth(state: {
	closed?: boolean;
	has_run?: boolean;
	run_status?: string | null;
}): boolean {
	if (state.closed) return false;
	return state.has_run !== true || state.run_status === 'draft';
}

const ES_MONTH = /^\d{4}-(0[1-9]|1[0-2])-01$/;

const dayOf = (value: unknown): string | null => {
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}
	const text = String(value).trim().slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
};

/**
 * Decide whether the correction's Employee can still be paid through payroll.
 *
 * A soft-deleted, inactive, or already-exited Employee's Additional Salary line
 * is `finance_settlement`: it stays pending for finance and is never reserved by
 * a later payroll run. An exit after the destination month begins still overlaps
 * that month, so the line stays payable.
 */
export function correctionSettlement(
	employee: {
		status?: unknown;
		exit_date?: unknown;
		isDelete?: unknown;
		employee_deleted?: unknown;
	},
	destinationMonth: string
): { settlement_state: SettlementState; settlement_reason: string | null } {
	const deleted =
		employee?.isDelete === true ||
		employee?.isDelete === 1 ||
		employee?.isDelete === '1' ||
		employee?.isDelete === 'true' ||
		employee?.employee_deleted === true ||
		employee?.employee_deleted === 1 ||
		employee?.employee_deleted === '1';
	const exitDate = dayOf(employee?.exit_date);
	const destination = ES_MONTH.test(String(destinationMonth ?? ''))
		? String(destinationMonth)
		: null;
	const status =
		employee?.status === null || employee?.status === undefined
			? null
			: String(employee.status).trim().toLowerCase();

	if (
		deleted ||
		(exitDate !== null && destination !== null && exitDate < destination)
	) {
		return {
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: SETTLEMENT_REASON.FORMER_EMPLOYEE,
		};
	}
	if (status !== null && status !== 'active') {
		return {
			settlement_state: ADDITIONAL_SALARY_SETTLEMENT.FINANCE_SETTLEMENT,
			settlement_reason: SETTLEMENT_REASON.INACTIVE_EMPLOYEE,
		};
	}
	return {
		settlement_state: ADDITIONAL_SALARY_SETTLEMENT.PAYROLL,
		settlement_reason: null,
	};
}

/** One Additional Salary line as the application and output code reads it. */
export interface AdditionalSalaryLine {
	id: number;
	payroll_correction_id: number;
	employee_id: number;
	employee_name?: string | null;
	employee_code?: string | null;
	destination_month: string;
	component: string;
	component_kind: SlipComponentKind;
	amount: string;
	currency: string;
	status: string;
	settlement_state: string;
	settlement_reason: string | null;
	reserved_slip_id: number | null;
	applied_slip_id: number | null;
	source_month: string;
	reason: string | null;
}

export interface AdditionalSalaryBaseTotals {
	total_earnings: string | number | null;
	total_deductions: string | number | null;
	total_employer_contributions: string | number | null;
}

export interface AdditionalSalaryTotals {
	total_earnings: number;
	total_deductions: number;
	net_pay: number;
	employer_cost: number;
	additional_earnings: number;
	additional_deductions: number;
	net_effect: number;
}

const moneyNumber = (value: unknown): number => {
	if (value === null || value === undefined || value === '') return 0;
	return toNumber(R(String(value)));
};

const moneyString = (value: unknown): string =>
	R(moneyNumber(value)).toDecimalPlaces(2).toFixed(2);

/** The human label of the Payroll Slip component an Additional Salary names. */
export function additionalSalaryComponentLabel(component: unknown): string {
	return slipLineComponent(component)?.label ?? String(component ?? '');
}

/** The net-pay effect of one line: an earning adds, a deduction subtracts. */
export function additionalSalaryNetEffect(
	line: Pick<AdditionalSalaryLine, 'component_kind' | 'amount'>
): number {
	return correctionNetEffect(line.component_kind, line.amount);
}

/**
 * Apply the signed Additional Salary lines to a slip's base totals.
 *
 * The component columns stay the slip's own priced snapshot: an earning line
 * adds to total earnings (and therefore employer cost), while a deduction line
 * adjusts total deductions. Net pay is always re-derived as earnings minus
 * deductions, so a recovery that exceeds the month's pay is visible as a
 * negative figure rather than being clamped to zero.
 */
export function additionalSalaryTotals(
	base: AdditionalSalaryBaseTotals,
	lines: readonly Pick<AdditionalSalaryLine, 'component_kind' | 'amount'>[]
): AdditionalSalaryTotals {
	let earnings = R(moneyNumber(base.total_earnings));
	let deductions = R(moneyNumber(base.total_deductions));
	let additionalEarnings = R(0);
	let additionalDeductions = R(0);
	for (const line of lines) {
		const amount = R(moneyNumber(line.amount));
		if (line.component_kind === 'deduction') {
			deductions = deductions.plus(amount);
			additionalDeductions = additionalDeductions.plus(amount);
		} else {
			earnings = earnings.plus(amount);
			additionalEarnings = additionalEarnings.plus(amount);
		}
	}
	const net = earnings.minus(deductions);
	const employerCost = earnings.plus(
		R(moneyNumber(base.total_employer_contributions))
	);
	const rounded = (value: typeof earnings) =>
		toNumber(value.toDecimalPlaces(2));
	return {
		total_earnings: rounded(earnings),
		total_deductions: rounded(deductions),
		net_pay: rounded(net),
		employer_cost: rounded(employerCost),
		additional_earnings: rounded(additionalEarnings),
		additional_deductions: rounded(additionalDeductions),
		net_effect: rounded(additionalEarnings.minus(additionalDeductions)),
	};
}

/** The comparable snapshot a draft records for its priced lines (#496). */
export function additionalSalarySnapshot(
	lines: readonly AdditionalSalaryLine[]
): PricedAdditionalSalary[] {
	return [...lines]
		.sort((left, right) => left.id - right.id)
		.map((line) => ({
			additional_salary_id: Number(line.id),
			payroll_correction_id: Number(line.payroll_correction_id),
			source_month: String(line.source_month ?? '').slice(0, 10),
			component: line.component,
			component_kind: line.component_kind,
			amount: moneyString(line.amount),
		}));
}

/** Replace a draft's line evidence in an existing `priced_from` document. */
export function pricedFromWithAdditionalSalaries(
	value: unknown,
	lines: readonly AdditionalSalaryLine[]
): string | null {
	const recorded = parsePricedFrom(value);
	if (!recorded) {
		return typeof value === 'string' || value === null || value === undefined
			? (value as string | null | undefined) ?? null
			: null;
	}
	return JSON.stringify({
		...recorded,
		additional_salaries: additionalSalarySnapshot(lines),
	});
}

/**
 * Compare the lines a draft priced with the lines that can be applied now.
 *
 * A pending line added after the draft was priced must be recalculated in, and
 * a line the draft priced that can no longer be paid must be recalculated out.
 * A line released back to pending after a negative-net refusal is still the
 * same priced source: it is not stale, so the reviewer can edit or recalculate.
 */
export function additionalSalaryReviewReasons(
	recorded: PricedFrom | null,
	current: readonly AdditionalSalaryLine[],
	options: { slipId: number; employeeEligible: boolean }
): StaleReason[] {
	const snapshot = recorded?.additional_salaries ?? [];
	const applicable = options.employeeEligible
		? current.filter(
				(line) =>
					line.status === ADDITIONAL_SALARY_STATUS.PENDING ||
					(line.status === ADDITIONAL_SALARY_STATUS.RESERVED &&
						Number(line.reserved_slip_id) === Number(options.slipId))
			)
		: [];
	const applicableById = new Map(
		applicable.map((line) => [Number(line.id), line])
	);
	const recordedById = new Map(
		snapshot.map((line) => [Number(line.additional_salary_id), line])
	);
	const reasons: StaleReason[] = [];

	const added = applicable.filter(
		(line) => !recordedById.has(Number(line.id))
	);
	if (added.length > 0) {
		reasons.push({
			code: 'additional_salary_added',
			label:
				'An Additional Salary line now targets this month and is not in the draft',
			detail: added
				.map(
					(line) =>
						`${additionalSalaryComponentLabel(line.component)} from ${line.source_month}`
				)
				.join('; '),
		});
	}

	const unavailable = snapshot.filter(
		(line) => !applicableById.has(Number(line.additional_salary_id))
	);
	if (unavailable.length > 0) {
		reasons.push({
			code: 'additional_salary_unavailable',
			label:
				'An Additional Salary line the draft priced is no longer available',
			detail: unavailable
				.map(
					(line) =>
						`${additionalSalaryComponentLabel(line.component)} from ${line.source_month}`
				)
				.join('; '),
		});
	}

	if (!options.employeeEligible && (snapshot.length > 0 || applicable.length > 0)) {
		reasons.push({
			code: 'additional_salary_employee_ineligible',
			label:
				'The Employee is no longer active enough to receive the Additional Salary line',
			detail:
				'The line stays pending for finance settlement; it cannot price a payroll slip.',
		});
	}

	return reasons;
}
