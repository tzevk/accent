import Decimal from 'decimal.js';

// One-time global config
Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

/**
 * Parse a DB value to a Decimal.
 * mysql2 returns DECIMAL columns as strings, so this accepts string | number | Decimal.
 * Falsy values default to 0.
 */
export const R = (v: Decimal.Value): Decimal => new Decimal(v || 0);

// ── Arithmetic ──────────────────────────────────────────────────────

export const add = (...vals: Decimal.Value[]): Decimal => {
	let sum = new Decimal(0);
	for (const v of vals) sum = sum.plus(v || 0);
	return sum;
};

export const sub = (a: Decimal.Value, b: Decimal.Value): Decimal =>
	R(a).minus(R(b));

export const mul = (a: Decimal.Value, b: Decimal.Value): Decimal =>
	R(a).times(R(b));

export const div = (a: Decimal.Value, b: Decimal.Value): Decimal =>
	R(a).div(R(b));
/**
 * amount × (percent / 100), rounded.
 * Default 2dp for money, 0dp for salary heads.
 */
export const pctOf = (
	amount: Decimal.Value,
	percent: number,
	dp = 2
): Decimal => R(amount).times(percent).div(100).toDecimalPlaces(dp);

/** Round to whole rupees (for salary components). */
export const roundR = (v: Decimal.Value): Decimal =>
	R(v).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

/** Round to whole rupees, half-up, as a JSON/DB number. */
export const round0 = (v: Decimal.Value): number => toNumber(roundR(v));

/**
 * Round half-up to the nearest step (for example TDS to the nearest ₹100).
 * Steps must be positive; zero stays zero.
 */
export const roundToNearest = (
	v: Decimal.Value,
	step: Decimal.Value = 100
): Decimal => {
	const size = R(step);
	if (!size.isFinite() || size.isZero()) {
		throw new RangeError('Rounding step must be a positive number');
	}
	return R(v).div(size).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(size);
};

// ── Comparisons ─────────────────────────────────────────────────────

export const gte = (a: Decimal.Value, b: Decimal.Value): boolean => R(a).gte(b);
export const gt = (a: Decimal.Value, b: Decimal.Value): boolean => R(a).gt(b);
export const isZero = (v: Decimal.Value): boolean => R(v).isZero();

// ── Boundary conversion ─────────────────────────────────────────────

/** Decimal → number (for DB INSERT params / JSON responses). */
export const toNumber = (d: Decimal): number => d.toNumber();

// ── Shared stored-value readers ─────────────────────────────────────

/** Round a stored money value to 2dp, half-up, without float degradation. */
export const round2 = (value: Decimal.Value): number =>
	toNumber(R(value).toDecimalPlaces(2));

/**
 * The one reader for stored money values (DECIMAL strings, numbers):
 * present amounts round half-up to 2dp; missing, blank, invalid or
 * negative values are null — never float-first, so every loader reads
 * the same DECIMAL text the same way. An explicit stored zero is 0.
 */
export function moneyOrNull(value: unknown): number | null {
	if (value === undefined || value === null || String(value).trim() === '') {
		return null;
	}
	try {
		const amount = R(value as Decimal.Value);
		return amount.isFinite() && !amount.isNegative() ? round2(amount) : null;
	} catch {
		return null;
	}
}

/** `moneyOrNull` with a zero default for summable columns. */
export const moneyOrZero = (value: unknown): number => moneyOrNull(value) ?? 0;

/** A stored 1/'1'/true/'true' profile flag; everything else is off. */
export function flagEnabled(value: unknown): boolean {
	return value === true || value === 1 || value === '1' || value === 'true';
}
