import Decimal from 'decimal.js';
import { add, div, isZero, mul, R, sub } from '@/lib/money';

/**
 * Pure Frappe-style salary component evaluation for Accent data (#501).
 *
 * Mirrors the pinned Frappe HR salary slip order
 * (`calculate_net_pay` in hrms/payroll/doctype/salary_slip/salary_slip.py):
 * earnings, gross, deductions, employer contributions, with statutory
 * stages injected after structure deductions and after structure employer
 * contributions (`apply_regional_deductions` /
 * `apply_regional_employer_contributions` hooks). Payment-day proration
 * follows `get_amount_based_on_payment_days`: the full-cycle amount
 * (`default_amount`, evaluated by the Salary Structure Assignment) times
 * `payment_days / cint(total_working_days)`, where `cint` truncates.
 *
 * Supported amounts are fixed values, restricted arithmetic formulas, and
 * hourly wages priced from submitted Payable Hours. Anything else throws
 * a named error instead of being silently mispriced. India Payroll
 * statutory rules are not ported here; callers supply those rows through
 * the `statutory` seam. Variable-based-on-taxable-salary rows are refused
 * here so their zero placeholder is never priced as a real amount;
 * `statutory-pipeline.ts` prices the single such row from the India
 * income-tax result at its structure position.
 */

type DecimalInput = string | number;
type Amount = ReturnType<typeof R>;

/**
 * Frappe system rounding methods. `bankers-legacy` is the Frappe default
 * when no method is set: half-to-even at precision 0, halves toward +inf
 * (floor + 1) at higher precision. `bankers` is proper half-to-even.
 * `commercial` rounds halves away from zero.
 */
export type PayrollRoundingMode = 'bankers-legacy' | 'bankers' | 'commercial';

/** Submitted Payable Hours evidence; `missing` and `unavailable` block. */
export type SubmittedPayableHours =
	| Readonly<{ state: 'submitted'; hours: DecimalInput }>
	| Readonly<{ state: 'missing' }>
	| Readonly<{ state: 'unavailable' }>;

export type PayBasis =
	| Readonly<{ kind: 'monthly' }>
	| Readonly<{
			kind: 'hourly';
			agreedHourlyWage: DecimalInput;
			submittedPayableHours: SubmittedPayableHours;
	  }>;

export type ComponentAmount =
	| Readonly<{ kind: 'fixed'; value: DecimalInput }>
	| Readonly<{ kind: 'formula'; expression: string }>
	| Readonly<{ kind: 'hourly' }>;

export type PayrollComponent = Readonly<{
	/** Frappe component abbreviation; formulas reference rows by this code. */
	code: string;
	amount: ComponentAmount;
	dependsOnPaymentDays: boolean;
	/**
	 * Salary Component master flag. When present it overwrites
	 * `dependsOnPaymentDays`, mirroring Frappe
	 * `SalaryStructure.set_missing_values`, which copies the master flag onto
	 * every structure row so a conflicting structure flag does not survive.
	 */
	masterDependsOnPaymentDays?: boolean;
	excludeFromTotal: boolean;
	/** Reference-only row: never a payable line, never in totals or CTC. */
	statistical: boolean;
	removeIfZero: boolean;
	roundToInteger: boolean;
	/** Decimal places for this component amount, as in Frappe Salary Detail. */
	precision: number;
	/** Restricted condition expression; a false condition omits the row. */
	condition?: string;
	/**
	 * Tax-stage variable components are owned by the statutory pipeline
	 * (`statutory-pipeline.ts`); this calculator refuses them so a tax row
	 * is never silently priced from its placeholder.
	 */
	variableBasedOnTaxableSalary?: boolean;
}>;

export type PayrollCalculationInput = Readonly<{
	pay: PayBasis;
	paymentDays: DecimalInput;
	totalWorkingDays: DecimalInput;
	/**
	 * Frappe slip `leave_without_pay` for this period; formulas and conditions
	 * may reference it as `leave_without_pay`. Defaults to 0. The full-cycle
	 * (assignment) context always seeds it at 0, as Frappe SSA evaluation does.
	 */
	leaveWithoutPay?: DecimalInput;
	/** Frappe system rounding method; pass the site setting explicitly. */
	rounding: PayrollRoundingMode;
	components: Readonly<{
		earnings?: readonly PayrollComponent[];
		deductions?: readonly PayrollComponent[];
		employerContributions?: readonly PayrollComponent[];
	}>;
	/**
	 * Seam for the statutory stage (India Payroll in a later slice).
	 * Deductions run after structure deductions; employer contributions
	 * run after structure employer contributions, matching Frappe hooks.
	 */
	statutory?: Readonly<{
		deductions?: readonly PayrollComponent[];
		employerContributions?: readonly PayrollComponent[];
	}>;
}>;

export type PayrollComponentLine = Readonly<{
	code: string;
	amount: Amount;
	/** Full-cycle amount before payment-day proration (Frappe default_amount). */
	defaultAmount: Amount;
	excludeFromTotal: boolean;
}>;

export type PayrollCalculationResult = Readonly<{
	earnings: PayrollComponentLine[];
	deductions: PayrollComponentLine[];
	employerContributions: PayrollComponentLine[];
	statisticalComponents: ReadonlyArray<
		Readonly<{ code: string; amount: Amount }>
	>;
	grossPay: Amount;
	totalDeductions: Amount;
	netPay: Amount;
	roundedNetPay: Amount;
	/** Sum of employer contribution lines, as in the SSA CTC breakdown. */
	employerContributionTotal: Amount;
	/**
	 * Per-period CTC analog of `calculate_ctc_and_gross`: every earning
	 * line (including total-excluded rows) plus employer contributions,
	 * before annualisation by payroll frequency.
	 */
	periodCtc: Amount;
}>;

const RESERVED_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
	'leave_without_pay',
]);
const CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const KEYWORDS = new Set(['and', 'or', 'not']);
const SUPPORTED_FUNCTIONS = new Set(['min', 'max', 'ceil', 'floor']);

function decimal(value: DecimalInput, label: string): Amount {
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error(`Invalid ${label}`);
		return R(value);
	}
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
		throw new Error(`Missing or invalid ${label}`);
	}
	return R(value);
}

function roundTo(
	amount: Amount,
	places: number,
	mode: PayrollRoundingMode
): Amount {
	if (mode === 'commercial') {
		return amount.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
	}
	if (mode === 'bankers') {
		return amount.toDecimalPlaces(places, Decimal.ROUND_HALF_EVEN);
	}
	// bankers-legacy (_bankers_rounding_legacy in frappe.utils.data):
	// precision 0 ties go to the even neighbour; at higher precision a
	// scaled tie goes to floor + 1.
	if (places === 0) {
		return amount.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN);
	}
	const multiplier = R(10).pow(places);
	const scaled = mul(amount, multiplier);
	const floor = scaled.floor();
	const result = scaled.minus(floor).eq(R('0.5')) ? add(floor, R(1)) : scaled;
	return div(result, multiplier).toDecimalPlaces(
		places,
		Decimal.ROUND_HALF_EVEN
	);
}

/** Shared Frappe rounding for the statutory stage (same modes as above). */
export const roundPayrollAmount = roundTo;

// ── Restricted expression evaluator ───────────────────────────────────
// Frappe evaluates admin-authored Python via `_safe_eval`
// (hrms/payroll/utils.py). This parser accepts only the arithmetic subset
// below and rejects everything else by name; there is no dynamic eval.

type Token =
	| Readonly<{ type: 'number'; value: string }>
	| Readonly<{ type: 'ident'; value: string }>
	| Readonly<{ type: 'op'; value: string }>
	| Readonly<{ type: 'lparen' | 'rparen' | 'comma' }>;

function tokenize(expression: string, label: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	while (index < expression.length) {
		const rest = expression.slice(index);
		const char = rest[0] ?? '';
		if (/\s/.test(char)) {
			index += 1;
			continue;
		}
		const number = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(rest);
		if (number) {
			tokens.push({ type: 'number', value: number[0] });
			index += number[0].length;
			continue;
		}
		const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
		if (ident) {
			tokens.push({ type: 'ident', value: ident[0] });
			index += ident[0].length;
			continue;
		}
		const two = rest.slice(0, 2);
		if (two === '>=' || two === '<=' || two === '==' || two === '!=') {
			tokens.push({ type: 'op', value: two });
			index += 2;
			continue;
		}
		if ('+-*/<>'.includes(char)) {
			tokens.push({ type: 'op', value: char });
			index += 1;
			continue;
		}
		if (char === '(') tokens.push({ type: 'lparen' });
		else if (char === ')') tokens.push({ type: 'rparen' });
		else if (char === ',') tokens.push({ type: 'comma' });
		else {
			throw new Error(
				`Unsupported character "${char}" in ${label}: only numbers, references, + - * / and parentheses are supported`
			);
		}
		index += 1;
	}
	return tokens;
}

class ExpressionParser {
	readonly #tokens: Token[];
	readonly #context: ReadonlyMap<string, Amount>;
	readonly #label: string;
	readonly #mode: 'formula' | 'condition';
	#position = 0;
	// True while parsing a dead `and`/`or` branch: tokens are consumed so the
	// expression stays aligned, but references and divisions are not evaluated,
	// matching Python short-circuit semantics in Frappe `_safe_eval`.
	#suppressed = false;

	constructor(
		expression: string,
		context: ReadonlyMap<string, Amount>,
		label: string,
		mode: 'formula' | 'condition'
	) {
		this.#tokens = tokenize(expression, label);
		this.#context = context;
		this.#label = label;
		this.#mode = mode;
	}

	get exhausted(): boolean {
		return this.#position >= this.#tokens.length;
	}

	#peek(): Token | undefined {
		return this.#tokens[this.#position];
	}

	#advance(): Token | undefined {
		const token = this.#tokens[this.#position];
		this.#position += 1;
		return token;
	}

	#isOp(...values: string[]): string | null {
		const token = this.#peek();
		return token?.type === 'op' && values.includes(token.value)
			? token.value
			: null;
	}

	#isKeyword(word: string): boolean {
		const token = this.#peek();
		return token?.type === 'ident' && token.value === word;
	}

	#expect(type: Token['type']): void {
		const token = this.#advance();
		if (token?.type !== type) {
			throw new Error(
				`Malformed ${this.#label}: expected ${type === 'rparen' ? '")"' : type} but found ${token ? token.type : 'end of expression'}`
			);
		}
	}

	evaluateArithmetic(): Amount {
		let value = this.#parseTerm();
		for (;;) {
			const op = this.#isOp('+', '-');
			if (!op) return value;
			this.#advance();
			const right = this.#parseTerm();
			value = op === '+' ? add(value, right) : sub(value, right);
		}
	}

	evaluateCondition(): boolean {
		const value = this.#parseOr();
		if (!this.exhausted) {
			throw new Error(
				`Malformed ${this.#label}: unexpected trailing tokens after condition`
			);
		}
		return value;
	}

	#parseSuppressed(parse: () => unknown): void {
		const previous = this.#suppressed;
		this.#suppressed = true;
		try {
			parse();
		} finally {
			this.#suppressed = previous;
		}
	}

	#parseOr(): boolean {
		let value = this.#parseAnd();
		while (this.#isKeyword('or')) {
			this.#advance();
			if (value) {
				this.#parseSuppressed(() => this.#parseAnd());
			} else {
				value = this.#parseAnd();
			}
		}
		return value;
	}

	#parseAnd(): boolean {
		let value = this.#parseNot();
		while (this.#isKeyword('and')) {
			this.#advance();
			if (!value) {
				this.#parseSuppressed(() => this.#parseNot());
			} else {
				value = this.#parseNot();
			}
		}
		return value;
	}

	#parseNot(): boolean {
		if (this.#isKeyword('not')) {
			this.#advance();
			return !this.#parseNot();
		}
		return this.#parseComparison();
	}

	#parseComparison(): boolean {
		const left = this.evaluateArithmetic();
		const op = this.#isOp('>', '>=', '<', '<=', '==', '!=');
		if (!op) return !isZero(left);
		this.#advance();
		const right = this.evaluateArithmetic();
		switch (op) {
			case '>':
				return left.gt(right);
			case '>=':
				return left.gte(right);
			case '<':
				return left.lt(right);
			case '<=':
				return left.lte(right);
			case '==':
				return left.eq(right);
			default:
				return !left.eq(right);
		}
	}

	#parseTerm(): Amount {
		let value = this.#parseFactor();
		for (;;) {
			const op = this.#isOp('*', '/');
			if (!op) return value;
			this.#advance();
			const right = this.#parseFactor();
			if (op === '*') {
				value = mul(value, right);
			} else if (this.#suppressed) {
				value = R(0);
			} else {
				if (isZero(right)) {
					throw new Error(`Division by zero in ${this.#label}`);
				}
				value = div(value, right);
			}
		}
	}

	#parseFactor(): Amount {
		const op = this.#isOp('+', '-');
		if (op) {
			this.#advance();
			const value = this.#parseFactor();
			return op === '-' ? value.negated() : value;
		}
		return this.#parsePrimary();
	}

	#parsePrimary(): Amount {
		const token = this.#advance();
		if (!token) {
			throw new Error(`Malformed ${this.#label}: unexpected end of expression`);
		}
		if (token.type === 'number') return R(token.value);
		if (token.type === 'lparen') {
			if (this.#mode === 'condition') {
				const value = this.#parseOr();
				this.#expect('rparen');
				return R(value ? 1 : 0);
			}
			const value = this.evaluateArithmetic();
			this.#expect('rparen');
			return value;
		}
		if (token.type !== 'ident') {
			throw new Error(`Malformed ${this.#label}: unexpected ${token.type}`);
		}
		if (KEYWORDS.has(token.value)) {
			throw new Error(
				`Unsupported keyword "${token.value}" in ${this.#label}: conditions support and/or/not, formulas do not`
			);
		}
		if (this.#peek()?.type === 'lparen') {
			return this.#parseCall(token.value);
		}
		const value = this.#context.get(token.value);
		if (value === undefined) {
			if (this.#suppressed) return R(0);
			throw new Error(`Unknown reference "${token.value}" in ${this.#label}`);
		}
		return value;
	}

	#parseCall(name: string): Amount {
		if (!this.#suppressed && !SUPPORTED_FUNCTIONS.has(name)) {
			throw new Error(
				`Unsupported function "${name}" in ${this.#label}: supported functions are min, max, ceil, floor`
			);
		}
		this.#expect('lparen');
		const args: Amount[] = [this.evaluateArithmetic()];
		while (this.#peek()?.type === 'comma') {
			this.#advance();
			args.push(this.evaluateArithmetic());
		}
		this.#expect('rparen');
		if (this.#suppressed) return R(0);
		const [first] = args;
		if (name === 'ceil' || name === 'floor') {
			if (args.length !== 1 || first === undefined) {
				throw new Error(
					`Unsupported ${name} call in ${this.#label}: ${name} takes exactly one argument`
				);
			}
			return name === 'ceil' ? first.ceil() : first.floor();
		}
		return args.reduce((best, value) =>
			name === 'min' ? Decimal.min(best, value) : Decimal.max(best, value)
		);
	}
}

function evaluateFormula(
	expression: string,
	context: ReadonlyMap<string, Amount>,
	code: string
): Amount {
	if (typeof expression !== 'string' || !expression.trim()) {
		throw new Error(`Missing formula for component ${code}`);
	}
	const parser = new ExpressionParser(
		expression,
		context,
		`formula for ${code}`,
		'formula'
	);
	const value = parser.evaluateArithmetic();
	if (!parser.exhausted) {
		throw new Error(
			`Malformed formula for ${code}: unexpected trailing tokens in "${expression}"`
		);
	}
	return value;
}

function evaluateCondition(
	condition: string,
	context: ReadonlyMap<string, Amount>,
	code: string
): boolean {
	const parser = new ExpressionParser(
		condition,
		context,
		`condition for ${code}`,
		'condition'
	);
	return parser.evaluateCondition();
}

export type PayrollExpressionMode = 'formula' | 'condition';

/**
 * Review-time validation on the calculator's own restricted grammar (#501).
 *
 * Reuses the tokenizer and parser above — there is no second expression
 * language and no dynamic evaluation. References are checked strictly: an
 * unknown identifier anywhere (including a branch the runtime parser would
 * short-circuit for the dummy values below) is rejected, as are unsupported
 * functions and keywords in formulas. A parse pass with dummy values (every
 * allowed reference = 1, `leave_without_pay` = 0 as in the full-cycle
 * context) then proves the expression is well-formed and catches literal
 * division by zero. Value-dependent failures (for example a divisor that is
 * zero only for a particular period) can only surface when the component is
 * priced; this check never prices pay.
 */
export function validatePayrollComponentExpression(input: {
	code: string;
	expression: string;
	mode: PayrollExpressionMode;
	/** Component codes the expression may reference at its evaluation point. */
	references: readonly string[];
}): void {
	const { code, expression, mode } = input;
	const label = `${mode} for ${code}`;
	if (typeof expression !== 'string' || !expression.trim()) {
		throw new Error(`Missing ${mode} for component ${code}`);
	}
	const contextReferences = new Set([
		'payment_days',
		'total_working_days',
		'gross_pay',
		'leave_without_pay',
		...input.references,
	]);
	const tokens = tokenize(expression, label);
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token || token.type !== 'ident') continue;
		const next = tokens[index + 1];
		if (next?.type === 'lparen') {
			if (!SUPPORTED_FUNCTIONS.has(token.value)) {
				throw new Error(
					`Unsupported function "${token.value}" in ${label}: supported functions are min, max, ceil, floor`
				);
			}
			continue;
		}
		if (KEYWORDS.has(token.value)) {
			if (mode === 'formula') {
				throw new Error(
					`Unsupported keyword "${token.value}" in ${label}: conditions support and/or/not, formulas do not`
				);
			}
			continue;
		}
		if (!contextReferences.has(token.value)) {
			throw new Error(`Unknown reference "${token.value}" in ${label}`);
		}
	}
	const context = new Map<string, Amount>();
	for (const reference of contextReferences) {
		context.set(reference, reference === 'leave_without_pay' ? R(0) : R(1));
	}
	const parser = new ExpressionParser(expression, context, label, mode);
	if (mode === 'condition') {
		parser.evaluateCondition();
		return;
	}
	parser.evaluateArithmetic();
	if (!parser.exhausted) {
		throw new Error(
			`Malformed formula for ${code}: unexpected trailing tokens in "${expression}"`
		);
	}
}

// ── Component evaluation ──────────────────────────────────────────────

type SectionName = 'earnings' | 'deductions' | 'employerContributions';

type SectionOutput = Readonly<{
	lines: PayrollComponentLine[];
	/** Full-cycle payable total, used to seed gross_pay in the default context. */
	defaultPayableTotal: Amount;
}>;

export function calculatePayrollComponents(
	input: PayrollCalculationInput
): PayrollCalculationResult {
	const paymentDays = decimal(input.paymentDays, 'payment days');
	const totalWorkingDays = decimal(
		input.totalWorkingDays,
		'total working days'
	);
	const leaveWithoutPay =
		input.leaveWithoutPay === undefined
			? R(0)
			: decimal(input.leaveWithoutPay, 'leave without pay');
	if (leaveWithoutPay.lt(0)) {
		throw new Error('Invalid leave without pay: must not be negative');
	}
	if (
		paymentDays.lt(0) ||
		totalWorkingDays.lt(0) ||
		paymentDays.gt(totalWorkingDays)
	) {
		throw new Error('Payment days must be between zero and total working days');
	}
	if (
		input.rounding !== 'bankers-legacy' &&
		input.rounding !== 'bankers' &&
		input.rounding !== 'commercial'
	) {
		throw new Error(`Unsupported rounding mode: ${String(input.rounding)}`);
	}
	const mode = input.rounding;
	// Frappe casts the denominator with cint, even for a half-day holiday.
	const denominator = totalWorkingDays.trunc();

	const pay = input.pay;
	const payKind: string = pay.kind;
	if (payKind !== 'monthly' && payKind !== 'hourly') {
		throw new Error(`Unsupported pay basis: ${payKind}`);
	}

	function hourlyAmount(code: string): Amount {
		if (pay.kind !== 'hourly') {
			throw new Error(
				`Hourly component ${code} requires an hourly pay basis with an agreed hourly wage`
			);
		}
		const wage = decimal(pay.agreedHourlyWage, 'agreed hourly wage');
		if (wage.lt(0)) {
			throw new Error('Invalid agreed hourly wage: must not be negative');
		}
		const submitted = pay.submittedPayableHours;
		if (!submitted || submitted.state === 'missing') {
			throw new Error(
				`Missing submitted Payable Hours for hourly component ${code}: no submitted Timesheet for this period`
			);
		}
		if (submitted.state === 'unavailable') {
			throw new Error(
				`Submitted Payable Hours unavailable for hourly component ${code}: the submitted Timesheet read failed`
			);
		}
		if (submitted.state !== 'submitted') {
			throw new Error(
				`Unsupported submitted Payable Hours state for hourly component ${code}`
			);
		}
		const hours = decimal(
			submitted.hours,
			`submitted Payable Hours for ${code}`
		);
		if (hours.lt(0)) {
			throw new Error(
				`Invalid submitted Payable Hours for ${code}: must not be negative`
			);
		}
		return mul(wage, hours);
	}

	function prorate(
		defaultAmount: Amount,
		code: string,
		precision: number
	): Amount {
		if (isZero(denominator)) {
			if (isZero(paymentDays)) return R(0);
			throw new Error(
				`Cannot prorate ${code}: total working days rounds to zero`
			);
		}
		return roundTo(
			div(mul(defaultAmount, paymentDays), denominator),
			precision,
			mode
		);
	}

	const actualContext = new Map<string, Amount>([
		['payment_days', paymentDays],
		['total_working_days', totalWorkingDays],
		['gross_pay', R(0)],
		['leave_without_pay', leaveWithoutPay],
	]);
	const defaultContext = new Map<string, Amount>([
		['payment_days', totalWorkingDays],
		['total_working_days', totalWorkingDays],
		['gross_pay', R(0)],
		// SSA full-cycle evaluation seeds leave_without_pay at 0.
		['leave_without_pay', R(0)],
	]);
	const seenCodes = new Set<string>();
	const statisticalComponents: Array<
		Readonly<{ code: string; amount: Amount }>
	> = [];

	function processSection(
		components: readonly PayrollComponent[] | undefined,
		section: SectionName
	): SectionOutput {
		const lines: PayrollComponentLine[] = [];
		let defaultPayableTotal = R(0);

		for (const component of components ?? []) {
			if (!component || typeof component !== 'object') {
				throw new Error(`Invalid component in ${section} section`);
			}
			const { code } = component;
			if (typeof code !== 'string' || !CODE_PATTERN.test(code)) {
				throw new Error(`Missing or invalid component code: ${String(code)}`);
			}
			if (RESERVED_CODES.has(code)) {
				throw new Error(`Component code ${code} is reserved for a slip field`);
			}
			if (seenCodes.has(code)) {
				throw new Error(`Duplicate component code: ${code}`);
			}
			seenCodes.add(code);
			if (
				!Number.isInteger(component.precision) ||
				component.precision < 0 ||
				component.precision > 6
			) {
				throw new Error(
					`Invalid precision for component ${code}: ${String(component.precision)}`
				);
			}
			if (component.variableBasedOnTaxableSalary) {
				throw new Error(
					`Component ${code} is variableBasedOnTaxableSalary: taxable-salary tax components belong to the statutory stage`
				);
			}
			if (
				component.masterDependsOnPaymentDays !== undefined &&
				typeof component.masterDependsOnPaymentDays !== 'boolean'
			) {
				throw new Error(
					`Invalid masterDependsOnPaymentDays for component ${code}`
				);
			}
			const dependsOnPaymentDays =
				component.masterDependsOnPaymentDays ?? component.dependsOnPaymentDays;

			const condition = component.condition;
			if (condition !== undefined && typeof condition !== 'string') {
				throw new Error(`Invalid condition for component ${code}`);
			}
			if (
				condition !== undefined &&
				condition.trim() !== '' &&
				!evaluateCondition(condition, actualContext, code)
			) {
				// Frappe seeds every component abbreviation at 0 in slip data,
				// so later formulas read an omitted row as zero. Its SSA
				// full-cycle default is still evaluated when the condition
				// passes in that context (e.g. leave_without_pay is 0 there).
				actualContext.set(code, R(0));
				let omittedDefault = R(0);
				const omittedAmount = component.amount;
				if (
					evaluateCondition(condition, defaultContext, code) &&
					omittedAmount &&
					typeof omittedAmount === 'object'
				) {
					if (omittedAmount.kind === 'fixed') {
						omittedDefault = decimal(omittedAmount.value, `${code} amount`);
					} else if (omittedAmount.kind === 'formula') {
						omittedDefault = roundTo(
							evaluateFormula(omittedAmount.expression, defaultContext, code),
							component.precision,
							mode
						);
					}
					// Hourly rows have no SSA row; their default stays 0 and
					// submitted hours are not priced for an omitted row.
				}
				defaultContext.set(code, omittedDefault);
				continue;
			}

			const amount = component.amount;
			if (!amount || typeof amount !== 'object') {
				throw new Error(`Missing amount kind for component ${code}`);
			}
			const amountKind: string = amount.kind;
			let actualRaw: Amount;
			let defaultRaw: Amount;
			switch (amount.kind) {
				case 'fixed': {
					actualRaw = decimal(amount.value, `${code} amount`);
					defaultRaw = actualRaw;
					break;
				}
				case 'formula': {
					actualRaw = roundTo(
						evaluateFormula(amount.expression, actualContext, code),
						component.precision,
						mode
					);
					const defaultConditionMet =
						condition === undefined ||
						condition.trim() === '' ||
						evaluateCondition(condition, defaultContext, code);
					defaultRaw = defaultConditionMet
						? roundTo(
								evaluateFormula(amount.expression, defaultContext, code),
								component.precision,
								mode
							)
						: R(0);
					break;
				}
				case 'hourly': {
					if (section !== 'earnings') {
						throw new Error(
							`Hourly component ${code} is unsupported in ${section}: hourly wages are earnings`
						);
					}
					if (component.statistical) {
						throw new Error(
							`Hourly component ${code} is unsupported as a statistical component`
						);
					}
					if (dependsOnPaymentDays) {
						throw new Error(
							`Hourly component ${code} must not depend on payment days: submitted Payable Hours already price the period`
						);
					}
					actualRaw = hourlyAmount(code);
					defaultRaw = actualRaw;
					break;
				}
				default:
					throw new Error(
						`Unsupported amount kind for component ${code}: ${amountKind}`
					);
			}

			if (component.statistical) {
				// Frappe statistical rows update reference data only; the
				// prorated (when dependent) value feeds later formulas.
				const contextAmount = dependsOnPaymentDays
					? prorate(actualRaw, code, component.precision)
					: actualRaw;
				actualContext.set(code, contextAmount);
				defaultContext.set(code, defaultRaw);
				statisticalComponents.push({ code, amount: contextAmount });
				continue;
			}

			let finalAmount = dependsOnPaymentDays
				? prorate(defaultRaw, code, component.precision)
				: actualRaw;
			if (component.roundToInteger) {
				finalAmount = roundTo(finalAmount, 0, mode);
			}
			finalAmount = roundTo(finalAmount, component.precision, mode);

			actualContext.set(code, finalAmount);
			defaultContext.set(code, defaultRaw);
			if (section === 'earnings' && !component.excludeFromTotal) {
				defaultPayableTotal = add(defaultPayableTotal, defaultRaw);
			}
			if (component.removeIfZero && isZero(finalAmount)) continue;
			lines.push({
				code,
				amount: finalAmount,
				defaultAmount: defaultRaw,
				excludeFromTotal: component.excludeFromTotal,
			});
		}
		return { lines, defaultPayableTotal };
	}

	const earnings = processSection(input.components.earnings, 'earnings');
	const grossPay = add(
		...earnings.lines
			.filter((line) => !line.excludeFromTotal)
			.map((line) => line.amount)
	);
	actualContext.set('gross_pay', grossPay);
	defaultContext.set('gross_pay', earnings.defaultPayableTotal);

	const structureDeductions = processSection(
		input.components.deductions,
		'deductions'
	);
	const statutoryDeductions = processSection(
		input.statutory?.deductions,
		'deductions'
	);
	const deductions = [
		...structureDeductions.lines,
		...statutoryDeductions.lines,
	];

	const structureEmployer = processSection(
		input.components.employerContributions,
		'employerContributions'
	);
	const statutoryEmployer = processSection(
		input.statutory?.employerContributions,
		'employerContributions'
	);
	const employerContributions = [
		...structureEmployer.lines,
		...statutoryEmployer.lines,
	];

	const totalDeductions = add(
		...deductions
			.filter((line) => !line.excludeFromTotal)
			.map((line) => line.amount)
	);
	const netPay = sub(grossPay, totalDeductions);
	const employerContributionTotal = add(
		...employerContributions.map((line) => line.amount)
	);

	return {
		earnings: earnings.lines,
		deductions,
		employerContributions,
		statisticalComponents,
		grossPay,
		totalDeductions,
		netPay,
		roundedNetPay: roundTo(netPay, 0, mode),
		employerContributionTotal,
		periodCtc: add(
			...earnings.lines.map((line) => line.amount),
			employerContributionTotal
		),
	};
}
