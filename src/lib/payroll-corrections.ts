import { R, toNumber } from '@/lib/money';
import {
	slipLineComponent,
	type SlipComponentKind,
	type SlipLineComponent,
} from '@/lib/payroll-slip-lines';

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
