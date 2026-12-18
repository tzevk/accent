import Decimal from 'decimal.js';
import { R, add, div, mul, sub, toNumber } from './money';

/**
 * Pure Frappe-shaped salary component calculation (HRMS 5853ecb / India Payroll
 * 6af2054 semantics, reimplemented independently for Accent data).
 *
 * Components are evaluated in source order, earnings first, then deductions,
 * then employer contributions, against two contexts like the sibling slip:
 * `data` (payment-days prorated amounts, drives `amount`) and `defaultData`
 * (full-cycle amounts, drives `defaultAmount`). A component whose formula
 * references a payment-days component therefore inherits its proration; a
 * component that itself depends on payment days is prorated from its full-cycle
 * default amount. Statistical components are evaluated into the contexts but
 * never returned as rows. Formulas/conditions are parsed by the small explicit
 * parser below — no eval.
 */

export interface FrappeComponent {
	name: string;
	abbreviation: string;
	type: 'earning' | 'deduction' | 'employer';
	amount?: number;
	formula?: string;
	condition?: string;
	/** Sibling Salary Component default is 1: undefined means true. */
	dependsOnPaymentDays?: boolean;
	roundToInteger?: boolean;
	statistical?: boolean;
	excludeFromTotal?: boolean;
	/** Sibling Salary Component default is 1: undefined means true. */
	taxable?: boolean;
}

export type FrappePayTerms = (
	| { basis: 'monthly' }
	| {
			basis: 'timesheet';
			hourlyRate: number;
			hourlyComponent: string;
			hourlyDependsOnPaymentDays?: boolean;
	  }
) & {
	components: FrappeComponent[];
	/** JSON-compatible formula context (employee/assignment style fields). */
	variables?: Record<string, string | number | boolean>;
};

export interface FrappeComponentAmount {
	name: string;
	abbreviation: string;
	amount: number;
	defaultAmount: number;
	excludeFromTotal: boolean;
	taxable: boolean;
}

/**
 * `LEGACY_BANKERS` replicates the sibling default (`Banker's Rounding
 * (legacy)`): at precision 0 ties go to even; at precision > 0 a scaled tie
 * goes to floor+1 (positive ties half-up, negative ties toward +inf).
 * `BANKERS`/`HALF_EVEN` is the pure half-even alternative; `HALF_UP` matches
 * the sibling "Commercial Rounding" setting and Accent's money.ts default.
 */
export type FrappeRoundingMode =
	| 'LEGACY_BANKERS'
	| 'BANKERS'
	| 'HALF_EVEN'
	| 'HALF_UP'
	| 'HALF_DOWN'
	| 'DOWN'
	| 'UP'
	| 'CEILING'
	| 'FLOOR';

export interface FrappeComponentOptions {
	precision?: number;
	rounding?: FrappeRoundingMode;
}

export interface CalculateFrappeComponentsInput {
	terms: FrappePayTerms;
	totalWorkingDays: number;
	paymentDays: number;
	partialEmployment: boolean;
	payableHours?: number;
	/** Sets reserved formula variable `leave_without_pay`; defaults to totalWorkingDays - paymentDays. */
	unpaidDays?: number;
	/** Merged over terms.variables for this calculation. */
	variables?: Record<string, string | number | boolean>;
	options?: FrappeComponentOptions;
}

export interface CalculateFrappeComponentsResult {
	earnings: FrappeComponentAmount[];
	deductions: FrappeComponentAmount[];
	employerContributions: FrappeComponentAmount[];
	grossPay: number;
}

const RESERVED_VARIABLES: Record<string, true> = {
	payment_days: true,
	total_working_days: true,
	gross_pay: true,
	leave_without_pay: true,
	total_working_hours: true,
	payable_hours: true,
	hour_rate: true,
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ── Rounding ────────────────────────────────────────────────────────

function legacyBankers(value: Decimal, precision: number): Decimal {
	const factor = new Decimal(10).pow(precision);
	const scaled = (precision ? value.times(factor) : value).toDecimalPlaces(
		8,
		Decimal.ROUND_HALF_EVEN
	);
	const floorNum = scaled.toDecimalPlaces(0, Decimal.ROUND_FLOOR);
	const frac = scaled.minus(floorNum);
	const half = new Decimal('0.5');
	let resultScaled: Decimal;
	if (frac.equals(half)) {
		if (precision === 0) {
			resultScaled = floorNum.mod(2).equals(0) ? floorNum : floorNum.plus(1);
		} else {
			resultScaled = floorNum.plus(1);
		}
	} else {
		resultScaled = scaled.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN);
	}
	return precision ? resultScaled.div(factor) : resultScaled;
}

function roundDecimal(
	value: Decimal,
	dp: number,
	mode: FrappeRoundingMode
): Decimal {
	switch (mode) {
		case 'LEGACY_BANKERS':
			return legacyBankers(value, dp);
		case 'BANKERS':
		case 'HALF_EVEN':
			return value.toDecimalPlaces(dp, Decimal.ROUND_HALF_EVEN);
		case 'HALF_UP':
			return value.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);
		case 'HALF_DOWN':
			return value.toDecimalPlaces(dp, Decimal.ROUND_HALF_DOWN);
		case 'DOWN':
			return value.toDecimalPlaces(dp, Decimal.ROUND_DOWN);
		case 'UP':
			return value.toDecimalPlaces(dp, Decimal.ROUND_UP);
		case 'CEILING':
			return value.toDecimalPlaces(dp, Decimal.ROUND_CEIL);
		case 'FLOOR':
			return value.toDecimalPlaces(dp, Decimal.ROUND_FLOOR);
	}
}

// ── Formula parser (explicit, no eval) ──────────────────────────────

type FormulaValue =
	| Decimal
	| string
	| boolean
	| null
	| FormulaValue[]
	| Map<string, FormulaValue>;

type AstNode =
	| { kind: 'number'; value: Decimal }
	| { kind: 'string'; value: string }
	| { kind: 'boolean'; value: boolean }
	| { kind: 'null' }
	| { kind: 'identifier'; name: string }
	| { kind: 'unary'; op: '-' | '+' | 'not'; operand: AstNode }
	| { kind: 'binary'; op: string; left: AstNode; right: AstNode }
	| {
			kind: 'conditional';
			condition: AstNode;
			thenBranch: AstNode;
			elseBranch: AstNode;
	  }
	| { kind: 'call'; name: string; args: AstNode[] }
	| { kind: 'list'; items: AstNode[] }
	| { kind: 'dict'; entries: Array<[AstNode, AstNode]> };

interface Token {
	type: 'number' | 'string' | 'identifier' | 'op' | 'eof';
	value: string;
	pos: number;
}

const MULTI_OPS = ['**', '//', '==', '!=', '<=', '>=', '&&', '||'];
const SINGLE_OPS = '+-*/%<>()[]{},:.?!';

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
			i++;
			continue;
		}
		const rest = source.slice(i);
		const multi = MULTI_OPS.find((op) => rest.startsWith(op));
		if (multi) {
			tokens.push({ type: 'op', value: multi, pos: i });
			i += multi.length;
			continue;
		}
		if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
			const m = /^(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/.exec(rest);
			if (!m) throw new Error(`Syntax error at position ${i}: invalid number`);
			tokens.push({ type: 'number', value: m[0], pos: i });
			i += m[0].length;
			continue;
		}
		if (ch === "'" || ch === '"') {
			let j = i + 1;
			let text = '';
			let closed = false;
			while (j < source.length) {
				const c = source[j];
				if (c === '\\') {
					const esc = source[j + 1];
					if (esc === 'n') text += '\n';
					else if (esc === 't') text += '\t';
					else if (esc === 'r') text += '\r';
					else if (esc === '0') text += '\0';
					else if (
						esc === 'x' &&
						/^[0-9a-fA-F]{2}$/.test(source.slice(j + 2, j + 4))
					) {
						text += String.fromCharCode(
							parseInt(source.slice(j + 2, j + 4), 16)
						);
						j += 2;
					} else if (
						esc === 'u' &&
						/^[0-9a-fA-F]{4}$/.test(source.slice(j + 2, j + 6))
					) {
						text += String.fromCharCode(
							parseInt(source.slice(j + 2, j + 6), 16)
						);
						j += 4;
					} else if (esc !== undefined) text += esc;
					j += 2;
					continue;
				}
				if (c === ch) {
					closed = true;
					j++;
					break;
				}
				text += c;
				j++;
			}
			if (!closed)
				throw new Error(`Syntax error at position ${i}: unterminated string`);
			tokens.push({ type: 'string', value: text, pos: i });
			i = j;
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
			if (!m)
				throw new Error(`Syntax error at position ${i}: invalid identifier`);
			tokens.push({ type: 'identifier', value: m[0], pos: i });
			i += m[0].length;
			continue;
		}
		if (SINGLE_OPS.includes(ch)) {
			tokens.push({ type: 'op', value: ch, pos: i });
			i++;
			continue;
		}
		throw new Error(
			`Syntax error at position ${i}: unexpected character "${ch}"`
		);
	}
	tokens.push({ type: 'eof', value: '', pos: source.length });
	return tokens;
}

class Parser {
	private pos = 0;
	constructor(
		private tokens: Token[],
		private source: string
	) {}

	private peek(offset = 0): Token {
		return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
	}
	private next(): Token {
		return this.tokens[this.pos++];
	}
	private error(message: string): Error {
		const t = this.peek();
		return new Error(
			`Syntax error at position ${t.pos} in "${this.source}": ${message}`
		);
	}
	private atOp(value: string): boolean {
		const t = this.peek();
		return t.type === 'op' && t.value === value;
	}
	private atIdent(value: string): boolean {
		const t = this.peek();
		return t.type === 'identifier' && t.value === value;
	}
	private expectOp(value: string): void {
		if (!this.atOp(value)) throw this.error(`expected "${value}"`);
		this.next();
	}

	parse(): AstNode {
		const node = this.parseConditional();
		if (this.peek().type !== 'eof')
			throw this.error('unexpected trailing input');
		return node;
	}

	private parseConditional(): AstNode {
		const base = this.parseOr();
		if (this.atIdent('if')) {
			this.next();
			const condition = this.parseOr();
			if (!this.atIdent('else')) throw this.error('expected "else"');
			this.next();
			const elseBranch = this.parseConditional();
			return { kind: 'conditional', condition, thenBranch: base, elseBranch };
		}
		if (this.atOp('?')) {
			this.next();
			const thenBranch = this.parseConditional();
			this.expectOp(':');
			const elseBranch = this.parseConditional();
			return { kind: 'conditional', condition: base, thenBranch, elseBranch };
		}
		return base;
	}

	private parseOr(): AstNode {
		let left = this.parseAnd();
		while (this.atIdent('or') || this.atOp('||')) {
			this.next();
			left = { kind: 'binary', op: 'or', left, right: this.parseAnd() };
		}
		return left;
	}

	private parseAnd(): AstNode {
		let left = this.parseNot();
		while (this.atIdent('and') || this.atOp('&&')) {
			this.next();
			left = { kind: 'binary', op: 'and', left, right: this.parseNot() };
		}
		return left;
	}

	private parseNot(): AstNode {
		if (this.atIdent('not')) {
			this.next();
			return { kind: 'unary', op: 'not', operand: this.parseNot() };
		}
		if (this.atOp('!')) {
			this.next();
			return { kind: 'unary', op: 'not', operand: this.parseNot() };
		}
		return this.parseComparison();
	}

	private parseComparison(): AstNode {
		const left = this.parseAdditive();
		let result: AstNode | null = null;
		let prevRight: AstNode = left;
		for (;;) {
			let op: string | null = null;
			const t = this.peek();
			if (
				t.type === 'op' &&
				['==', '!=', '<', '<=', '>', '>='].includes(t.value)
			) {
				op = t.value;
				this.next();
			} else if (this.atIdent('in')) {
				op = 'in';
				this.next();
			} else if (this.atIdent('not') && this.peek(1).value === 'in') {
				op = 'not in';
				this.next();
				this.next();
			} else {
				break;
			}
			const right = this.parseAdditive();
			const compare: AstNode = { kind: 'binary', op, left: prevRight, right };
			result = result
				? { kind: 'binary', op: 'and', left: result, right: compare }
				: compare;
			prevRight = right;
		}
		return result ?? left;
	}

	private parseAdditive(): AstNode {
		let left = this.parseTerm();
		while (this.atOp('+') || this.atOp('-')) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseTerm() };
		}
		return left;
	}

	private parseTerm(): AstNode {
		let left = this.parseUnary();
		while (
			this.atOp('*') ||
			this.atOp('/') ||
			this.atOp('//') ||
			this.atOp('%')
		) {
			const op = this.next().value;
			left = { kind: 'binary', op, left, right: this.parseUnary() };
		}
		return left;
	}

	private parseUnary(): AstNode {
		if (this.atOp('-') || this.atOp('+')) {
			const op = this.next().value as '-' | '+';
			return { kind: 'unary', op, operand: this.parseUnary() };
		}
		return this.parsePower();
	}

	private parsePower(): AstNode {
		const baseNode = this.parsePrimary();
		if (this.atOp('**')) {
			this.next();
			return {
				kind: 'binary',
				op: '**',
				left: baseNode,
				right: this.parseUnary(),
			};
		}
		return baseNode;
	}

	private rejectPostfix(): void {
		if (this.atOp('.')) {
			throw this.error('attribute access is not supported in salary formulas');
		}
		if (this.atOp('[')) {
			throw this.error('indexing is not supported in salary formulas');
		}
	}

	private parsePrimary(): AstNode {
		const t = this.peek();
		let node: AstNode;
		if (t.type === 'number') {
			this.next();
			node = { kind: 'number', value: new Decimal(t.value) };
		} else if (t.type === 'string') {
			this.next();
			node = { kind: 'string', value: t.value };
		} else if (t.type === 'identifier') {
			if (t.value === 'True' || t.value === 'true') {
				this.next();
				node = { kind: 'boolean', value: true };
			} else if (t.value === 'False' || t.value === 'false') {
				this.next();
				node = { kind: 'boolean', value: false };
			} else if (t.value === 'None' || t.value === 'null') {
				this.next();
				node = { kind: 'null' };
			} else if (['and', 'or', 'not', 'in', 'if', 'else'].includes(t.value)) {
				throw this.error(`unexpected keyword "${t.value}"`);
			} else {
				this.next();
				if (this.atOp('(')) {
					this.next();
					const args: AstNode[] = [];
					if (!this.atOp(')')) {
						for (;;) {
							args.push(this.parseConditional());
							if (this.atOp(',')) {
								this.next();
								if (this.atOp(')')) break;
								continue;
							}
							break;
						}
					}
					this.expectOp(')');
					node = { kind: 'call', name: t.value, args };
				} else {
					node = { kind: 'identifier', name: t.value };
				}
			}
		} else if (this.atOp('(')) {
			this.next();
			if (this.atOp(')')) {
				this.next();
				node = { kind: 'list', items: [] };
			} else {
				const first = this.parseConditional();
				if (this.atOp(',')) {
					const items = [first];
					while (this.atOp(',')) {
						this.next();
						if (this.atOp(')')) break;
						items.push(this.parseConditional());
					}
					this.expectOp(')');
					node = { kind: 'list', items };
				} else {
					this.expectOp(')');
					node = first;
				}
			}
		} else if (this.atOp('[')) {
			this.next();
			const items: AstNode[] = [];
			if (!this.atOp(']')) {
				for (;;) {
					items.push(this.parseConditional());
					if (this.atOp(',')) {
						this.next();
						if (this.atOp(']')) break;
						continue;
					}
					break;
				}
			}
			this.expectOp(']');
			node = { kind: 'list', items };
		} else if (this.atOp('{')) {
			this.next();
			if (this.atOp('}')) {
				this.next();
				node = { kind: 'dict', entries: [] };
			} else {
				const entries: Array<[AstNode, AstNode]> = [];
				const items: AstNode[] = [];
				let isDict: boolean | null = null;
				for (;;) {
					const first = this.parseConditional();
					if (this.atOp(':')) {
						if (isDict === false)
							throw this.error('cannot mix set and dict entries');
						isDict = true;
						this.next();
						entries.push([first, this.parseConditional()]);
					} else {
						if (isDict === true)
							throw this.error('cannot mix set and dict entries');
						isDict = false;
						items.push(first);
					}
					if (this.atOp(',')) {
						this.next();
						if (this.atOp('}')) break;
						continue;
					}
					break;
				}
				this.expectOp('}');
				node = isDict ? { kind: 'dict', entries } : { kind: 'list', items };
			}
		} else {
			throw this.error('expected a value');
		}
		this.rejectPostfix();
		return node;
	}
}

function sanitizeExpression(expr: string | undefined): string | null {
	if (!expr) return null;
	const joined = expr
		.trim()
		.split(/\s*\n\s*/)
		.join(' ')
		.trim();
	return joined === '' ? null : joined;
}

// ── Formula evaluation ──────────────────────────────────────────────

type EvalContext = Map<string, FormulaValue>;

interface EvalEnv {
	vars: EvalContext;
	rounding: FrappeRoundingMode;
}

function truthy(value: FormulaValue): boolean {
	if (value instanceof Decimal) return !value.isZero();
	if (typeof value === 'string') return value.length > 0;
	if (typeof value === 'boolean') return value;
	if (value === null) return false;
	if (Array.isArray(value)) return value.length > 0;
	return value.size > 0;
}

function valuesEqual(a: FormulaValue, b: FormulaValue): boolean {
	if (a instanceof Decimal && b instanceof Decimal) return a.equals(b);
	if (typeof a === 'string' && typeof b === 'string') return a === b;
	if (typeof a === 'boolean' && typeof b === 'boolean') return a === b;
	if (a === null || b === null) return a === b;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((v, idx) => valuesEqual(v, b[idx]));
	}
	if (a instanceof Map && b instanceof Map) {
		if (a.size !== b.size) return false;
		for (const [k, v] of a) {
			if (!b.has(k) || !valuesEqual(v, b.get(k) as FormulaValue)) return false;
		}
		return true;
	}
	return false;
}

function compareOrdering(a: FormulaValue, b: FormulaValue): number {
	if (a instanceof Decimal && b instanceof Decimal) return a.comparedTo(b);
	if (typeof a === 'string' && typeof b === 'string')
		return a < b ? -1 : a > b ? 1 : 0;
	throw new Error('Ordering comparison requires two numbers or two strings');
}

function toDecimalValue(value: FormulaValue, what: string): Decimal {
	if (value instanceof Decimal) return value;
	if (typeof value === 'boolean') return new Decimal(value ? 1 : 0);
	if (typeof value === 'string') {
		const parsed = new Decimal(value.trim().replace(/,/g, ''));
		if (!parsed.isFinite())
			throw new Error(`${what} is not a number: "${value}"`);
		return parsed;
	}
	throw new Error(`${what} is not a number`);
}

function canonicalKey(value: FormulaValue): string {
	if (value instanceof Decimal) return `n:${value.toString()}`;
	if (typeof value === 'string') return `s:${value}`;
	if (typeof value === 'boolean') return `b:${value}`;
	if (value === null) return 'null';
	throw new Error('Unsupported dictionary key in salary formula');
}

function intArg(value: FormulaValue, what: string): number {
	const dec = toDecimalValue(value, what);
	if (!dec.equals(dec.toDecimalPlaces(0, Decimal.ROUND_DOWN))) {
		throw new Error(`${what} must be an integer`);
	}
	return dec.toNumber();
}

function evaluateCall(
	name: string,
	args: FormulaValue[],
	env: EvalEnv
): FormulaValue {
	switch (name) {
		case 'int':
		case 'long': {
			if (args.length !== 1)
				throw new Error(`${name}() takes exactly 1 argument`);
			return toDecimalValue(args[0], `${name}() argument`).toDecimalPlaces(
				0,
				Decimal.ROUND_DOWN
			);
		}
		case 'float': {
			if (args.length !== 1)
				throw new Error('float() takes exactly 1 argument');
			return toDecimalValue(args[0], 'float() argument');
		}
		case 'round': {
			if (args.length < 1 || args.length > 2)
				throw new Error('round() takes 1 or 2 arguments');
			const dp = args.length === 2 ? intArg(args[1], 'round() precision') : 0;
			return toDecimalValue(args[0], 'round() argument').toDecimalPlaces(
				dp,
				Decimal.ROUND_HALF_EVEN
			);
		}
		case 'rounded': {
			if (args.length < 1 || args.length > 2)
				throw new Error('rounded() takes 1 or 2 arguments');
			const dp = args.length === 2 ? intArg(args[1], 'rounded() precision') : 0;
			return roundDecimal(
				toDecimalValue(args[0], 'rounded() argument'),
				dp,
				env.rounding
			);
		}
		case 'ceil': {
			if (args.length !== 1) throw new Error('ceil() takes exactly 1 argument');
			return toDecimalValue(args[0], 'ceil() argument').toDecimalPlaces(
				0,
				Decimal.ROUND_CEIL
			);
		}
		case 'floor': {
			if (args.length !== 1)
				throw new Error('floor() takes exactly 1 argument');
			return toDecimalValue(args[0], 'floor() argument').toDecimalPlaces(
				0,
				Decimal.ROUND_FLOOR
			);
		}
		case 'abs': {
			if (args.length !== 1) throw new Error('abs() takes exactly 1 argument');
			const v = toDecimalValue(args[0], 'abs() argument');
			return v.lessThan(0) ? v.negated() : v;
		}
		case 'min':
		case 'max': {
			if (args.length < 1)
				throw new Error(`${name}() takes at least 1 argument`);
			let best = args[0];
			for (const arg of args.slice(1)) {
				const cmp = compareOrdering(arg, best);
				if ((name === 'min' && cmp < 0) || (name === 'max' && cmp > 0))
					best = arg;
			}
			return best;
		}
		default:
			throw new Error(`Unknown function "${name}" in salary formula`);
	}
}

function evaluate(node: AstNode, env: EvalEnv): FormulaValue {
	switch (node.kind) {
		case 'number':
			return node.value;
		case 'string':
			return node.value;
		case 'boolean':
			return node.value;
		case 'null':
			return null;
		case 'identifier': {
			const value = env.vars.get(node.name);
			if (value === undefined)
				throw new Error(`Unknown variable "${node.name}"`);
			return value;
		}
		case 'list':
			return node.items.map((item) => evaluate(item, env));
		case 'dict': {
			const map = new Map<string, FormulaValue>();
			for (const [k, v] of node.entries) {
				map.set(canonicalKey(evaluate(k, env)), evaluate(v, env));
			}
			return map;
		}
		case 'call':
			return evaluateCall(
				node.name,
				node.args.map((arg) => evaluate(arg, env)),
				env
			);
		case 'conditional':
			return truthy(evaluate(node.condition, env))
				? evaluate(node.thenBranch, env)
				: evaluate(node.elseBranch, env);
		case 'unary': {
			if (node.op === 'not') return !truthy(evaluate(node.operand, env));
			const v = toDecimalValue(evaluate(node.operand, env), 'Unary operand');
			return node.op === '-' ? v.negated() : v;
		}
		case 'binary': {
			if (node.op === 'and') {
				const left = evaluate(node.left, env);
				return truthy(left) ? evaluate(node.right, env) : left;
			}
			if (node.op === 'or') {
				const left = evaluate(node.left, env);
				return truthy(left) ? left : evaluate(node.right, env);
			}
			const left = evaluate(node.left, env);
			const right = evaluate(node.right, env);
			switch (node.op) {
				case '==':
					return valuesEqual(left, right);
				case '!=':
					return !valuesEqual(left, right);
				case '<':
					return compareOrdering(left, right) < 0;
				case '<=':
					return compareOrdering(left, right) <= 0;
				case '>':
					return compareOrdering(left, right) > 0;
				case '>=':
					return compareOrdering(left, right) >= 0;
				case 'in':
				case 'not in': {
					let found: boolean;
					if (typeof right === 'string') {
						if (typeof left !== 'string')
							throw new Error('"in <string>" requires a string left operand');
						found = right.includes(left);
					} else if (Array.isArray(right)) {
						found = right.some((item) => valuesEqual(left, item));
					} else if (right instanceof Map) {
						found = right.has(canonicalKey(left));
					} else {
						throw new Error(
							'"in" requires a string, list, or dict right operand'
						);
					}
					return node.op === 'in' ? found : !found;
				}
				case '+': {
					if (typeof left === 'string' && typeof right === 'string')
						return left + right;
					return toDecimalValue(left, 'Operand').plus(
						toDecimalValue(right, 'Operand')
					);
				}
				case '-':
					return toDecimalValue(left, 'Operand').minus(
						toDecimalValue(right, 'Operand')
					);
				case '*':
					return toDecimalValue(left, 'Operand').times(
						toDecimalValue(right, 'Operand')
					);
				case '/': {
					const d = toDecimalValue(right, 'Operand');
					if (d.isZero()) throw new Error('Division by zero in salary formula');
					return toDecimalValue(left, 'Operand').div(d);
				}
				case '//': {
					const d = toDecimalValue(right, 'Operand');
					if (d.isZero()) throw new Error('Division by zero in salary formula');
					return toDecimalValue(left, 'Operand')
						.div(d)
						.toDecimalPlaces(0, Decimal.ROUND_FLOOR);
				}
				case '%': {
					const d = toDecimalValue(right, 'Operand');
					if (d.isZero()) throw new Error('Division by zero in salary formula');
					const n = toDecimalValue(left, 'Operand');
					let r = n.mod(d);
					if (!r.isZero() && r.lessThan(0) !== d.lessThan(0)) r = r.plus(d);
					return r;
				}
				case '**': {
					const exp = toDecimalValue(right, 'Operand');
					if (exp.abs().greaterThan(1000))
						throw new Error('Exponent too large in salary formula');
					return toDecimalValue(left, 'Operand').pow(exp);
				}
				default:
					throw new Error(`Unsupported operator "${node.op}"`);
			}
		}
	}
}

// ── Validation helpers ──────────────────────────────────────────────

function assertFiniteNonNegative(value: number, label: string): void {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new Error(`${label} must be a finite non-negative number`);
	}
}

function validateVariables(
	vars: Record<string, string | number | boolean> | undefined,
	label: string
): void {
	if (!vars) return;
	for (const [key, value] of Object.entries(vars)) {
		if (!IDENTIFIER.test(key)) {
			throw new Error(
				`${label} variable "${key}" is not a valid formula identifier`
			);
		}
		if (
			typeof value !== 'string' &&
			typeof value !== 'boolean' &&
			(typeof value !== 'number' || !Number.isFinite(value))
		) {
			throw new Error(
				`${label} variable "${key}" must be a string, finite number, or boolean`
			);
		}
	}
}

function seedVariables(
	ctx: EvalContext,
	vars: Record<string, string | number | boolean> | undefined
): void {
	if (!vars) return;
	for (const [key, value] of Object.entries(vars)) {
		ctx.set(key, typeof value === 'number' ? R(value) : value);
	}
}

// ── Calculation ─────────────────────────────────────────────────────

export function calculateFrappeComponents(
	input: CalculateFrappeComponentsInput
): CalculateFrappeComponentsResult {
	const { terms, totalWorkingDays, paymentDays, partialEmployment } = input;
	const precision = input.options?.precision ?? 2;
	const rounding: FrappeRoundingMode =
		input.options?.rounding ?? 'LEGACY_BANKERS';
	if (!Number.isInteger(precision) || precision < 0 || precision > 20) {
		throw new Error('options.precision must be an integer between 0 and 20');
	}
	assertFiniteNonNegative(totalWorkingDays, 'totalWorkingDays');
	assertFiniteNonNegative(paymentDays, 'paymentDays');
	if (paymentDays > totalWorkingDays) {
		throw new Error('paymentDays cannot exceed totalWorkingDays');
	}
	if (input.payableHours !== undefined)
		assertFiniteNonNegative(input.payableHours, 'payableHours');
	if (input.unpaidDays !== undefined)
		assertFiniteNonNegative(input.unpaidDays, 'unpaidDays');
	validateVariables(terms.variables, 'terms');
	validateVariables(input.variables, 'input');

	const components = terms.components;
	const seenAbbr = new Set<string>();
	for (const comp of components) {
		if (typeof comp.name !== 'string' || comp.name.trim() === '') {
			throw new Error('Every salary component needs a non-empty name');
		}
		if (!IDENTIFIER.test(comp.abbreviation ?? '')) {
			throw new Error(
				`Salary component "${comp.name}" abbreviation "${comp.abbreviation}" is not a valid formula identifier`
			);
		}
		if (RESERVED_VARIABLES[comp.abbreviation] === true) {
			throw new Error(
				`Salary component "${comp.name}" abbreviation "${comp.abbreviation}" collides with a reserved formula variable`
			);
		}
		if (seenAbbr.has(comp.abbreviation)) {
			throw new Error(
				`Duplicate salary component abbreviation "${comp.abbreviation}"`
			);
		}
		seenAbbr.add(comp.abbreviation);
		if (
			comp.type !== 'earning' &&
			comp.type !== 'deduction' &&
			comp.type !== 'employer'
		) {
			throw new Error(
				`Salary component "${comp.name}" has invalid type "${comp.type}"`
			);
		}
		if (
			comp.amount !== undefined &&
			(typeof comp.amount !== 'number' || !Number.isFinite(comp.amount))
		) {
			throw new Error(
				`Salary component "${comp.name}" amount must be a finite number`
			);
		}
		if (comp.formula !== undefined && typeof comp.formula !== 'string') {
			throw new Error(
				`Salary component "${comp.name}" formula must be a string`
			);
		}
		if (comp.condition !== undefined && typeof comp.condition !== 'string') {
			throw new Error(
				`Salary component "${comp.name}" condition must be a string`
			);
		}
	}

	const earningsIn = components.filter((c) => c.type === 'earning');
	const deductionsIn = components.filter((c) => c.type === 'deduction');
	const employerIn = components.filter((c) => c.type === 'employer');

	let hourlyComponentRef: FrappeComponent | null = null;
	let hourlyRateDec = new Decimal(0);
	if (terms.basis === 'timesheet') {
		assertFiniteNonNegative(terms.hourlyRate, 'hourlyRate');
		if (
			typeof terms.hourlyComponent !== 'string' ||
			terms.hourlyComponent.trim() === ''
		) {
			throw new Error('hourlyComponent must be a non-empty string');
		}
		hourlyRateDec = R(terms.hourlyRate);
		const found = earningsIn.find(
			(c) =>
				c.name === terms.hourlyComponent ||
				c.abbreviation === terms.hourlyComponent
		);
		if (found) {
			hourlyComponentRef = found;
		} else {
			const synth: FrappeComponent = {
				name: terms.hourlyComponent,
				abbreviation: terms.hourlyComponent,
				type: 'earning',
			};
			earningsIn.unshift(synth);
			hourlyComponentRef = synth;
		}
	}

	const payableDec = R(input.payableHours ?? 0);
	const paymentDec = R(paymentDays);
	// Sibling prorates with cint(total_working_days): truncation toward zero.
	const cintTotalWorkingDays = Math.trunc(totalWorkingDays);
	const leaveWithoutPayDec =
		input.unpaidDays !== undefined
			? R(input.unpaidDays)
			: sub(R(totalWorkingDays), paymentDec);

	const roundP = (v: Decimal): Decimal => roundDecimal(v, precision, rounding);

	const dataCtx: EvalContext = new Map();
	const defaultCtx: EvalContext = new Map();
	for (const comp of components) {
		dataCtx.set(comp.abbreviation, new Decimal(0));
		defaultCtx.set(comp.abbreviation, new Decimal(0));
	}
	if (hourlyComponentRef && !components.includes(hourlyComponentRef)) {
		dataCtx.set(hourlyComponentRef.abbreviation, new Decimal(0));
		defaultCtx.set(hourlyComponentRef.abbreviation, new Decimal(0));
	}
	seedVariables(dataCtx, terms.variables);
	seedVariables(defaultCtx, terms.variables);
	seedVariables(dataCtx, input.variables);
	seedVariables(defaultCtx, input.variables);
	const reserved: Array<[string, Decimal]> = [
		['payment_days', paymentDec],
		['total_working_days', R(totalWorkingDays)],
		['leave_without_pay', leaveWithoutPayDec],
		['gross_pay', new Decimal(0)],
		['total_working_hours', payableDec],
		['payable_hours', payableDec],
		['hour_rate', terms.basis === 'timesheet' ? hourlyRateDec : new Decimal(0)],
	];
	for (const [key, value] of reserved) {
		dataCtx.set(key, value);
		defaultCtx.set(key, value);
	}
	// The sibling slip adds the timesheet wage before evaluating structure
	// components, so dependents see it regardless of source position.
	if (hourlyComponentRef) {
		const wages = roundP(mul(hourlyRateDec, payableDec));
		let hourlyFinal = wages;
		const hourlyDepends = hourlyComponentRef.dependsOnPaymentDays ?? true;
		const hourlyProrationApplies =
			terms.basis === 'timesheet' &&
			terms.hourlyDependsOnPaymentDays === true &&
			partialEmployment;
		if (hourlyDepends && hourlyProrationApplies && !wages.isZero()) {
			if (cintTotalWorkingDays !== 0) {
				hourlyFinal = roundP(div(mul(wages, paymentDec), cintTotalWorkingDays));
			} else if (paymentDec.isZero()) {
				hourlyFinal = new Decimal(0);
			}
		}
		if (hourlyComponentRef.roundToInteger === true) {
			hourlyFinal = roundDecimal(hourlyFinal, 0, rounding);
		}
		dataCtx.set(hourlyComponentRef.abbreviation, hourlyFinal);
		defaultCtx.set(hourlyComponentRef.abbreviation, wages);
	}

	const parseCache = new Map<string, AstNode>();
	const evalExpr = (expr: string, ctx: EvalContext): FormulaValue => {
		let ast = parseCache.get(expr);
		if (!ast) {
			ast = new Parser(tokenize(expr), expr).parse();
			parseCache.set(expr, ast);
		}
		return evaluate(ast, { vars: ctx, rounding });
	};

	interface ProcessedRow {
		row: FrappeComponentAmount | null;
		finalAmount: Decimal;
		defaultAmount: Decimal;
		conditionMetData: boolean;
		conditionMetDefault: boolean;
	}

	const processComponent = (comp: FrappeComponent): ProcessedRow => {
		const isHourly = comp === hourlyComponentRef;
		try {
			let conditionMetData = true;
			let conditionMetDefault = true;
			let amountPre: Decimal;
			let defaultAmount: Decimal;

			if (isHourly) {
				const wages = roundP(mul(hourlyRateDec, payableDec));
				amountPre = wages;
				defaultAmount = wages;
			} else {
				const formula = sanitizeExpression(comp.formula);
				const condition = sanitizeExpression(comp.condition);
				const amountField =
					comp.amount !== undefined ? R(comp.amount) : new Decimal(0);

				if (condition) {
					conditionMetData = truthy(evalExpr(condition, dataCtx));
				}
				if (conditionMetData) {
					amountPre = roundP(
						formula
							? toDecimalValue(evalExpr(formula, dataCtx), 'Formula result')
							: amountField
					);
				} else {
					amountPre = new Decimal(0);
				}

				if (condition) {
					conditionMetDefault = truthy(evalExpr(condition, defaultCtx));
				}
				defaultAmount = conditionMetDefault
					? roundP(
							formula
								? toDecimalValue(
										evalExpr(formula, defaultCtx),
										'Formula result'
									)
								: amountField
						)
					: new Decimal(0);
			}

			const depends = comp.dependsOnPaymentDays ?? true;
			const hourlyProrationApplies =
				terms.basis === 'timesheet' &&
				terms.hourlyDependsOnPaymentDays === true &&
				partialEmployment;
			let finalAmount = amountPre;
			if (depends && !(isHourly && !hourlyProrationApplies)) {
				if (!defaultAmount.isZero()) {
					if (cintTotalWorkingDays !== 0) {
						finalAmount = roundP(
							div(mul(defaultAmount, paymentDec), cintTotalWorkingDays)
						);
					} else if (paymentDec.isZero()) {
						finalAmount = new Decimal(0);
					}
				}
			}
			if (comp.roundToInteger === true && comp.statistical !== true) {
				finalAmount = roundDecimal(finalAmount, 0, rounding);
			}

			dataCtx.set(
				comp.abbreviation,
				conditionMetData ? finalAmount : new Decimal(0)
			);
			defaultCtx.set(
				comp.abbreviation,
				conditionMetDefault ? defaultAmount : new Decimal(0)
			);

			const row: FrappeComponentAmount | null =
				comp.statistical === true || !conditionMetData
					? null
					: {
							name: comp.name,
							abbreviation: comp.abbreviation,
							amount: toNumber(finalAmount),
							defaultAmount: toNumber(defaultAmount),
							excludeFromTotal: comp.excludeFromTotal ?? false,
							taxable: comp.taxable ?? true,
						};
			return {
				row,
				finalAmount,
				defaultAmount,
				conditionMetData,
				conditionMetDefault,
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(
				`Error evaluating salary component "${comp.name}" (${comp.abbreviation}): ${message}`
			);
		}
	};

	const earnings: FrappeComponentAmount[] = [];
	let grossSum = new Decimal(0);
	let grossDefaultSum = new Decimal(0);
	for (const comp of earningsIn) {
		const processed = processComponent(comp);
		if (processed.row) earnings.push(processed.row);
		if (comp.statistical !== true && comp.excludeFromTotal !== true) {
			if (processed.conditionMetData)
				grossSum = add(grossSum, processed.finalAmount);
			if (processed.conditionMetDefault)
				grossDefaultSum = add(grossDefaultSum, processed.defaultAmount);
		}
	}
	dataCtx.set('gross_pay', grossSum);
	defaultCtx.set('gross_pay', grossDefaultSum);

	const deductions: FrappeComponentAmount[] = [];
	for (const comp of deductionsIn) {
		const processed = processComponent(comp);
		if (processed.row) deductions.push(processed.row);
	}

	const employerContributions: FrappeComponentAmount[] = [];
	for (const comp of employerIn) {
		const processed = processComponent(comp);
		if (processed.row) employerContributions.push(processed.row);
	}

	return {
		earnings,
		deductions,
		employerContributions,
		grossPay: toNumber(roundP(grossSum)),
	};
}
