import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';

import { R, add, sub } from '@/lib/money';
import type { SalaryStoreDb } from '@/lib/salary-profile-store';

/**
 * Pure Frappe-shaped payroll journals (HRMS 5853ecb `payroll_entry.py`:
 * `make_accrual_jv_entry`, `make_employer_contribution_jv_entry`,
 * `make_bank_entry`) built only from frozen Accent Payroll Slip snapshots
 * (`payroll_slips.frappe_snapshot`), never from live salary columns.
 *
 * This is NOT an ERPNext Journal Entry and moves no money: Accent has no
 * unified Chart of Accounts / general ledger, so a journal here is a
 * reviewed, balanced debit/credit DTO plus persisted evidence keyed by an
 * Accent-local stable reference. Accounts come only from the explicit
 * mapping the caller passes in; a missing account for any posting component
 * is an error naming the slip and component, never a fabricated ledger id.
 *
 * Semantics kept from the sibling, and deliberate Accent deviations:
 * - Accrual journal: debit each earning component's expense account, credit
 *   each deduction component's liability (or recovery) account, credit the
 *   payroll payable account for earnings minus deductions. Employer
 *   contributions post in a second journal: debit the component expense
 *   account, credit its liability account (`Salary Component Account`
 *   carries both `account` and `liability_account` for employer rows).
 * - Inclusion mirrors `get_salary_components`: a row posts when it is not
 *   excluded from the total, or when `excludeFromAccounts` is explicitly
 *   false. Accent snapshots never carry `excludeFromAccounts`, so an
 *   `excludeFromTotal` row is excluded here; including it (the sibling DB
 *   default) would make the payable disagree with the slip's own net.
 * - Signed rows post on the opposite side at absolute value (a negative
 *   earning credits its account, a negative deduction debits its account),
 *   so correction components balance without inventing a contra account.
 *   The breakdown keeps the signed source amount. A slip whose included
 *   net is negative is still refused.
 * - Loan/advance: the sibling keeps loan repayment outside the deduction
 *   rows (`total_loan_repayment`); Accent folds loan and advance recovery
 *   into named deduction rows. They therefore credit whatever account the
 *   mapping assigns that named deduction — a caller wanting loan recovery
 *   distinct from a liability maps the Loan component to its recovery
 *   account — and are never subtracted a second time.
 * - Payment: like the sibling bank entry, the amount is the unrounded
 *   included-component net. Accent's `roundedTotal` stays on the slip and
 *   is carried in the payload evidence only; no round-off line is booked
 *   and no rounded amount is journalled. One payment journal is built per
 *   distinct slip payment date; slips without a payment date are reported
 *   unpaid, never assumed paid.
 * - Lines aggregate by (account, side, role) across the batch, as the
 *   sibling aggregates by account (Accent has no cost-center dimension
 *   here); the per-slip, per-component breakdown stays in the payload.
 *   Zero rows post no line and demand no account.
 */

/** One frozen snapshot component row, as written by the Frappe pricer. */
export interface FrappeJournalComponentRow {
	name: string;
	amount: number | string;
	excludeFromTotal?: boolean;
	/** Sibling `do_not_include_in_accounts`; absent in Accent snapshots. */
	excludeFromAccounts?: boolean;
}

export interface FrappeJournalEmployerAccount {
	expenseAccount: string;
	liabilityAccount: string;
}

/**
 * The reviewed account mapping. Component keys match snapshot component
 * names after trimming, collapsing whitespace and lower-casing; the same
 * normalization applies to mapping keys, and two keys that normalize alike
 * are rejected as ambiguous. Every account is the caller's own account
 * string for Accent — no chart is assumed or invented here.
 */
export interface FrappeJournalAccountMapping {
	earnings: Record<string, string>;
	deductions: Record<string, string>;
	employerContributions: Record<string, FrappeJournalEmployerAccount>;
	payrollPayableAccount: string;
	/** Required only by the payment journals. */
	bankAccount?: string;
}

export interface FrappeJournalSlipInput {
	slipId: number;
	employeeId: number;
	employeeCode?: string | null;
	/** Confirmed payment date (`YYYY-MM-DD`); required for payment journals. */
	paymentDate?: string | null;
	/** `payroll_slips.frappe_snapshot` as returned by the driver. */
	snapshot: unknown;
}

export type FrappeJournalKind = 'accrual' | 'employer_contribution' | 'payment';

export type FrappeJournalLineRole =
	| 'earning'
	| 'deduction'
	| 'employer_expense'
	| 'employer_liability'
	| 'payroll_payable'
	| 'bank';

export interface FrappeJournalLineBreakdown {
	slipId: number;
	employeeId: number;
	/** Snapshot component name, or null for payable/bank lines. */
	component: string | null;
	/** Signed source amount, exactly as frozen in the snapshot row. */
	amount: number;
}

export interface FrappeJournalLine {
	account: string;
	side: 'debit' | 'credit';
	role: FrappeJournalLineRole;
	amount: number;
	breakdown: FrappeJournalLineBreakdown[];
}

export interface FrappeJournalExcludedComponent {
	slipId: number;
	employeeId: number;
	component: string;
	kind: 'earning' | 'deduction' | 'employer_contribution';
	amount: number;
	reason: 'excluded_from_journal' | 'zero_amount';
}

/** Per-slip money evidence: the posted unrounded net, plus the slip's own rounded total. */
export interface FrappeJournalSlipAmount {
	slipId: number;
	employeeId: number;
	netPayable: number;
	roundedTotal: number | null;
}

/** Accounts actually used by a journal, frozen as evidence beside the lines. */
export interface FrappeJournalAccountsUsed {
	earnings: Record<string, string>;
	deductions: Record<string, string>;
	employerContributions: Record<string, FrappeJournalEmployerAccount>;
	payrollPayableAccount: string;
	bankAccount?: string;
}

export interface FrappeJournalTotals {
	earnings: number;
	deductions: number;
	employerContributions: number;
	netPayable: number;
}

export interface FrappeJournalDto {
	reference: string;
	kind: FrappeJournalKind;
	/** Payroll month, normalised to `YYYY-MM-01`. */
	month: string;
	postingDate: string;
	paymentDate: string | null;
	lines: FrappeJournalLine[];
	totalDebit: number;
	totalCredit: number;
	slipCount: number;
	slipIds: number[];
	slipAmounts: FrappeJournalSlipAmount[];
	totals: FrappeJournalTotals;
	accounts: FrappeJournalAccountsUsed;
	excludedComponents: FrappeJournalExcludedComponent[];
	/** sha256 of the canonical DTO without this field; the idempotency key. */
	payloadHash: string;
}

export type FrappeJournalStatus = 'posted' | 'cancelled';

/** A refusal to build or persist a journal. `code` is stable for API mapping. */
export class FrappeJournalError extends Error {
	readonly status: number;
	readonly code: string;
	readonly issues: string[];

	constructor(status: number, code: string, issues: string[]) {
		super(issues[0] ?? code);
		this.name = 'FrappeJournalError';
		this.status = status;
		this.code = code;
		this.issues = issues;
	}
}

const invalidInput = (issues: string[]) =>
	new FrappeJournalError(400, 'invalid_input', issues);
const invalidSnapshot = (issues: string[]) =>
	new FrappeJournalError(422, 'invalid_snapshot', issues);
const missingAccount = (issues: string[]) =>
	new FrappeJournalError(422, 'missing_account', issues);

// ── Normalisation helpers ───────────────────────────────────────────

function normalizeComponentKey(name: string): string {
	return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function accountString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function dec2(d: Decimal): number {
	return Number(d.toFixed(2));
}

/** `YYYY-MM` or `YYYY-MM-01` → `{month: 'YYYY-MM-01', label: 'YYYY-MM'}`. */
export function normalizeFrappeJournalMonth(value: unknown): {
	month: string;
	label: string;
} {
	const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(
		String(value ?? '').trim()
	);
	const monthNumber = match ? Number(match[2]) : 0;
	if (
		!match ||
		monthNumber < 1 ||
		monthNumber > 12 ||
		(match[3] !== undefined && match[3] !== '01')
	) {
		throw invalidInput([
			`month must be YYYY-MM or YYYY-MM-01, got ${JSON.stringify(value ?? null)}`,
		]);
	}
	return {
		month: `${match[1]}-${match[2]}-01`,
		label: `${match[1]}-${match[2]}`,
	};
}

function assertIsoDate(value: unknown, field: string): string {
	const text = String(value ?? '').trim();
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	const parsed = match ? new Date(`${text}T00:00:00Z`) : null;
	const valid =
		parsed !== null &&
		!Number.isNaN(parsed.getTime()) &&
		parsed.toISOString().slice(0, 10) === text;
	if (!valid) {
		throw invalidInput([`${field} must be a real YYYY-MM-DD date`]);
	}
	return text;
}

/**
 * Stable Accent-local base reference; deliberately not an ERPNext voucher
 * name. Revision ≥2 forms (`-R2`, `-R3`, …) are allocated by the persist
 * helper when a cancelled journal is replaced. Payment references carry
 * the payment date: one base per payment date within the month.
 */
export function frappeJournalReference(
	kind: FrappeJournalKind,
	month: string,
	paymentDate?: string
): string {
	const { label } = normalizeFrappeJournalMonth(month);
	const segment =
		kind === 'accrual'
			? 'ACCRUAL'
			: kind === 'employer_contribution'
				? 'EMPLOYER'
				: 'PAYMENT';
	const base = `ACCENT-PAYROLL-${segment}-${label}`;
	return kind === 'payment' && paymentDate
		? `${base}-${assertIsoDate(paymentDate, 'paymentDate')}`
		: base;
}

/** Base reference with any `-R<n>` revision suffix removed. */
export function frappeJournalBaseReference(reference: string): string {
	return reference.replace(/-R\d+$/, '');
}

// ── Snapshot parsing ────────────────────────────────────────────────

interface ParsedRow {
	name: string;
	key: string;
	/** Signed, quantized to paise (2dp) before any summation. */
	amount: Decimal;
	included: boolean;
}

interface ParsedSlip {
	slipId: number;
	employeeId: number;
	employeeCode: string | null;
	paymentDate: string | null;
	earnings: ParsedRow[];
	deductions: ParsedRow[];
	employerContributions: ParsedRow[];
	roundedTotal: Decimal | null;
	net: Decimal;
}

function slipRef(slip: {
	slipId: number;
	employeeId: number;
	employeeCode?: string | null;
}): string {
	return `slip ${slip.slipId} (employee ${slip.employeeId}${
		slip.employeeCode ? ` ${slip.employeeCode}` : ''
	})`;
}

function parseRows(
	value: unknown,
	kind: 'earnings' | 'deductions' | 'employerContributions',
	ref: string,
	issues: string[]
): ParsedRow[] {
	if (value === undefined) {
		if (kind === 'employerContributions') return [];
		issues.push(`${ref}: snapshot.${kind} is missing`);
		return [];
	}
	if (!Array.isArray(value)) {
		issues.push(`${ref}: snapshot.${kind} must be an array`);
		return [];
	}
	const rows: ParsedRow[] = [];
	value.forEach((raw, index) => {
		const where = `${ref}: snapshot.${kind}[${index}]`;
		if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
			issues.push(`${where} must be an object`);
			return;
		}
		const row = raw as Record<string, unknown>;
		const name = typeof row.name === 'string' ? row.name.trim() : '';
		if (!name) {
			issues.push(`${where}.name must be a non-empty string`);
			return;
		}
		const rawAmount = row.amount;
		const amountText =
			typeof rawAmount === 'number' || typeof rawAmount === 'string'
				? String(rawAmount).trim()
				: '';
		const amount = amountText ? R(amountText) : null;
		if (!amount || !amount.isFinite()) {
			issues.push(`${where} (${name}) has no finite amount`);
			return;
		}
		rows.push({
			name,
			key: normalizeComponentKey(name),
			amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
			// Frappe `get_salary_components` predicate; absent
			// `excludeFromAccounts` reads as the sibling DB default (false).
			included:
				row.excludeFromTotal !== true || row.excludeFromAccounts === false,
		});
	});
	return rows;
}

function parseSlips(slips: FrappeJournalSlipInput[]): ParsedSlip[] {
	if (!Array.isArray(slips) || slips.length === 0) {
		throw invalidInput(['at least one Payroll Slip is required']);
	}
	const issues: string[] = [];
	const seenSlips = new Set<number>();
	const seenEmployees = new Set<number>();
	for (const slip of slips) {
		if (!Number.isInteger(slip?.slipId) || slip.slipId <= 0) {
			issues.push('every slip requires a positive integer slipId');
		} else if (seenSlips.has(slip.slipId)) {
			issues.push(`duplicate slipId ${slip.slipId} in the journal batch`);
		} else seenSlips.add(slip.slipId);
		if (!Number.isInteger(slip?.employeeId) || slip.employeeId <= 0) {
			issues.push('every slip requires a positive integer employeeId');
		} else if (seenEmployees.has(slip.employeeId)) {
			issues.push(
				`employeeId ${slip.employeeId} appears twice in one month batch`
			);
		} else seenEmployees.add(slip.employeeId);
	}
	if (issues.length > 0) throw invalidInput(issues);

	const parsed: ParsedSlip[] = [];
	for (const slip of slips) {
		const ref = slipRef(slip);
		const snapshotIssues: string[] = [];
		let snapshot: unknown = slip.snapshot;
		if (typeof snapshot === 'string') {
			try {
				snapshot = JSON.parse(snapshot);
			} catch {
				snapshotIssues.push(`${ref}: snapshot is not valid JSON`);
			}
		}
		if (
			snapshot === null ||
			typeof snapshot !== 'object' ||
			Array.isArray(snapshot)
		) {
			if (snapshotIssues.length === 0)
				snapshotIssues.push(`${ref}: snapshot must be an object`);
			issues.push(...snapshotIssues);
			continue;
		}
		const snap = snapshot as Record<string, unknown>;
		if (snap.version !== undefined && snap.version !== 1) {
			snapshotIssues.push(
				`${ref}: unsupported snapshot version ${JSON.stringify(snap.version)} (expected 1)`
			);
		}
		const earnings = parseRows(snap.earnings, 'earnings', ref, snapshotIssues);
		const deductions = parseRows(
			snap.deductions,
			'deductions',
			ref,
			snapshotIssues
		);
		const employerContributions = parseRows(
			snap.employerContributions,
			'employerContributions',
			ref,
			snapshotIssues
		);

		let roundedTotal: Decimal | null = null;
		if (snap.roundedTotal !== undefined && snap.roundedTotal !== null) {
			const value = R(String(snap.roundedTotal));
			if (!value.isFinite()) {
				snapshotIssues.push(
					`${ref}: snapshot.roundedTotal must be finite when present`
				);
			} else roundedTotal = value;
		}
		if (
			snap.grossPay !== undefined &&
			snap.grossPay !== null &&
			!R(String(snap.grossPay)).isFinite()
		) {
			snapshotIssues.push(
				`${ref}: snapshot.grossPay must be finite when present`
			);
		}
		if (snapshotIssues.length > 0) {
			issues.push(...snapshotIssues);
			continue;
		}

		let paymentDate: string | null = null;
		if (
			slip.paymentDate !== undefined &&
			slip.paymentDate !== null &&
			slip.paymentDate !== ''
		) {
			try {
				paymentDate = assertIsoDate(slip.paymentDate, `${ref} paymentDate`);
			} catch {
				issues.push(`${ref}: paymentDate must be a real YYYY-MM-DD date`);
				continue;
			}
		}

		const sumIncluded = (rows: ParsedRow[]) =>
			rows.reduce(
				(total, row) => (row.included ? add(total, row.amount) : total),
				R(0)
			);
		const net = sub(sumIncluded(earnings), sumIncluded(deductions));
		if (net.isNegative()) {
			issues.push(
				`${ref}: included deductions exceed included earnings (net ${net.toFixed(2)}); a negative payable cannot post`
			);
			continue;
		}
		parsed.push({
			slipId: slip.slipId,
			employeeId: slip.employeeId,
			employeeCode: slip.employeeCode?.trim() ? slip.employeeCode.trim() : null,
			paymentDate,
			earnings,
			deductions,
			employerContributions,
			roundedTotal,
			net,
		});
	}
	if (issues.length > 0) throw invalidSnapshot(issues);
	return parsed;
}

// ── Account mapping ─────────────────────────────────────────────────

interface NormalizedMapping {
	earnings: Map<string, string>;
	deductions: Map<string, string>;
	employerContributions: Map<string, FrappeJournalEmployerAccount>;
	payrollPayableAccount: string;
	bankAccount: string;
}

function normalizeMapping(
	mapping: FrappeJournalAccountMapping
): NormalizedMapping {
	const issues: string[] = [];
	if (mapping === null || typeof mapping !== 'object') {
		throw invalidInput(['an accounts mapping is required']);
	}
	const stringMap = (
		value: Record<string, string> | undefined,
		field: string
	) => {
		const out = new Map<string, string>();
		if (value === undefined) return out;
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			issues.push(
				`accounts.${field} must be an object keyed by component name`
			);
			return out;
		}
		for (const [name, account] of Object.entries(value)) {
			const key = normalizeComponentKey(name);
			if (!key) continue;
			if (out.has(key)) {
				issues.push(
					`accounts.${field} has duplicate keys for component "${name.trim()}" after normalization`
				);
				continue;
			}
			out.set(key, accountString(account));
		}
		return out;
	};
	const earnings = stringMap(mapping.earnings, 'earnings');
	const deductions = stringMap(mapping.deductions, 'deductions');

	const employerContributions = new Map<string, FrappeJournalEmployerAccount>();
	if (mapping.employerContributions !== undefined) {
		if (
			mapping.employerContributions === null ||
			typeof mapping.employerContributions !== 'object' ||
			Array.isArray(mapping.employerContributions)
		) {
			issues.push(
				'accounts.employerContributions must be an object keyed by component name'
			);
		} else {
			for (const [name, accounts] of Object.entries(
				mapping.employerContributions
			)) {
				const key = normalizeComponentKey(name);
				if (!key) continue;
				if (employerContributions.has(key)) {
					issues.push(
						`accounts.employerContributions has duplicate keys for component "${name.trim()}" after normalization`
					);
					continue;
				}
				employerContributions.set(key, {
					expenseAccount: accountString(accounts?.expenseAccount),
					liabilityAccount: accountString(accounts?.liabilityAccount),
				});
			}
		}
	}
	if (issues.length > 0) throw invalidInput(issues);
	return {
		earnings,
		deductions,
		employerContributions,
		payrollPayableAccount: accountString(mapping.payrollPayableAccount),
		bankAccount: accountString(mapping.bankAccount),
	};
}

// ── Line assembly ───────────────────────────────────────────────────

type JournalSide = 'debit' | 'credit';

interface LineAccumulator {
	account: string;
	side: JournalSide;
	role: FrappeJournalLineRole;
	amount: Decimal;
	breakdown: FrappeJournalLineBreakdown[];
}

/** Natural side flipped for a negative (correction) row. Callers pass non-zero amounts. */
function postingSide(natural: JournalSide, signedAmount: Decimal): JournalSide {
	if (!signedAmount.isNegative()) return natural;
	return natural === 'debit' ? 'credit' : 'debit';
}

function addLine(
	lines: Map<string, LineAccumulator>,
	account: string,
	side: JournalSide,
	role: FrappeJournalLineRole,
	signedAmount: Decimal,
	entry: FrappeJournalLineBreakdown
): void {
	const key = `${side}|${role}|${account}`;
	const existing = lines.get(key);
	if (existing) {
		existing.amount = add(existing.amount, signedAmount.abs());
		const prior = existing.breakdown.find(
			(b) => b.slipId === entry.slipId && b.component === entry.component
		);
		if (prior) prior.amount = dec2(R(prior.amount).add(entry.amount));
		else existing.breakdown.push(entry);
	} else {
		lines.set(key, {
			account,
			side,
			role,
			amount: signedAmount.abs(),
			breakdown: [entry],
		});
	}
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** sha256 of the canonical DTO without `payloadHash` — the idempotency key. */
export function computeFrappeJournalPayloadHash(
	dto: Omit<FrappeJournalDto, 'payloadHash'>
): string {
	return createHash('sha256').update(stableStringify(dto)).digest('hex');
}

function finishJournal(input: {
	kind: FrappeJournalKind;
	month: string;
	postingDate: string;
	paymentDate: string | null;
	lines: Map<string, LineAccumulator>;
	slips: ParsedSlip[];
	totals: FrappeJournalTotals;
	accounts: FrappeJournalAccountsUsed;
	excludedComponents: FrappeJournalExcludedComponent[];
}): FrappeJournalDto {
	const lines: FrappeJournalLine[] = [...input.lines.values()]
		.filter((line) => !line.amount.isZero())
		.sort(
			(a, b) =>
				a.role.localeCompare(b.role) ||
				a.account.localeCompare(b.account) ||
				a.side.localeCompare(b.side)
		)
		.map((line) => ({
			account: line.account,
			side: line.side,
			role: line.role,
			amount: dec2(line.amount),
			breakdown: line.breakdown
				.slice()
				.sort(
					(a, b) =>
						a.slipId - b.slipId ||
						String(a.component).localeCompare(String(b.component))
				)
				.map((b) => ({ ...b, amount: dec2(R(b.amount)) })),
		}));
	const totalDebit = lines
		.filter((l) => l.side === 'debit')
		.reduce((t, l) => add(t, l.amount), R(0));
	const totalCredit = lines
		.filter((l) => l.side === 'credit')
		.reduce((t, l) => add(t, l.amount), R(0));
	if (!totalDebit.equals(totalCredit)) {
		// Defensive: construction above balances by design (the payable/bank
		// counterpart absorbs the difference), so reaching this is a bug.
		throw invalidInput([
			`internal imbalance in ${input.kind} journal: debit ${totalDebit.toFixed(2)} != credit ${totalCredit.toFixed(2)}`,
		]);
	}
	const draft: Omit<FrappeJournalDto, 'payloadHash'> = {
		reference: frappeJournalReference(
			input.kind,
			input.month,
			input.paymentDate ?? undefined
		),
		kind: input.kind,
		month: input.month,
		postingDate: input.postingDate,
		paymentDate: input.paymentDate,
		lines,
		totalDebit: dec2(totalDebit),
		totalCredit: dec2(totalCredit),
		slipCount: input.slips.length,
		slipIds: input.slips.map((s) => s.slipId),
		slipAmounts: input.slips.map((s) => ({
			slipId: s.slipId,
			employeeId: s.employeeId,
			netPayable: dec2(s.net),
			roundedTotal:
				s.roundedTotal === null ? null : Number(s.roundedTotal.toFixed(2)),
		})),
		totals: input.totals,
		accounts: input.accounts,
		excludedComponents: input.excludedComponents,
	};
	return { ...draft, payloadHash: computeFrappeJournalPayloadHash(draft) };
}

const zeroTotals = (): FrappeJournalTotals => ({
	earnings: 0,
	deductions: 0,
	employerContributions: 0,
	netPayable: 0,
});

function kindOfRows(
	kind: 'earnings' | 'deductions' | 'employerContributions'
): FrappeJournalExcludedComponent['kind'] {
	return kind === 'earnings'
		? 'earning'
		: kind === 'deductions'
			? 'deduction'
			: 'employer_contribution';
}

function collectExcluded(
	slips: ParsedSlip[],
	kind: 'earnings' | 'deductions' | 'employerContributions',
	out: FrappeJournalExcludedComponent[]
): void {
	for (const slip of slips) {
		for (const row of slip[kind]) {
			if (!row.included) {
				out.push({
					slipId: slip.slipId,
					employeeId: slip.employeeId,
					component: row.name,
					kind: kindOfRows(kind),
					amount: dec2(row.amount),
					reason: 'excluded_from_journal',
				});
			} else if (row.amount.isZero()) {
				out.push({
					slipId: slip.slipId,
					employeeId: slip.employeeId,
					component: row.name,
					kind: kindOfRows(kind),
					amount: 0,
					reason: 'zero_amount',
				});
			}
		}
	}
}

function includedSum(rows: ParsedRow[]): Decimal {
	return rows.reduce((t, r) => (r.included ? add(t, r.amount) : t), R(0));
}

// ── Accrual builders ────────────────────────────────────────────────

export interface FrappeAccrualJournalInput {
	month: string;
	slips: FrappeJournalSlipInput[];
	accounts: FrappeJournalAccountMapping;
	postingDate: string;
}

export interface FrappeAccrualJournals {
	accrual: FrappeJournalDto | null;
	employerContribution: FrappeJournalDto | null;
}

/**
 * Accrual + employer-contribution journals for a whole month batch.
 * Both are null when every posting component is zero. Throws
 * `missing_account` listing every component without a reviewed account.
 */
export function buildFrappePayrollAccrualJournals(
	input: FrappeAccrualJournalInput
): FrappeAccrualJournals {
	const { month } = normalizeFrappeJournalMonth(input?.month);
	const postingDate = assertIsoDate(input?.postingDate, 'postingDate');
	const slips = parseSlips(input.slips);
	const mapping = normalizeMapping(input.accounts);

	const missing: string[] = [];
	const accrualLines = new Map<string, LineAccumulator>();
	const employerLines = new Map<string, LineAccumulator>();
	const accountsUsed: FrappeJournalAccountsUsed = {
		earnings: {},
		deductions: {},
		employerContributions: {},
		payrollPayableAccount: mapping.payrollPayableAccount,
	};
	const excludedComponents: FrappeJournalExcludedComponent[] = [];
	collectExcluded(slips, 'earnings', excludedComponents);
	collectExcluded(slips, 'deductions', excludedComponents);
	collectExcluded(slips, 'employerContributions', excludedComponents);

	let totalEarnings = R(0);
	let totalDeductions = R(0);
	let totalEmployer = R(0);
	let totalNet = R(0);

	for (const slip of slips) {
		const ref = slipRef(slip);
		for (const row of slip.earnings) {
			if (!row.included || row.amount.isZero()) continue;
			const account = mapping.earnings.get(row.key) ?? '';
			if (!account) {
				missing.push(
					`${ref}: no account mapped for earning component "${row.name}"`
				);
				continue;
			}
			accountsUsed.earnings[row.name] = account;
			addLine(
				accrualLines,
				account,
				postingSide('debit', row.amount),
				'earning',
				row.amount,
				{
					slipId: slip.slipId,
					employeeId: slip.employeeId,
					component: row.name,
					amount: dec2(row.amount),
				}
			);
			totalEarnings = add(totalEarnings, row.amount);
		}
		for (const row of slip.deductions) {
			if (!row.included || row.amount.isZero()) continue;
			const account = mapping.deductions.get(row.key) ?? '';
			if (!account) {
				missing.push(
					`${ref}: no account mapped for deduction component "${row.name}"`
				);
				continue;
			}
			accountsUsed.deductions[row.name] = account;
			addLine(
				accrualLines,
				account,
				postingSide('credit', row.amount),
				'deduction',
				row.amount,
				{
					slipId: slip.slipId,
					employeeId: slip.employeeId,
					component: row.name,
					amount: dec2(row.amount),
				}
			);
			totalDeductions = add(totalDeductions, row.amount);
		}
		for (const row of slip.employerContributions) {
			if (!row.included || row.amount.isZero()) continue;
			const accounts = mapping.employerContributions.get(row.key);
			if (!accounts?.expenseAccount || !accounts?.liabilityAccount) {
				missing.push(
					`${ref}: employer contribution "${row.name}" needs both an expense account and a liability account in the mapping`
				);
				continue;
			}
			accountsUsed.employerContributions[row.name] = accounts;
			const entry = {
				slipId: slip.slipId,
				employeeId: slip.employeeId,
				component: row.name,
				amount: dec2(row.amount),
			};
			addLine(
				employerLines,
				accounts.expenseAccount,
				postingSide('debit', row.amount),
				'employer_expense',
				row.amount,
				entry
			);
			addLine(
				employerLines,
				accounts.liabilityAccount,
				postingSide('credit', row.amount),
				'employer_liability',
				row.amount,
				entry
			);
			totalEmployer = add(totalEmployer, row.amount);
		}
		totalNet = add(totalNet, slip.net);
	}

	if (!mapping.payrollPayableAccount) {
		missing.push('no account mapped for the payroll payable account');
	}
	if (missing.length > 0) throw missingAccount(missing);

	const totals = zeroTotals();
	totals.earnings = dec2(totalEarnings);
	totals.deductions = dec2(totalDeductions);
	totals.employerContributions = dec2(totalEmployer);
	totals.netPayable = dec2(totalNet);

	for (const slip of slips) {
		if (slip.net.isZero()) continue;
		addLine(
			accrualLines,
			mapping.payrollPayableAccount,
			'credit',
			'payroll_payable',
			slip.net,
			{
				slipId: slip.slipId,
				employeeId: slip.employeeId,
				component: null,
				amount: dec2(slip.net),
			}
		);
	}

	const accrual =
		totalEarnings.isZero() && totalDeductions.isZero()
			? null
			: finishJournal({
					kind: 'accrual',
					month,
					postingDate,
					paymentDate: null,
					lines: accrualLines,
					slips,
					totals,
					accounts: accountsUsed,
					excludedComponents,
				});
	const employerContribution = totalEmployer.isZero()
		? null
		: finishJournal({
				kind: 'employer_contribution',
				month,
				postingDate,
				paymentDate: null,
				lines: employerLines,
				slips,
				totals,
				accounts: accountsUsed,
				excludedComponents,
			});
	return { accrual, employerContribution };
}

// ── Payment builder ─────────────────────────────────────────────────

export interface FrappePaymentJournalInput {
	month: string;
	slips: FrappeJournalSlipInput[];
	accounts: FrappeJournalAccountMapping;
	/** Defaults to each group's payment date. */
	postingDate?: string;
}

export interface FrappePaymentJournals {
	/** One journal per distinct confirmed payment date, in date order. */
	journals: FrappeJournalDto[];
	/** Slips with no payment date; never assumed paid. */
	unpaidSlipIds: number[];
}

/**
 * Payment journals for a whole month batch: debit the accrued payroll
 * payable, credit the bank account, both at the unrounded included net
 * (the sibling `make_bank_entry` amount). Slips with a zero net post no
 * lines. Per-component accounts are not consulted here; the accrual
 * journals own that mapping.
 */
export function buildFrappePayrollPaymentJournals(
	input: FrappePaymentJournalInput
): FrappePaymentJournals {
	const { month } = normalizeFrappeJournalMonth(input?.month);
	const postingOverride = input?.postingDate
		? assertIsoDate(input.postingDate, 'postingDate')
		: null;
	const slips = parseSlips(input.slips);
	const mapping = normalizeMapping(input.accounts);

	const groups = new Map<string, ParsedSlip[]>();
	const unpaidSlipIds: number[] = [];
	for (const slip of slips) {
		if (!slip.paymentDate) {
			unpaidSlipIds.push(slip.slipId);
			continue;
		}
		const group = groups.get(slip.paymentDate) ?? [];
		group.push(slip);
		groups.set(slip.paymentDate, group);
	}
	if (groups.size === 0) return { journals: [], unpaidSlipIds };

	const missing: string[] = [];
	if (!mapping.payrollPayableAccount)
		missing.push('no account mapped for the payroll payable account');
	if (!mapping.bankAccount)
		missing.push('no bank account mapped for the payment journals');
	if (missing.length > 0) throw missingAccount(missing);

	const journals: FrappeJournalDto[] = [];
	for (const paymentDate of [...groups.keys()].sort()) {
		const group = groups.get(paymentDate) ?? [];
		const totalNet = group.reduce((t, s) => add(t, s.net), R(0));
		if (totalNet.isZero()) continue;
		const lines = new Map<string, LineAccumulator>();
		const excludedComponents: FrappeJournalExcludedComponent[] = [];
		collectExcluded(group, 'earnings', excludedComponents);
		collectExcluded(group, 'deductions', excludedComponents);
		collectExcluded(group, 'employerContributions', excludedComponents);
		for (const slip of group) {
			if (slip.net.isZero()) continue;
			const entry = {
				slipId: slip.slipId,
				employeeId: slip.employeeId,
				component: null,
				amount: dec2(slip.net),
			};
			addLine(
				lines,
				mapping.payrollPayableAccount,
				'debit',
				'payroll_payable',
				slip.net,
				entry
			);
			addLine(lines, mapping.bankAccount, 'credit', 'bank', slip.net, entry);
		}
		const totals = zeroTotals();
		totals.earnings = dec2(
			group.reduce((t, s) => add(t, includedSum(s.earnings)), R(0))
		);
		totals.deductions = dec2(
			group.reduce((t, s) => add(t, includedSum(s.deductions)), R(0))
		);
		totals.employerContributions = dec2(
			group.reduce((t, s) => add(t, includedSum(s.employerContributions)), R(0))
		);
		totals.netPayable = dec2(totalNet);
		journals.push(
			finishJournal({
				kind: 'payment',
				month,
				postingDate: postingOverride ?? paymentDate,
				paymentDate,
				lines,
				slips: group,
				totals,
				accounts: {
					earnings: {},
					deductions: {},
					employerContributions: {},
					payrollPayableAccount: mapping.payrollPayableAccount,
					bankAccount: mapping.bankAccount,
				},
				excludedComponents,
			})
		);
	}
	return { journals, unpaidSlipIds: unpaidSlipIds.sort((a, b) => a - b) };
}

// ── Persisted evidence (parent-owned migration) ─────────────────────

/** Any caller-owned connection with the mysql2 `execute` surface. */
export type FrappeJournalDb = SalaryStoreDb;

const JOURNAL_TABLE = 'frappe_payroll_journals';

function errorCode(error: unknown): string {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		return String(error.code ?? '');
	}
	return '';
}

function isStoreUnavailable(error: unknown): boolean {
	const code = errorCode(error);
	return code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR';
}

const storeUnavailable = () =>
	new FrappeJournalError(503, 'journal_store_unavailable', [
		`the ${JOURNAL_TABLE} evidence table is missing or outdated; apply the parent migration before generating journals (preview remains available)`,
	]);

export interface PersistedFrappeJournal {
	id: number | null;
	reference: string;
	kind: FrappeJournalKind;
	revision: number;
	existing: boolean;
}

interface ExistingJournalRow {
	id: unknown;
	reference: unknown;
	revision: unknown;
	status: unknown;
	payload_hash: unknown;
}

/**
 * Persist journal DTOs as immutable evidence, idempotently by content:
 * a posted row with the same payload hash returns as existing; a posted
 * row with different contents is a 409 `journal_conflict` and is never
 * overwritten. When every existing revision for a base reference has been
 * cancelled (reopen), the next revision (`-R2`, `-R3`, …) is allocated
 * and inserted. Call inside the caller's transaction (the
 * `SELECT ... FOR UPDATE` serialises against concurrent generation); the
 * unique key on `reference` is the backstop outside a transaction.
 */
export async function persistFrappePayrollJournals(
	db: FrappeJournalDb,
	journals: readonly (FrappeJournalDto | null)[],
	actorId: number | null
): Promise<PersistedFrappeJournal[]> {
	const results: PersistedFrappeJournal[] = [];
	for (const journal of journals) {
		if (!journal) continue;
		if (
			journal.totalDebit !== journal.totalCredit ||
			!/^[0-9a-f]{64}$/.test(journal.payloadHash)
		) {
			throw invalidInput([
				`journal ${journal.reference} is not a balanced, hashed DTO; refusing to persist it`,
			]);
		}
		const base = frappeJournalBaseReference(journal.reference);
		let existingRows: unknown;
		try {
			[existingRows] = await db.execute(
				`SELECT id, reference, revision, status, payload_hash
           FROM ${JOURNAL_TABLE}
          WHERE reference = ? OR reference LIKE ?
            FOR UPDATE`,
				[base, `${base}-R%`]
			);
		} catch (error) {
			if (isStoreUnavailable(error)) throw storeUnavailable();
			throw error;
		}
		const existing = (
			Array.isArray(existingRows) ? existingRows : []
		) as ExistingJournalRow[];
		const { payloadHash: _submittedHash, ...journalWithoutHash } = journal;
		const hashUnder = (reference: string) =>
			computeFrappeJournalPayloadHash({ ...journalWithoutHash, reference });
		const sameContent = existing.find(
			(row) =>
				String(row.status ?? 'posted') === 'posted' &&
				String(row.payload_hash) === hashUnder(String(row.reference))
		);
		if (sameContent) {
			results.push({
				id: Number(sameContent.id) || null,
				reference: String(sameContent.reference),
				kind: journal.kind,
				revision: Number(sameContent.revision) || 1,
				existing: true,
			});
			continue;
		}
		if (existing.some((row) => String(row.status ?? 'posted') === 'posted')) {
			throw new FrappeJournalError(409, 'journal_conflict', [
				`journal ${base} already exists posted with different contents; cancel it (reopen) before generating a replacement revision`,
			]);
		}
		const revision =
			existing.reduce(
				(max, row) => Math.max(max, Number(row.revision) || 1),
				0
			) + 1;
		const reference = revision === 1 ? base : `${base}-R${revision}`;
		const dto: FrappeJournalDto = {
			...journalWithoutHash,
			reference,
			payloadHash: computeFrappeJournalPayloadHash({
				...journalWithoutHash,
				reference,
			}),
		};
		let insertResult: unknown;
		try {
			[insertResult] = await db.execute(
				`INSERT INTO ${JOURNAL_TABLE}
           (reference, kind, month, posting_date, payment_date, payload_hash,
            payload, total_debit, total_credit, slip_count, status, revision, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?)`,
				[
					dto.reference,
					dto.kind,
					dto.month,
					dto.postingDate,
					dto.paymentDate,
					dto.payloadHash,
					JSON.stringify(dto),
					dto.totalDebit,
					dto.totalCredit,
					dto.slipCount,
					revision,
					actorId,
				]
			);
		} catch (error) {
			if (isStoreUnavailable(error)) throw storeUnavailable();
			if (errorCode(error) === 'ER_DUP_ENTRY') {
				throw new FrappeJournalError(409, 'journal_conflict', [
					`journal ${reference} was created concurrently; regenerate inside a transaction to read the existing evidence`,
				]);
			}
			throw error;
		}
		let insertId: number | null = null;
		if (
			typeof insertResult === 'object' &&
			insertResult !== null &&
			'insertId' in insertResult
		) {
			insertId = Number(insertResult.insertId) || null;
		}
		results.push({
			id: insertId,
			reference,
			kind: journal.kind,
			revision,
			existing: false,
		});
	}
	return results;
}

/**
 * Void every posted journal of a month in place (reopen): rows and payloads
 * stay as cancelled evidence; a later regeneration allocates `-R<n>`
 * revisions. Returns how many journals were cancelled.
 */
export async function cancelFrappePayrollJournals(
	db: FrappeJournalDb,
	monthInput: string
): Promise<number> {
	const { month } = normalizeFrappeJournalMonth(monthInput);
	let result: unknown;
	try {
		[result] = await db.execute(
			`UPDATE ${JOURNAL_TABLE} SET status = 'cancelled'
          WHERE month = ? AND status = 'posted'`,
			[month]
		);
	} catch (error) {
		if (isStoreUnavailable(error)) throw storeUnavailable();
		throw error;
	}
	if (
		typeof result === 'object' &&
		result !== null &&
		'affectedRows' in result
	) {
		return Number(result.affectedRows) || 0;
	}
	return 0;
}

export interface StoredFrappeJournal {
	id: number;
	reference: string;
	kind: string;
	month: string;
	postingDate: string | null;
	paymentDate: string | null;
	status: string;
	revision: number;
	payloadHash: string;
	payload: FrappeJournalDto | null;
	totalDebit: number;
	totalCredit: number;
	slipCount: number;
	createdBy: number | null;
	createdAt: string | null;
}

function dateOnlyText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text =
		value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
	return text.slice(0, 10) || null;
}

export interface ReadFrappePayrollJournalsOptions {
	status?: FrappeJournalStatus | 'all';
}

/** Persisted evidence rows for one month (posted only unless overridden). */
export async function readFrappePayrollJournals(
	db: FrappeJournalDb,
	monthInput: string,
	options: ReadFrappePayrollJournalsOptions = {}
): Promise<StoredFrappeJournal[]> {
	const { month } = normalizeFrappeJournalMonth(monthInput);
	const status = options.status ?? 'posted';
	let rows: unknown;
	try {
		[rows] = await db.execute(
			`SELECT id, reference, kind, month, posting_date, payment_date,
            status, revision, payload_hash, payload, total_debit, total_credit,
            slip_count, created_by, created_at
       FROM ${JOURNAL_TABLE}
      WHERE month = ?${status === 'all' ? '' : ' AND status = ?'}
      ORDER BY kind ASC, revision ASC, id ASC`,
			status === 'all' ? [month] : [month, status]
		);
	} catch (error) {
		if (isStoreUnavailable(error)) throw storeUnavailable();
		throw error;
	}
	if (!Array.isArray(rows)) return [];
	return rows.map((raw) => {
		const row = raw as Record<string, unknown>;
		let payload: FrappeJournalDto | null = null;
		if (typeof row.payload === 'string') {
			try {
				payload = JSON.parse(row.payload) as FrappeJournalDto;
			} catch {
				payload = null;
			}
		} else if (row.payload && typeof row.payload === 'object') {
			payload = row.payload as FrappeJournalDto;
		}
		return {
			id: Number(row.id),
			reference: String(row.reference),
			kind: String(row.kind),
			month: dateOnlyText(row.month) ?? month,
			postingDate: dateOnlyText(row.posting_date),
			paymentDate: dateOnlyText(row.payment_date),
			status: String(row.status ?? 'posted'),
			revision: Number(row.revision) || 1,
			payloadHash: String(row.payload_hash),
			payload,
			totalDebit: Number(row.total_debit),
			totalCredit: Number(row.total_credit),
			slipCount: Number(row.slip_count),
			createdBy:
				row.created_by === null || row.created_by === undefined
					? null
					: Number(row.created_by),
			createdAt:
				row.created_at instanceof Date
					? row.created_at.toISOString()
					: row.created_at === null || row.created_at === undefined
						? null
						: String(row.created_at),
		};
	});
}
