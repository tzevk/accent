import Decimal from 'decimal.js';
import { R, add, sub, toNumber } from '@/lib/money';

/**
 * The Payroll Slip columns a draft review may edit (#493).
 *
 * `payroll_slips` stores one column per earning and deduction head; there is no
 * line table and no separate loan/advance recovery column (both are folded into
 * `other_deductions` at generation). This registry is therefore the complete
 * supported set: a component outside it has nowhere to be written and must be
 * refused rather than accepted and silently dropped.
 */
export type SlipComponentKind = 'earning' | 'deduction';

export interface SlipLineComponent {
	key: string;
	kind: SlipComponentKind;
	label: string;
}

export const SLIP_LINE_COMPONENTS: readonly SlipLineComponent[] = Object.freeze([
	{ key: 'basic', kind: 'earning', label: 'Basic' },
	{ key: 'da', kind: 'earning', label: 'DA' },
	{ key: 'hra', kind: 'earning', label: 'HRA' },
	{ key: 'conveyance', kind: 'earning', label: 'Conveyance' },
	{ key: 'call_allowance', kind: 'earning', label: 'Call allowance' },
	{ key: 'other_allowances', kind: 'earning', label: 'Other allowances' },
	{ key: 'bonus', kind: 'earning', label: 'Bonus' },
	{ key: 'incentive', kind: 'earning', label: 'Incentive' },
	{ key: 'pf_employee', kind: 'deduction', label: 'PF (employee)' },
	{ key: 'esic_employee', kind: 'deduction', label: 'ESIC (employee)' },
	{ key: 'pt', kind: 'deduction', label: 'Professional Tax' },
	{ key: 'mlwf', kind: 'deduction', label: 'MLWF' },
	{ key: 'retention', kind: 'deduction', label: 'Retention' },
	{ key: 'lwf', kind: 'deduction', label: 'LWF' },
	{ key: 'tds', kind: 'deduction', label: 'TDS' },
	{ key: 'other_deductions', kind: 'deduction', label: 'Other deductions' },
	{ key: 'lop_deduction', kind: 'deduction', label: 'LOP deduction' },
]);

const COMPONENT_BY_KEY = new Map(
	SLIP_LINE_COMPONENTS.map((component) => [component.key, component])
);

const EARNING_KEYS = SLIP_LINE_COMPONENTS.filter(
	(component) => component.kind === 'earning'
).map((component) => component.key);
const DEDUCTION_KEYS = SLIP_LINE_COMPONENTS.filter(
	(component) => component.kind === 'deduction'
).map((component) => component.key);

/** `payroll_slips` stores money as DECIMAL(12,2). */
export const MAX_SLIP_COMPONENT_AMOUNT = '9999999999.99';

export function slipLineComponent(key: unknown): SlipLineComponent | null {
	return COMPONENT_BY_KEY.get(String(key ?? '')) ?? null;
}

export type ParsedSlipAmount =
	| { ok: true; amount: string; value: number }
	| { ok: false; error: string };

/**
 * Validate one reviewed amount. Payroll money is a non-negative DECIMAL(12,2)
 * — no sign, exponent or third decimal place reaches the column — and the
 * parse happens before any arithmetic so a bad request never moves a total.
 */
export function parseSlipComponentAmount(value: unknown): ParsedSlipAmount {
	const text = value === null || value === undefined ? '' : String(value).trim();
	if (text === '') {
		return { ok: false, error: 'Enter an amount for the component.' };
	}
	if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
		return {
			ok: false,
			error:
				'Enter a non-negative amount with at most two decimal places, without separators or an exponent.',
		};
	}
	let amount;
	try {
		amount = R(text);
	} catch {
		return { ok: false, error: 'Enter a valid amount.' };
	}
	if (!amount.isFinite() || amount.lt(0)) {
		return { ok: false, error: 'Enter a valid non-negative amount.' };
	}
	if (amount.gt(MAX_SLIP_COMPONENT_AMOUNT)) {
		return {
			ok: false,
			error: `Amount cannot exceed ${MAX_SLIP_COMPONENT_AMOUNT}.`,
		};
	}
	return {
		ok: true,
		amount: amount.toFixed(2),
		value: toNumber(amount.toDecimalPlaces(2)),
	};
}

/** The money columns one draft edit audits and writes. */
export interface SlipTotalsSnapshot {
	amount: number;
	total_earnings: number;
	total_deductions: number;
	net_pay: number;
	total_employer_contributions: number;
	employer_cost: number;
}

export interface SlipLineChange {
	component: SlipLineComponent;
	before: SlipTotalsSnapshot;
	after: SlipTotalsSnapshot;
	/** The five columns the UPDATE writes, in the order the caller binds them. */
	values: {
		amount: string;
		total_earnings: string;
		total_deductions: string;
		net_pay: string;
		employer_cost: string;
	};
}

const storedAmount = (slip: Record<string, unknown>, key: string): number => {
	const raw = slip?.[key];
	if (raw === null || raw === undefined || raw === '') return 0;
	const text = String(raw).trim();
	if (!/^-?\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) {
		throw new RangeError(
			`Stored Payroll Slip ${key} is not a valid amount, so the draft cannot be recomputed from its lines.`
		);
	}
	return toNumber(R(text));
};

const moneyText = (value: Decimal): string =>
	value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

export interface SlipComponentTotals {
	total_earnings: number;
	total_deductions: number;
	net_pay: number;
	total_employer_contributions: number;
	employer_cost: number;
}

/**
 * The base totals of a Payroll Slip derived from its earning and deduction
 * columns alone. Additional Salary lines are applied on top of these, so a
 * reprice or line edit can never count a reserved correction twice by reading
 * a total that already includes it.
 */
export function slipComponentTotals(
	slip: Record<string, unknown>
): SlipComponentTotals {
	const earnings = add(
		...EARNING_KEYS.map((key) => storedAmount(slip, key))
	);
	const deductions = add(
		...DEDUCTION_KEYS.map((key) => storedAmount(slip, key))
	);
	const employerContributions = add(
		storedAmount(slip, 'total_employer_contributions')
	);
	return {
		total_earnings: toNumber(
			earnings.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		),
		total_deductions: toNumber(
			deductions.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		),
		net_pay: toNumber(
			sub(earnings, deductions).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		),
		total_employer_contributions: toNumber(
			employerContributions.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		),
		employer_cost: toNumber(
			add(earnings, employerContributions).toDecimalPlaces(
				2,
				Decimal.ROUND_HALF_UP
			)
		),
	};
}

/**
 * Recompute a draft slip after exactly one stored component changes.
 *
 * Earnings are the eight earning heads. Deductions are the stored deduction
 * heads plus `lop_deduction`; `other_deductions` already contains any loan and
 * advance recovery, so the folded amounts are counted exactly once. Employer
 * contributions are a separate snapshot and stay as recorded — a line edit
 * never invents a new PF/ESIC rate — while `employer_cost` follows the edited
 * earnings total.
 */
export function recomputeSlipTotals(
	slip: Record<string, unknown>,
	componentKey: string,
	amount: unknown
): SlipLineChange {
	const component = slipLineComponent(componentKey);
	if (!component) {
		throw new RangeError(
			`Payroll Slip component "${componentKey}" is not an editable earning or deduction.`
		);
	}
	const parsed = parseSlipComponentAmount(amount);
	if (!parsed.ok) throw new RangeError(parsed.error);

	const earnings = add(
		...EARNING_KEYS.map((key) =>
			key === component.key ? parsed.amount : storedAmount(slip, key)
		)
	);
	const deductions = add(
		...DEDUCTION_KEYS.map((key) =>
			key === component.key ? parsed.amount : storedAmount(slip, key)
		)
	);
	const employerContributions = add(
		storedAmount(slip, 'total_employer_contributions')
	);
	const net = sub(earnings, deductions);
	const employerCost = add(earnings, employerContributions);

	const beforeAmount = storedAmount(slip, component.key);
	const before = {
		amount: beforeAmount,
		total_earnings: storedAmount(slip, 'total_earnings'),
		total_deductions: storedAmount(slip, 'total_deductions'),
		net_pay: storedAmount(slip, 'net_pay'),
		total_employer_contributions: toNumber(employerContributions),
		employer_cost: storedAmount(slip, 'employer_cost'),
	};
	const after = {
		amount: parsed.value,
		total_earnings: toNumber(earnings.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
		total_deductions: toNumber(deductions.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
		net_pay: toNumber(net.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
		total_employer_contributions: toNumber(
			employerContributions.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
		),
		employer_cost: toNumber(employerCost.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
	};

	return {
		component,
		before,
		after,
		values: {
			amount: parsed.amount,
			total_earnings: moneyText(earnings),
			total_deductions: moneyText(deductions),
			net_pay: moneyText(net),
			employer_cost: moneyText(employerCost),
		},
	};
}
