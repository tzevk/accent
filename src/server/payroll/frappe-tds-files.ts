import Decimal from 'decimal.js';
import { R } from '@/lib/money';
import { StatutoryExportError } from './frappe-statutory-files';
import type { StatutoryEmployeeRef } from './frappe-statutory-files';

/**
 * Offline TDS data assembly: sanitize-gated REVIEW drafts of the Frappe India
 * Payroll filing provider's Sheet JSON workbooks, built purely from finalized
 * new-mode Frappe-priced Payroll Slip snapshots (`payroll_slips.frappe_snapshot`).
 *
 * This module mirrors the sibling provider pipeline's *offline* stages only:
 * - `tds/data_assembly.py` — one deductee line per (employee, month) where the
 *   income-tax deduction component is > 0, amount paid = gross pay, challan
 *   matched by the salary month the challan pays for (earliest challan wins,
 *   a sole quarter challan takes every row), PAN read from the Employee master.
 * - `tds/sheet_json.py` — the Sheet JSON workbook shapes for `form24q_workbook`
 *   (FY starting before 2026) and `form138_workbook` (Income-tax Act 2025,
 *   FY starting 2026), including headers, Sandbox tokens, epoch-ms IST dates
 *   and the Annexure II salary-detail blanks from the vendored schemas.
 * - `tds/filing.py` / `sheet_json.challan_payment_mismatches` local gates —
 *   deductor completeness, deductee PAN format, challan over-draw (₹1
 *   tolerance) and deduction-vs-deposit reconciliation.
 *
 * It never submits anything: no Sandbox validation, TXT/FVU generation or
 * Income Tax Department e-filing, and no persistence. Every file this module
 * produces is a REVIEW draft for operator checking; the filename carries a
 * `REVIEW_` prefix and `review.label` says so in words.
 *
 * Deliberate deviations / operator-supplied inputs (Accent freezes no source
 * for these, so nothing is guessed):
 * - Deductor and Responsible Person particulars are explicit operator input.
 *   Mandatory-for-schema fields are refused by name instead of surfacing as
 *   an opaque "TAN mismatch" at a portal.
 * - Challans are explicit operator input (Accent records no challan ledger).
 *   `previouslyUtilised` defaults to a confirmed 0 unless the operator states
 *   what earlier returns drew (the sibling computes it from submitted returns).
 * - Monthly surcharge / health-and-education-cess splits are not recorded on
 *   Accent slips (the monthly Income Tax deduction is a lump). They default
 *   to 0 exactly as the sibling assembly leaves unset deductee fields at
 *   `flt()` = 0, and the operator may override per row via `chargeSplits`;
 *   challan reconciliation then uses the overridden figures.
 * - 24Q payee classification (`opting_new_regime`, `employee_category`,
 *   `is_pan_operative`) has no verified Accent source field, so it is never
 *   guessed: the operator supplies it per employee or as an explicit global
 *   default, and preparation is refused while any of it is missing.
 * - PANs come from the caller (`employees.pan`, the column the payslip PDFs
 *   already read as `pan_number`) or an explicit operator `panOverrides`
 *   entry; malformed PANs are refused, never replaced with a placeholder.
 * - Payment/deduction dates use the caller-supplied verified slip
 *   `payment_date` (mirroring the sibling's posting date) and fall back to
 *   the first day of the salary month (mirroring its start-date fallback);
 *   fallbacks are reported in `review.dateFallbacks`.
 * - Opening (previous-employer) tax evidence is read from the snapshot's
 *   frozen `incomeTaxEvidence.openingTaxableEarnings/openingTaxDeducted`;
 *   operator-supplied opening evidence must reconcile to those frozen figures
 *   exactly. As in the sibling, the Annexure II previous-employer columns are
 *   left blank; the validated opening figures ride along in `review.opening`.
 * - Form 138 has no salary-detail sheet in the sibling schema, so the Q4
 *   annexure exists only for Form 24Q. Its six sibling-filled columns come
 *   from operator-supplied annual figures reconciled to the latest quarter
 *   slip's frozen `annualTax`.
 *
 * Not possible from Accent data (requiring external systems): Sandbox
 * potential-notice validation, CSI/TRACES challan verification, FVU/TXT
 * generation, e-filing, Form 16/16A, and proof of previously-utilised challan
 * amounts. See `TDS_REVIEW_UNSUPPORTED`.
 */

export type TdsQuarter = 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type TdsWorkbookName = 'form24q_workbook' | 'form138_workbook';

/** Features of the sibling filing pipeline that need external data/systems. */
export const TDS_REVIEW_UNSUPPORTED: readonly string[] = [
	'Sandbox validation (potential notices), TXT/FVU generation and Income Tax e-filing are never performed; this is a local review draft only.',
	'CSI/TRACES challan verification (OTP download) cannot run from Accent data; challans supplied by the operator are taken as stated.',
	'Previously-utilised challan amounts are operator-supplied (default a confirmed 0); Accent stores no earlier TDS returns to compute them from.',
	'Deductor and Responsible Person particulars are operator-supplied; Accent stores no deductor master for them.',
	'Monthly surcharge and health-and-education-cess splits are not recorded on slips; they default to 0 as in the sibling assembly unless overridden per row.',
	'Form 24Q payee classification (opting_new_regime, employee_category, is_pan_operative) is operator-supplied; Accent has no verified source field for it.',
	'Annexure II detail beyond the six columns the sibling fills is left blank exactly as the sibling leaves it; Form 138 has no salary-detail sheet at all.',
	'Form 16/16A generation is out of scope.',
] as const;

export const TDS_REVIEW_LABEL =
	'REVIEW ONLY — offline data-assembly draft; not Sandbox-validated and not submitted to the Income Tax Department.';

/** Employee-master identity the caller supplies per slip (PAN verified: employees.pan). */
export interface TdsEmployeeIdentity {
	employeeCode: string;
	firstName?: string | null;
	middleName?: string | null;
	lastName?: string | null;
	/** employees.pan as recorded; validated in the format the filing schema accepts. */
	pan?: string | null;
}

export interface TdsSlipInput {
	identity: TdsEmployeeIdentity;
	/** payroll_slips.frappe_snapshot as returned by the driver (object or JSON string). */
	snapshot: unknown;
	/** Salary month: 'YYYY-MM' or 'YYYY-MM-01' (a driver Date is normalized by the route). */
	month: string;
	/** Verified slip payment date 'YYYY-MM-DD' when recorded; falls back to month start. */
	paymentDate?: string | null;
}

/** Deductor / Responsible Person particulars, operator-supplied per preparation. */
export interface TdsPartyInput {
	name?: string | null;
	designation?: string | null;
	pan?: string | null;
	tan?: string | null;
	branch?: string | null;
	gstin?: string | null;
	flatDoorBlockNumber?: string | null;
	postOffice?: string | null;
	roadStreet?: string | null;
	areaLocality?: string | null;
	district?: string | null;
	state?: string | null;
	postalCode?: string | null;
	email?: string | null;
	mobile?: string | null;
	country?: string | null;
	contactCountryCode?: string | null;
	contactNumber?: string | null;
	/** 138 deductor_type; a ' - ' suffix label is stripped as the sibling does. */
	deductorType?: string | null;
	governmentStateCode?: string | null;
	ministryCode?: string | null;
	ministryNameOther?: string | null;
	accountOfficeIdentificationNumber?: string | null;
}

/** One challan, operator-supplied (Accent keeps no challan ledger). */
export interface TdsChallanInput {
	challanSerialNo: string | number;
	/** 7-digit BSR code (sibling TDS Challan validation). */
	bsrCode: string;
	/** Deposit date 'YYYY-MM-DD'. */
	challanDate: string;
	/**
	 * Salary month this challan pays for: 'YYYY-MM' or a month name ('June').
	 * Defaults to the month before challanDate (sibling set_deduction_month),
	 * kept year-aware here instead of the sibling's month-name-only form.
	 */
	deductionMonth?: string | null;
	tdsAmount?: number | string | null;
	surchargeAmount?: number | string | null;
	educationCess?: number | string | null;
	interest?: number | string | null;
	fee?: number | string | null;
	others?: number | string | null;
	/** When given, must match the breakup within ₹1 (sibling validate_breakup). */
	depositAmount?: number | string | null;
	/** Tax earlier returns already drew; defaults to a confirmed 0. */
	previouslyUtilised?: number | string | null;
}

/** Explicit per-row challan allocation; wins over the month map. */
export interface TdsChallanAllocationInput {
	employeeCode: string;
	month: string;
	challanSerialNo: string | number;
	bsrCode?: string | null;
}

/** Explicit per-row surcharge/cess split overriding the sibling's unset=0. */
export interface TdsChargeSplitInput {
	employeeCode: string;
	month: string;
	surcharge?: number | string | null;
	healthAndEducationCess?: number | string | null;
}

/** Explicit per-row payment-sheet extras (sibling deductee fields). */
export interface TdsRowOverrideInput {
	employeeCode: string;
	month: string;
	taxDeposited?: number | string | null;
	reasonForLowerDeduction?: string | null;
	certificateNumber?: string | null;
}

/** 24Q payee classification; never guessed (operator input only). */
export interface TdsPayeeClassificationInput {
	employeeCode: string;
	optingNewRegime?: boolean | null;
	employeeCategory?: string | null;
	isPanOperative?: boolean | null;
}

export interface TdsPayeeClassificationDefaults {
	optingNewRegime?: boolean | null;
	employeeCategory?: string | null;
	isPanOperative?: boolean | null;
}

/** Operator-supplied opening (previous-employer) evidence; must reconcile to the snapshot. */
export interface TdsOpeningEvidenceInput {
	employeeCode: string;
	taxableEarnings?: number | string | null;
	taxDeducted?: number | string | null;
}

/** Operator-supplied annual figures for the Q4 (24Q) Annexure II sheet. */
export interface TdsAnnualSalaryInput {
	employeeCode: string;
	grossSalary: number | string;
	totalTax: number | string;
}

export interface TdsReviewOptions {
	/** Calendar year the Indian financial year starts in (Apr). E.g. 2025 = FY 2025-26. */
	financialYearStartYear: number;
	quarter: TdsQuarter;
	deductor: TdsPartyInput;
	responsiblePerson?: TdsPartyInput | null;
	challans: readonly TdsChallanInput[];
	challanAllocations?: readonly TdsChallanAllocationInput[] | null;
	chargeSplits?: readonly TdsChargeSplitInput[] | null;
	rowOverrides?: readonly TdsRowOverrideInput[] | null;
	payeeClassifications?: readonly TdsPayeeClassificationInput[] | null;
	payeeDefaults?: TdsPayeeClassificationDefaults | null;
	panOverrides?: Readonly<Record<string, string | null | undefined>> | null;
	openingTaxEvidence?: readonly TdsOpeningEvidenceInput[] | null;
	annualSalaryByEmployee?: readonly TdsAnnualSalaryInput[] | null;
}

export type TdsSheetJsonValue = string | number | boolean | null;

export interface TdsSheetListBlock {
	name: string;
	'@entity': 'list';
	items: Record<string, TdsSheetJsonValue>[];
}

export interface TdsSheetTableBlock {
	name: string;
	'@entity': 'table';
	header: string[];
	rows: TdsSheetJsonValue[][];
}

export interface TdsSheet {
	name: string;
	'@entity': 'sheet';
	blocks: (TdsSheetListBlock | TdsSheetTableBlock)[];
}

export interface TdsWorkbook {
	name: TdsWorkbookName;
	'@entity': 'workbook';
	sheets: TdsSheet[];
}

export interface TdsReviewOpening {
	employeeCode: string;
	taxableEarnings: number;
	taxDeducted: number;
}

export interface TdsFile {
	filename: string;
	contentType: string;
	/** The Sheet JSON workbook, exactly as the sibling uploads it. */
	body: string;
	workbook: TdsWorkbook;
	rowCount: number;
	totals: {
		amountPaid: number;
		taxDeducted: number;
		taxDeposited: number;
	};
	review: {
		label: string;
		status: 'not_submitted';
		workbook: TdsWorkbookName;
		form: string;
		financialYear: string;
		quarter: TdsQuarter;
		months: string[];
		payeeCount: number;
		paymentRowCount: number;
		dateFallbacks: string[];
		opening: TdsReviewOpening[];
		unsupported: readonly string[];
	};
}

// --- Quarter / FY helpers ------------------------------------------------------

const QUARTER_OFFSET: Record<TdsQuarter, number> = {
	Q1: 0,
	Q2: 3,
	Q3: 6,
	Q4: 9,
};

export function parseTdsQuarter(
	value: string | null | undefined
): TdsQuarter | null {
	if (!value) return null;
	const v = value.trim().toUpperCase();
	return v === 'Q1' || v === 'Q2' || v === 'Q3' || v === 'Q4' ? v : null;
}

/** Indian FY (Apr–Mar) quarter containing a 'YYYY-MM' month key. */
export function tdsQuarterForMonth(monthKey: string): {
	financialYearStartYear: number;
	quarter: TdsQuarter;
} | null {
	const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	if (month < 1 || month > 12) return null;
	const financialYearStartYear = month >= 4 ? year : year - 1;
	const offset = (month - 4 + 12) % 12;
	const quarter = (['Q1', 'Q2', 'Q3', 'Q4'] as TdsQuarter[])[
		Math.floor(offset / 3)
	];
	return { financialYearStartYear, quarter };
}

export interface TdsQuarterMonth {
	year: number;
	monthNumber: number;
	/** 'YYYY-MM' */
	monthKey: string;
	/** Stored slip month 'YYYY-MM-01' (payroll_slips.month is a DATE). */
	month: string;
	monthName: string;
}

export const TDS_MONTH_NAMES: Record<number, string> = {
	1: 'January',
	2: 'February',
	3: 'March',
	4: 'April',
	5: 'May',
	6: 'June',
	7: 'July',
	8: 'August',
	9: 'September',
	10: 'October',
	11: 'November',
	12: 'December',
};

/** The three calendar months of a financial-year quarter (April-start FY). */
export function tdsQuarterMonths(
	financialYearStartYear: number,
	quarter: TdsQuarter
): TdsQuarterMonth[] {
	const startMonth = 4 + QUARTER_OFFSET[quarter]; // 4,7,10,13
	const months: TdsQuarterMonth[] = [];
	for (let i = 0; i < 3; i++) {
		const absolute = startMonth + i; // April-based, may exceed 12
		const year = financialYearStartYear + Math.floor((absolute - 1) / 12);
		const monthNumber = ((absolute - 1) % 12) + 1;
		const mm = String(monthNumber).padStart(2, '0');
		months.push({
			year,
			monthNumber,
			monthKey: `${year}-${mm}`,
			month: `${year}-${mm}-01`,
			monthName: TDS_MONTH_NAMES[monthNumber],
		});
	}
	return months;
}

/** Income-tax Act 2025 renumbering: FY starting 2026 files Form 138. */
export function workbookForFinancialYearStart(financialYearStartYear: number): {
	workbook: TdsWorkbookName;
	form: string;
} {
	return financialYearStartYear >= 2026
		? { workbook: 'form138_workbook', form: 'Form138' }
		: { workbook: 'form24q_workbook', form: 'Form24Q' };
}

// --- Small value helpers -------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function toRecord(value: unknown): JsonRecord | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as JsonRecord)
		: null;
}

function toFiniteNumber(value: unknown): number | undefined {
	if (typeof value === 'number')
		return Number.isFinite(value) ? value : undefined;
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function numberField(
	record: JsonRecord,
	names: readonly string[]
): number | undefined {
	for (const name of names) {
		if (Object.prototype.hasOwnProperty.call(record, name)) {
			return toFiniteNumber(record[name]);
		}
	}
	return undefined;
}

function stringField(
	record: JsonRecord,
	names: readonly string[]
): string | undefined {
	for (const name of names) {
		if (Object.prototype.hasOwnProperty.call(record, name)) {
			const value = record[name];
			if (typeof value === 'string') return value;
			if (typeof value === 'number' && Number.isFinite(value))
				return String(value);
			return undefined;
		}
	}
	return undefined;
}

function text(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed;
}

function dec(value: number): Decimal {
	return R(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function moneyEqual(a: number, b: number): boolean {
	return dec(a).equals(dec(b));
}

function moneyNumber(value: Decimal): number {
	return value.toNumber();
}

const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAN_PATTERN = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
const PAN_PLACEHOLDERS = new Set(['PANNOTAVBL', 'PANAPPLIED', 'PANINVALID']);

function normalizePan(value: unknown): string {
	return (typeof value === 'string' ? value : '').trim().toUpperCase();
}

function isValidDeducteePan(pan: string): boolean {
	return PAN_PATTERN.test(pan) || PAN_PLACEHOLDERS.has(pan);
}

/** IST-midnight epoch ms, as the sibling's CSI date range produces. */
function epochMsIst(dateText: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	return Date.UTC(year, month - 1, day) - (5 * 60 + 30) * 60 * 1000;
}

function validDateText(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return epochMsIst(trimmed) === null ? null : trimmed;
}

/** 'YYYY-MM' / 'YYYY-MM-01' / 'June' (scoped to the FY) -> 'YYYY-MM', or null. */
function normalizeMonthKey(
	value: unknown,
	financialYearStartYear: number
): string | null {
	const raw = text(value);
	if (!raw) return null;
	const short = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(raw);
	if (short) {
		const month = Number(short[2]);
		return month >= 1 && month <= 12 ? `${short[1]}-${short[2]}` : null;
	}
	const lowered = raw.toLowerCase();
	for (let month = 1; month <= 12; month++) {
		if (TDS_MONTH_NAMES[month].toLowerCase() === lowered) {
			const year =
				month >= 4 ? financialYearStartYear : financialYearStartYear + 1;
			return `${year}-${String(month).padStart(2, '0')}`;
		}
	}
	return null;
}

function employeeRef(identity: TdsEmployeeIdentity): StatutoryEmployeeRef {
	return {
		employeeCode: identity.employeeCode,
		employeeName: [identity.firstName, identity.middleName, identity.lastName]
			.map((part) => (part ?? '').trim())
			.filter(Boolean)
			.join(' '),
	};
}

function refusal(
	status: number,
	code: string,
	message: string,
	employees: StatutoryEmployeeRef[],
	missing?: string[]
): StatutoryExportError {
	return new StatutoryExportError(status, code, message, employees, missing);
}

function inputRefusal(
	code: string,
	message: string,
	missing?: string[]
): StatutoryExportError {
	return refusal(400, code, message, [], missing);
}

// --- Snapshot preparation ------------------------------------------------------

/** Parse the raw DB snapshot value; null when absent, unparsable or not version 1. */
function parseSnapshot(raw: unknown): JsonRecord | null {
	let value: unknown = raw;
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	}
	const record = toRecord(value);
	if (!record || record.version !== 1) return null;
	return record;
}

const TAX_COMPONENT_NAMES = new Set(['income tax', 'tds']);

interface PreparedSlip {
	identity: TdsEmployeeIdentity;
	ref: StatutoryEmployeeRef;
	monthKey: string;
	monthName: string;
	paymentDateText: string;
	usedFallbackDate: boolean;
	grossPay: number;
	/** Snapshot top-level monthly deduction (₹). */
	taxDeducted: number;
	/** Snapshot top-level current-month taxable earnings (₹). */
	taxableEarnings: number;
	evidence: {
		deduction: number;
		taxableEarnings: number;
		annualTax: number;
		openingTaxableEarnings: number;
		openingTaxDeducted: number;
	};
}

function grossPayFor(snapshot: JsonRecord, ref: StatutoryEmployeeRef): number {
	const scalar = numberField(snapshot, ['grossPay', 'gross_pay', 'gross']);
	if (scalar !== undefined) return scalar;
	const rows = snapshot.earnings;
	if (!Array.isArray(rows)) {
		throw refusal(
			409,
			'tds_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) records no grossPay and no earnings rows; amount paid cannot be derived.`,
			[ref],
			['grossPay']
		);
	}
	let total = R(0);
	for (const row of rows) {
		const record = toRecord(row);
		if (!record || stringField(record, ['name']) === undefined) {
			throw refusal(
				409,
				'tds_snapshot_missing',
				`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) has a malformed earnings row.`,
				[ref]
			);
		}
		if (record.excludeFromTotal === true) continue;
		const amount = numberField(record, ['amount']);
		if (amount === undefined) {
			throw refusal(
				409,
				'tds_snapshot_missing',
				`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) has an earnings row without an amount.`,
				[ref]
			);
		}
		total = total.plus(amount);
	}
	return total.toNumber();
}

function prepareSlip(
	slip: TdsSlipInput,
	quarterMonths: readonly TdsQuarterMonth[],
	financialYearStartYear: number
): PreparedSlip {
	const ref = employeeRef(slip.identity);
	const monthKey = normalizeMonthKey(slip.month, financialYearStartYear);
	const quarterMonth = monthKey
		? quarterMonths.find((m) => m.monthKey === monthKey)
		: undefined;
	if (!quarterMonth) {
		throw inputRefusal(
			'tds_input_invalid',
			`Slip month '${String(slip.month)}' for ${ref.employeeCode} is outside the requested quarter.`
		);
	}

	const snapshot = parseSnapshot(slip.snapshot);
	if (!snapshot) {
		throw refusal(
			409,
			'tds_snapshot_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) has no usable Frappe snapshot; only finalized Frappe-priced slips can be assembled into a TDS review file.`,
			[ref]
		);
	}

	const taxDeducted = numberField(snapshot, [
		'taxDeducted',
		'tax_deducted',
		'tds',
	]);
	const evidenceRecord = toRecord(snapshot.incomeTaxEvidence);
	const evidenceDeduction = evidenceRecord
		? numberField(evidenceRecord, ['deduction'])
		: undefined;
	const missing: string[] = [];
	if (taxDeducted === undefined) missing.push('taxDeducted');
	if (!evidenceRecord) missing.push('incomeTaxEvidence');
	else if (evidenceDeduction === undefined)
		missing.push('incomeTaxEvidence.deduction');
	if (missing.length > 0) {
		throw refusal(
			409,
			'tds_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) is missing reviewed income-tax evidence: ${missing.join(', ')}. Regenerate the finalized slip before preparing a TDS review file.`,
			[ref],
			missing
		);
	}
	const evidenceFields = {
		deduction: evidenceDeduction as number,
		taxableEarnings: numberField(evidenceRecord as JsonRecord, [
			'taxableEarnings',
		]),
		annualTax: numberField(evidenceRecord as JsonRecord, ['annualTax']),
		openingTaxableEarnings: numberField(evidenceRecord as JsonRecord, [
			'openingTaxableEarnings',
		]),
		openingTaxDeducted: numberField(evidenceRecord as JsonRecord, [
			'openingTaxDeducted',
		]),
	};
	const evidenceMissing = Object.entries(evidenceFields)
		.filter(([, value]) => value === undefined)
		.map(([key]) => `incomeTaxEvidence.${key}`);
	// Opening fields are only mandatory on rows that carry TDS; a zero-tax row
	// contributes nothing and the sibling assembly never reads it.
	if ((taxDeducted as number) > 0 && evidenceMissing.length > 0) {
		throw refusal(
			409,
			'tds_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) has incomplete income-tax evidence: ${evidenceMissing.join(', ')}.`,
			[ref],
			evidenceMissing
		);
	}
	const taxableEarnings = numberField(snapshot, [
		'taxableEarnings',
		'taxable_earnings',
	]);
	if ((taxDeducted as number) > 0 && taxableEarnings === undefined) {
		throw refusal(
			409,
			'tds_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) records no taxableEarnings.`,
			[ref],
			['taxableEarnings']
		);
	}

	// Reconcile the frozen monthly deduction three ways: top-level scalar,
	// income-tax evidence deduction, and the stored deduction rows.
	if (!moneyEqual(taxDeducted as number, evidenceDeduction as number)) {
		throw refusal(
			409,
			'tds_amount_mismatch',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) does not reconcile: taxDeducted ${taxDeducted} != incomeTaxEvidence.deduction ${evidenceDeduction}.`,
			[ref]
		);
	}
	const deductionRows = snapshot.deductions;
	if (!Array.isArray(deductionRows)) {
		throw refusal(
			409,
			'tds_snapshot_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) records no deduction rows.`,
			[ref]
		);
	}
	let componentTax = R(0);
	for (const row of deductionRows) {
		const record = toRecord(row);
		const name = record ? stringField(record, ['name']) : undefined;
		const amount = record ? numberField(record, ['amount']) : undefined;
		if (!record || name === undefined || amount === undefined) {
			throw refusal(
				409,
				'tds_snapshot_missing',
				`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) has a malformed deduction row.`,
				[ref]
			);
		}
		if (TAX_COMPONENT_NAMES.has(name.trim().toLowerCase())) {
			componentTax = componentTax.plus(amount);
		}
	}
	if (!dec(componentTax.toNumber()).equals(dec(taxDeducted as number))) {
		throw refusal(
			409,
			'tds_amount_mismatch',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) (${quarterMonth.monthKey}) does not reconcile: income-tax deduction rows total ${componentTax.toNumber()} != taxDeducted ${taxDeducted}.`,
			[ref]
		);
	}

	const paymentDateText = validDateText(slip.paymentDate);
	return {
		identity: slip.identity,
		ref,
		monthKey: quarterMonth.monthKey,
		monthName: quarterMonth.monthName,
		paymentDateText: paymentDateText ?? `${quarterMonth.monthKey}-01`,
		usedFallbackDate: paymentDateText === null,
		grossPay: grossPayFor(snapshot, ref),
		taxDeducted: taxDeducted as number,
		taxableEarnings: taxableEarnings ?? 0,
		evidence: {
			deduction: evidenceFields.deduction,
			taxableEarnings: evidenceFields.taxableEarnings ?? 0,
			annualTax: evidenceFields.annualTax ?? 0,
			openingTaxableEarnings: evidenceFields.openingTaxableEarnings ?? 0,
			openingTaxDeducted: evidenceFields.openingTaxDeducted ?? 0,
		},
	};
}

// --- Challans ------------------------------------------------------------------

interface PreparedChallan {
	key: string;
	serial: string;
	bsrCode: string;
	challanDateText: string;
	deductionMonthKey: string | null;
	tdsAmount: number;
	surchargeAmount: number;
	educationCess: number;
	interest: number;
	fee: number;
	others: number;
	taxComponent: number;
	previouslyUtilised: number;
}

function challanAmount(
	value: number | string | null | undefined,
	field: string
): number {
	if (value === null || value === undefined || value === '') return 0;
	const parsed = toFiniteNumber(value);
	if (parsed === undefined || parsed < 0) {
		throw inputRefusal(
			'tds_challan_invalid',
			`Challan amount ${field} must be a non-negative number.`,
			[field]
		);
	}
	return parsed;
}

function prepareChallans(
	challans: readonly TdsChallanInput[],
	financialYearStartYear: number
): PreparedChallan[] {
	const prepared: PreparedChallan[] = [];
	for (const challan of challans) {
		const serial = text(String(challan.challanSerialNo ?? ''));
		const bsrCode = text(challan.bsrCode);
		const challanDateText = validDateText(challan.challanDate);
		if (!serial || !bsrCode || !challanDateText) {
			throw inputRefusal(
				'tds_challan_invalid',
				'Each challan needs a serial number, a BSR code and a YYYY-MM-DD challan date.',
				[
					...(!serial ? ['challanSerialNo'] : []),
					...(!bsrCode ? ['bsrCode'] : []),
					...(!challanDateText ? ['challanDate'] : []),
				]
			);
		}
		if (!/^\d{7}$/.test(bsrCode)) {
			throw inputRefusal(
				'tds_challan_invalid',
				`BSR code '${bsrCode}' for challan ${serial} must be 7 digits.`,
				['bsrCode']
			);
		}
		const tdsAmount = challanAmount(challan.tdsAmount, 'tdsAmount');
		const surchargeAmount = challanAmount(
			challan.surchargeAmount,
			'surchargeAmount'
		);
		const educationCess = challanAmount(challan.educationCess, 'educationCess');
		const interest = challanAmount(challan.interest, 'interest');
		const fee = challanAmount(challan.fee, 'fee');
		const others = challanAmount(challan.others, 'others');
		const breakup =
			tdsAmount + surchargeAmount + educationCess + interest + fee + others;
		if (
			challan.depositAmount !== null &&
			challan.depositAmount !== undefined &&
			challan.depositAmount !== ''
		) {
			const deposit = challanAmount(challan.depositAmount, 'depositAmount');
			if (Math.abs(breakup - deposit) > 1) {
				throw inputRefusal(
					'tds_challan_invalid',
					`Challan ${serial}: deposit ${deposit} does not match the breakup total ${breakup} (tolerance ₹1).`,
					['depositAmount']
				);
			}
		}
		let deductionMonthKey = normalizeMonthKey(
			challan.deductionMonth,
			financialYearStartYear
		);
		if (!deductionMonthKey) {
			// Sibling default: the salary month a challan paid on challan_date
			// covers is the previous month (year-aware here).
			const [y, m] = challanDateText.split('-').map(Number);
			const prev = new Date(Date.UTC(y, m - 2, 1));
			deductionMonthKey = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
		}
		prepared.push({
			key: `${serial}|${bsrCode}`,
			serial,
			bsrCode,
			challanDateText,
			deductionMonthKey,
			tdsAmount,
			surchargeAmount,
			educationCess,
			interest,
			fee,
			others,
			taxComponent: tdsAmount + surchargeAmount + educationCess,
			previouslyUtilised: challanAmount(
				challan.previouslyUtilised,
				'previouslyUtilised'
			),
		});
	}
	// Earliest challan wins per month, deterministically (sibling sorts by
	// challan date then name before taking the first per month).
	prepared.sort(
		(a, b) =>
			a.challanDateText.localeCompare(b.challanDateText) ||
			a.serial.localeCompare(b.serial)
	);
	return prepared;
}

// --- Payer sheet ---------------------------------------------------------------

/** 24Q schema state enum (vendored form24q_workbook payer blocks). */
const FORM24Q_STATES = new Set(
	[
		'ANDAMAN AND NICOBAR ISLANDS',
		'ANDHRA PRADESH',
		'ARUNACHAL PRADESH',
		'ASSAM',
		'BIHAR',
		'CHANDIGARH',
		'DADRA & NAGAR HAVELI AND DAMAN & DIU',
		'DELHI',
		'GOA',
		'GUJARAT',
		'HARYANA',
		'HIMACHAL PRADESH',
		'JAMMU & KASHMIR',
		'KARNATAKA',
		'KERALA',
		'LAKSHWADEEP',
		'MADHYA PRADESH',
		'MAHARASHTRA',
		'MANIPUR',
		'MEGHALAYA',
		'MIZORAM',
		'NAGALAND',
		'ODISHA',
		'PONDICHERRY',
		'PUNJAB',
		'RAJASTHAN',
		'SIKKIM',
		'TAMIL NADU',
		'TRIPURA',
		'UTTAR PRADESH',
		'WEST BENGAL',
		'CHHATTISGARH',
		'UTTARAKHAND',
		'JHARKHAND',
		'TELANGANA',
		'LADAKH',
	].map((s) => s.toUpperCase())
);

function canonical24qState(value: string | null): string | null {
	if (!value) return null;
	const upper = value.trim().toUpperCase();
	return FORM24Q_STATES.has(upper) ? upper : null;
}

function listBlock(
	name: string,
	items: readonly (readonly [string, TdsSheetJsonValue])[]
): TdsSheetListBlock {
	return {
		name,
		'@entity': 'list',
		items: items.map(([key, value]) => ({ [key]: value })),
	};
}

function tableBlock(
	name: string,
	header: readonly string[],
	rows: TdsSheetJsonValue[][]
): TdsSheetTableBlock {
	return { name, '@entity': 'table', header: [...header], rows };
}

function sheet(name: string, blocks: TdsSheet['blocks']): TdsSheet {
	return { name, '@entity': 'sheet', blocks };
}

function contactNumberOf(party: TdsPartyInput): string | null {
	return text(party.contactNumber) ?? text(party.mobile);
}

function validatePartyPanTan(party: TdsPartyInput, label: string) {
	const pan = text(party.pan);
	if (pan && !PAN_PATTERN.test(pan.toUpperCase())) {
		throw refusal(
			409,
			'tds_deductor_incomplete',
			`${label} PAN '${pan}' is not a valid PAN (expected AAAAA9999A).`,
			[],
			[`${label}: pan`]
		);
	}
	const tan = text(party.tan);
	if (tan && !TAN_PATTERN.test(tan.toUpperCase())) {
		throw refusal(
			409,
			'tds_deductor_incomplete',
			`${label} TAN '${tan}' is not a valid TAN (expected AAAA99999A).`,
			[],
			[`${label}: tan`]
		);
	}
}

interface PayerValues {
	block: string;
	label: string;
	values: Record<string, TdsSheetJsonValue>;
}

/**
 * Build payer + responsible-person list blocks and refuse, by schema field
 * label, anything the workbook refuses as null (sibling missing_payer_fields).
 */
function buildPayerBlocks(
	workbook: TdsWorkbookName,
	deductor: TdsPartyInput,
	responsible: TdsPartyInput
): TdsSheetListBlock[] {
	validatePartyPanTan(deductor, 'Deductor');
	validatePartyPanTan(responsible, 'Responsible Person');

	const blocks: PayerValues[] = [];
	if (workbook === 'form24q_workbook') {
		const dedState = canonical24qState(text(deductor.state));
		const rpState = canonical24qState(
			text(responsible.state) ?? text(deductor.state)
		);
		blocks.push({
			block: 'payer_list',
			label: 'Deductor',
			values: {
				name: text(deductor.name),
				tan: text(deductor.tan)?.toUpperCase() ?? null,
				pan: text(deductor.pan)?.toUpperCase() ?? null,
				branch: text(deductor.branch),
				gstin: text(deductor.gstin),
				street: text(deductor.roadStreet),
				area: text(deductor.areaLocality) ?? text(deductor.district),
				city: text(deductor.district),
				state: dedState,
				postal_code: text(deductor.postalCode),
				email: text(deductor.email),
				mobile: contactNumberOf(deductor),
			},
		});
		blocks.push({
			block: 'responsible_person_list',
			label: 'Responsible Person',
			values: {
				designation: text(responsible.designation),
				name: text(responsible.name),
				pan: text(responsible.pan)?.toUpperCase() ?? null,
				street: text(responsible.roadStreet) ?? text(deductor.roadStreet),
				area:
					text(responsible.areaLocality) ??
					text(deductor.areaLocality) ??
					text(responsible.district) ??
					text(deductor.district),
				city: text(responsible.district) ?? text(deductor.district),
				state: rpState,
				postal_code: text(responsible.postalCode) ?? text(deductor.postalCode),
				email: text(responsible.email) ?? text(deductor.email),
				mobile: contactNumberOf(responsible) ?? contactNumberOf(deductor),
			},
		});
	} else {
		const code = (v: string | null | undefined) => {
			const t = text(v);
			return t ? (t.split(' - ')[0] ?? null) : null;
		};
		blocks.push({
			block: 'payer_list',
			label: 'Deductor',
			values: {
				name: text(deductor.name),
				tan: text(deductor.tan)?.toUpperCase() ?? null,
				pan: text(deductor.pan)?.toUpperCase() ?? null,
				country: text(deductor.country) ?? 'INDIA',
				flat_door_block_number: text(deductor.flatDoorBlockNumber),
				post_office: text(deductor.postOffice),
				road_street_block_sector: text(deductor.roadStreet),
				area_locality: text(deductor.areaLocality),
				district: text(deductor.district),
				state: text(deductor.state),
				postal_code: text(deductor.postalCode),
				email: text(deductor.email),
				contact_country_code: text(deductor.contactCountryCode) ?? '91',
				contact_number: contactNumberOf(deductor),
				deductor_type: code(deductor.deductorType),
				government_state_code: text(deductor.governmentStateCode),
				ministry_code: text(deductor.ministryCode),
				ministry_name_other: text(deductor.ministryNameOther),
				account_office_identification_number: text(
					deductor.accountOfficeIdentificationNumber
				),
				gstin: text(deductor.gstin),
			},
		});
		blocks.push({
			block: 'responsible_person_list',
			label: 'Responsible Person',
			values: {
				name: text(responsible.name),
				designation: text(responsible.designation),
				pan: text(responsible.pan)?.toUpperCase() ?? null,
				flat_door_block_number:
					text(responsible.flatDoorBlockNumber) ??
					text(deductor.flatDoorBlockNumber),
				post_office: text(responsible.postOffice) ?? text(deductor.postOffice),
				road_street_block_sector:
					text(responsible.roadStreet) ?? text(deductor.roadStreet),
				area_locality:
					text(responsible.areaLocality) ?? text(deductor.areaLocality),
				district: text(responsible.district) ?? text(deductor.district),
				state: text(responsible.state) ?? text(deductor.state),
				postal_code: text(responsible.postalCode) ?? text(deductor.postalCode),
				email: text(responsible.email) ?? text(deductor.email),
				country: text(responsible.country) ?? text(deductor.country) ?? 'INDIA',
				contact_country_code:
					text(responsible.contactCountryCode) ??
					text(deductor.contactCountryCode) ??
					'91',
				contact_number:
					contactNumberOf(responsible) ?? contactNumberOf(deductor),
			},
		});
	}

	// Mandatory = non-nullable in the vendored schema (sibling
	// mandatory_payer_fields). mobile/gstin (24Q payer) and the nullable
	// 138 address columns are not mandatory.
	const MANDATORY: Record<
		TdsWorkbookName,
		Record<string, readonly string[]>
	> = {
		form24q_workbook: {
			payer_list: [
				'name',
				'tan',
				'pan',
				'branch',
				'street',
				'area',
				'city',
				'state',
				'postal_code',
				'email',
			],
			responsible_person_list: [
				'designation',
				'name',
				'pan',
				'street',
				'area',
				'city',
				'state',
				'postal_code',
				'email',
				'mobile',
			],
		},
		form138_workbook: {
			payer_list: [
				'name',
				'tan',
				'pan',
				'country',
				'flat_door_block_number',
				'state',
				'postal_code',
				'email',
				'contact_country_code',
				'contact_number',
				'deductor_type',
			],
			responsible_person_list: [
				'name',
				'designation',
				'pan',
				'flat_door_block_number',
				'state',
				'postal_code',
				'email',
				'country',
				'contact_country_code',
				'contact_number',
			],
		},
	};
	const missing: string[] = [];
	for (const block of blocks) {
		for (const key of MANDATORY[workbook][block.block] ?? []) {
			const value = block.values[key];
			if (value === null || value === undefined || value === '') {
				missing.push(`${block.label}: ${key}`);
			}
		}
	}
	if (missing.length > 0) {
		throw refusal(
			409,
			'tds_deductor_incomplete',
			`Deductor details required by the ${workbook} schema are missing: ${missing.join(', ')}. Supply them explicitly; Accent stores no deductor master to fill them from.`,
			[],
			missing
		);
	}
	return blocks.map((block) =>
		listBlock(
			block.block,
			Object.entries(block.values) as (readonly [string, TdsSheetJsonValue])[]
		)
	);
}

// --- Annexure II (Form 24Q, Q4 only) -------------------------------------------

/** Exact 100-column header from the vendored form24q salary_detail_table. */
export const TDS_SALARY_DETAIL_HEADER: readonly string[] = [
	'payee_sr_no',
	'employment_from_date_epoch',
	'employment_to_date_epoch',
	'gross_salary_from_previous_employers',
	'tds_by_previous_employers',
	'income_tax_payable',
	'surcharge',
	'health_and_education_cess',
	'tds_on_salary',
	'other_tds_or_tcs_amount_as_per_section_192_2b',
	'salary_as_per_provisions_contained_in_section_17_1',
	'value_of_perquisites_us_17_2',
	'profits_in_lieu_of_salary_us_17_3',
	'travel_concession_or_assistance_us_10_5',
	'death_cum_retirement_gratuity_us_10_10',
	'commuted_value_of_pension_us_10_10_a',
	'cash_equivalent_of_leave_salary_encashment_us_10_10_aa',
	'house_rent_allowance_us_10_13_a',
	'other_special_allowances_under_section_10_14',
	'landlord_1_name',
	'landlord_1_pan',
	'landlord_2_name',
	'landlord_2_pan',
	'landlord_3_name',
	'landlord_3_pan',
	'landlord_4_name',
	'landlord_4_pan',
	'total_amount_of_any_other_exemption_us_10',
	'standard_deduction_us_16_ia',
	'entertainment_allowance_us_16_ii',
	'tax_on_employment_us_16_iii',
	'income_from_house_property_reported_by_employee_offered_for_tds',
	'lender_1_name',
	'lender_1_pan',
	'lender_2_name',
	'lender_2_pan',
	'lender_3_name',
	'lender_3_pan',
	'lender_4_name',
	'lender_4_pan',
	'income_under_the_head_other_sources_offered_for_tds',
	'gross_amount_us_80_c',
	'deductible_amount_us_80_c',
	'gross_amount_us_80_ccc',
	'deductible_amount_us_80_ccc',
	'gross_amount_us_80_ccd_1',
	'deductible_amount_us_80_ccd_1',
	'gross_amount_us_80_ccd_1_b',
	'deductible_amount_us_80_ccd_1_b',
	'gross_amount_us_80_ccd_2',
	'deductible_amount_us_80_ccd_2',
	'gross_amount_us_80_ccg',
	'deductible_amount_us_80_ccg',
	'gross_amount_us_80_cch',
	'deductible_amount_us_80_cch',
	'gross_amount_us_80_d',
	'deductible_amount_us_80_d',
	'gross_amount_us_80_dd',
	'deductible_amount_us_80_dd',
	'qualifying_amount_us_80_dd',
	'gross_amount_us_80_e',
	'deductible_amount_us_80_e',
	'gross_amount_us_80_ee',
	'deductible_amount_us_80_ee',
	'qualifying_amount_us_80_ee',
	'gross_amount_us_80_eea',
	'deductible_amount_us_80_eea',
	'qualifying_amount_us_80_eea',
	'gross_amount_us_80_g',
	'deductible_amount_us_80_g',
	'qualifying_amount_us_80_g',
	'gross_amount_us_80_gg',
	'deductible_amount_us_80_gg',
	'qualifying_amount_us_80_gg',
	'gross_amount_us_80_ggc',
	'deductible_amount_us_80_ggc',
	'qualifying_amount_us_80_ggc',
	'gross_amount_us_80_tta',
	'deductible_amount_us_80_tta',
	'qualifying_amount_us_80_tta',
	'gross_amount_us_80_ttb',
	'deductible_amount_us_80_ttb',
	'qualifying_amount_us_80_ttb',
	'gross_amount_us_80_u',
	'deductible_amount_us_80_u',
	'qualifying_amount_us_80_u',
	'gross_amount_for_other_deductions',
	'deductible_amount_for_other_deductions',
	'qualifying_amount_for_other_deductions',
	'relief_us_87_a',
	'relief_us_89',
	'payments_from_super_annuation_fund',
	'name_of_fund',
	'fund_contribution_from',
	'fund_contribution_to',
	'average_rate_of_deduction_of_tax',
	'tds_on_repayment_from_super_annuation_fund',
	'gross_pension_under_194p',
	'interest_income_by_bank_under_194p',
	'net_tax_payable_under_194p',
];

/** Non-nullable numeric columns: blank is 0 (sibling table_blanks), else null. */
const SALARY_DETAIL_NUMERIC_REQUIRED = new Set([
	'payee_sr_no',
	'income_tax_payable',
	'surcharge',
	'health_and_education_cess',
	'standard_deduction_us_16_ia',
	'tax_on_employment_us_16_iii',
	'gross_amount_us_80_c',
	'deductible_amount_us_80_c',
	'gross_amount_us_80_ccc',
	'deductible_amount_us_80_ccc',
	'gross_amount_us_80_ccd_1',
	'deductible_amount_us_80_ccd_1',
	'gross_amount_us_80_ccd_1_b',
	'deductible_amount_us_80_ccd_1_b',
	'gross_amount_us_80_d',
	'deductible_amount_us_80_d',
	'gross_amount_us_80_e',
	'deductible_amount_us_80_e',
	'gross_amount_us_80_g',
	'deductible_amount_us_80_g',
	'qualifying_amount_us_80_g',
	'gross_amount_for_other_deductions',
	'deductible_amount_for_other_deductions',
	'qualifying_amount_for_other_deductions',
	'relief_us_89',
]);

// --- Entry point ---------------------------------------------------------------

interface PaymentRow {
	employeeCode: string;
	ref: StatutoryEmployeeRef;
	pan: string;
	name: string;
	monthKey: string;
	monthName: string;
	paymentDateText: string;
	amountPaid: number;
	taxDeducted: number;
	surcharge: number;
	healthAndEducationCess: number;
	taxDeposited: number;
	reasonForLowerDeduction: string | null;
	certificateNumber: string | null;
	challan: PreparedChallan;
	payeeSrNo: number;
}

/**
 * Assemble one quarter's TDS Sheet JSON review workbook from finalized slips.
 *
 * Pure and read-only: amounts come only from frozen snapshots, every external
 * fact (deductor, challans, classifications, PAN overrides, annual salary) is
 * explicit operator input, and any row that cannot reconcile is refused by
 * name rather than zero-filled or guessed.
 */
export function buildTdsReviewFile(
	slips: readonly TdsSlipInput[],
	options: TdsReviewOptions
): TdsFile {
	const { financialYearStartYear, quarter } = options;
	if (!Number.isInteger(financialYearStartYear)) {
		throw inputRefusal(
			'tds_input_invalid',
			'A financial year start year is required.'
		);
	}
	const quarterMonths = tdsQuarterMonths(financialYearStartYear, quarter);
	const { workbook, form } = workbookForFinancialYearStart(
		financialYearStartYear
	);
	const financialYear = `FY ${financialYearStartYear}-${String(
		(financialYearStartYear + 1) % 100
	).padStart(2, '0')}`;

	if (slips.length === 0) {
		throw refusal(
			404,
			'tds_no_slips',
			`No Payroll Slips found for ${financialYear} ${quarter}.`,
			[]
		);
	}

	const prepared = slips.map((slip) =>
		prepareSlip(slip, quarterMonths, financialYearStartYear)
	);
	// Sibling assembly order: employee, then start date.
	prepared.sort(
		(a, b) =>
			a.ref.employeeCode.localeCompare(b.ref.employeeCode) ||
			a.monthKey.localeCompare(b.monthKey)
	);

	// Opening evidence: operator figures must reconcile to the frozen snapshot.
	const openingByEmployee = new Map<string, TdsReviewOpening>();
	const openingInputs = new Map(
		(options.openingTaxEvidence ?? []).map((entry) => [
			entry.employeeCode,
			entry,
		])
	);
	{
		const latestByEmployee = new Map<string, PreparedSlip>();
		for (const slip of prepared)
			latestByEmployee.set(slip.ref.employeeCode, slip);
		for (const [code, input] of openingInputs) {
			const latest = latestByEmployee.get(code);
			if (!latest) continue;
			const taxable = toFiniteNumber(input.taxableEarnings);
			const deducted = toFiniteNumber(input.taxDeducted);
			if (
				(taxable !== undefined &&
					!moneyEqual(taxable, latest.evidence.openingTaxableEarnings)) ||
				(deducted !== undefined &&
					!moneyEqual(deducted, latest.evidence.openingTaxDeducted))
			) {
				throw refusal(
					409,
					'tds_amount_mismatch',
					`Opening tax evidence for ${code} does not reconcile to the frozen snapshot (openingTaxableEarnings ${latest.evidence.openingTaxableEarnings}, openingTaxDeducted ${latest.evidence.openingTaxDeducted}).`,
					[latest.ref]
				);
			}
		}
		for (const [code, latest] of [...latestByEmployee].sort((a, b) =>
			a[0].localeCompare(b[0])
		)) {
			openingByEmployee.set(code, {
				employeeCode: code,
				taxableEarnings: latest.evidence.openingTaxableEarnings,
				taxDeducted: latest.evidence.openingTaxDeducted,
			});
		}
	}

	const included = prepared.filter((slip) => slip.taxDeducted > 0);
	if (included.length === 0) {
		throw refusal(
			404,
			'tds_no_rows',
			`No slip in ${financialYear} ${quarter} recorded an income-tax deduction; there is nothing to assemble.`,
			[]
		);
	}

	// PANs: recorded employee PAN or explicit operator override, format-checked
	// against the filing schema; collect every offender before refusing.
	const payeeOrder: string[] = [];
	const payeeByCode = new Map<string, { pan: string; name: string }>();
	const badPanRefs: StatutoryEmployeeRef[] = [];
	for (const slip of included) {
		const code = slip.ref.employeeCode;
		const rawPan =
			options.panOverrides?.[code] !== undefined
				? options.panOverrides[code]
				: slip.identity.pan;
		const pan = normalizePan(rawPan);
		if (!isValidDeducteePan(pan)) {
			badPanRefs.push(slip.ref);
			continue;
		}
		if (!payeeByCode.has(code)) {
			payeeByCode.set(code, { pan, name: slip.ref.employeeName });
			payeeOrder.push(code);
		}
	}
	if (badPanRefs.length > 0) {
		// De-duplicate while keeping order.
		const seen = new Set<string>();
		const employees = badPanRefs.filter((ref) => {
			if (seen.has(ref.employeeCode)) return false;
			seen.add(ref.employeeCode);
			return true;
		});
		throw refusal(
			409,
			'tds_pan_invalid',
			`These deductees have no valid PAN on record (${employees
				.map((e) => `${e.employeeCode} (${e.employeeName})`)
				.join(
					', '
				)}). Record a PAN or supply an explicit override; placeholders are never invented.`,
			employees
		);
	}

	// 24Q payee classification: explicit per-employee or global default only.
	const classifications = new Map(
		(options.payeeClassifications ?? []).map((c) => [c.employeeCode, c])
	);
	const payeeSrNoByCode = new Map<string, number>();
	payeeOrder.forEach((code, i) => payeeSrNoByCode.set(code, i + 1));
	if (workbook === 'form24q_workbook') {
		const missingRefs: StatutoryEmployeeRef[] = [];
		const missingFields: string[] = [];
		for (const code of payeeOrder) {
			const own = classifications.get(code);
			const defaults = options.payeeDefaults ?? {};
			const fields: [string, unknown][] = [
				['optingNewRegime', own?.optingNewRegime ?? defaults.optingNewRegime],
				[
					'employeeCategory',
					own?.employeeCategory ?? defaults.employeeCategory,
				],
				['isPanOperative', own?.isPanOperative ?? defaults.isPanOperative],
			];
			for (const [field, value] of fields) {
				if (value === null || value === undefined || value === '') {
					missingFields.push(`${code}: ${field}`);
				}
			}
			if (fields.some(([, v]) => v === null || v === undefined || v === '')) {
				const slip = included.find((s) => s.ref.employeeCode === code);
				if (slip) missingRefs.push(slip.ref);
			}
		}
		if (missingFields.length > 0) {
			throw refusal(
				409,
				'tds_payee_classification_missing',
				`Form 24Q payee classification is missing and is never guessed: ${missingFields.join(', ')}. Supply it per employee or as an explicit default.`,
				missingRefs,
				missingFields
			);
		}
	}

	const challans = prepareChallans(
		options.challans ?? [],
		financialYearStartYear
	);
	if (challans.length === 0) {
		throw refusal(
			409,
			'tds_challan_missing',
			`No challan supplied for ${financialYear} ${quarter}; every deduction row needs a challan to join to. Record the challan(s) first.`,
			[]
		);
	}
	const challanByMonth = new Map<string, PreparedChallan>();
	for (const challan of challans) {
		if (
			challan.deductionMonthKey &&
			!challanByMonth.has(challan.deductionMonthKey)
		) {
			challanByMonth.set(challan.deductionMonthKey, challan);
		}
	}
	const soleChallan = challans.length === 1 ? challans[0] : undefined;
	const allocationByRow = new Map<string, TdsChallanAllocationInput>(
		(options.challanAllocations ?? []).map(
			(a) =>
				[
					`${a.employeeCode}|${normalizeMonthKey(a.month, financialYearStartYear) ?? a.month}`,
					a,
				] as const
		)
	);
	const splitByRow = new Map<string, TdsChargeSplitInput>(
		(options.chargeSplits ?? []).map(
			(s) =>
				[
					`${s.employeeCode}|${normalizeMonthKey(s.month, financialYearStartYear) ?? s.month}`,
					s,
				] as const
		)
	);
	const overrideByRow = new Map<string, TdsRowOverrideInput>(
		(options.rowOverrides ?? []).map(
			(o) =>
				[
					`${o.employeeCode}|${normalizeMonthKey(o.month, financialYearStartYear) ?? o.month}`,
					o,
				] as const
		)
	);

	const payerBlocks = buildPayerBlocks(
		workbook,
		options.deductor ?? {},
		options.responsiblePerson ?? {}
	);

	const rows: PaymentRow[] = [];
	const unmappedRefs: StatutoryEmployeeRef[] = [];
	for (const slip of included) {
		const code = slip.ref.employeeCode;
		const rowKey = `${code}|${slip.monthKey}`;
		const allocation = allocationByRow.get(rowKey);
		let challan: PreparedChallan | undefined;
		if (allocation) {
			const serial = text(String(allocation.challanSerialNo ?? ''));
			const bsr = text(allocation.bsrCode);
			challan = challans.find(
				(c) => c.serial === serial && (bsr === null || c.bsrCode === bsr)
			);
			if (!challan) {
				throw refusal(
					409,
					'tds_challan_mismatch',
					`Allocation for ${code} (${slip.monthKey}) points at challan ${serial}${bsr ? ` (BSR ${bsr})` : ''}, which is not one of the supplied challans.`,
					[slip.ref]
				);
			}
		} else {
			challan = challanByMonth.get(slip.monthKey) ?? soleChallan;
		}
		if (!challan) {
			unmappedRefs.push(slip.ref);
			continue;
		}
		const split = splitByRow.get(rowKey);
		const surchargeRaw = toFiniteNumber(split?.surcharge);
		const cessRaw = toFiniteNumber(split?.healthAndEducationCess);
		if (
			(split?.surcharge !== null &&
				split?.surcharge !== undefined &&
				surchargeRaw === undefined) ||
			(split?.healthAndEducationCess !== null &&
				split?.healthAndEducationCess !== undefined &&
				cessRaw === undefined)
		) {
			throw inputRefusal(
				'tds_input_invalid',
				`Charge split for ${code} (${slip.monthKey}) must be numeric.`
			);
		}
		const override = overrideByRow.get(rowKey);
		const depositedRaw = toFiniteNumber(override?.taxDeposited);
		rows.push({
			employeeCode: code,
			ref: slip.ref,
			pan: payeeByCode.get(code)?.pan as string,
			name: slip.ref.employeeName,
			monthKey: slip.monthKey,
			monthName: slip.monthName,
			paymentDateText: slip.paymentDateText,
			amountPaid: moneyNumber(dec(slip.grossPay)),
			taxDeducted: moneyNumber(dec(slip.taxDeducted)),
			surcharge: surchargeRaw ?? 0,
			healthAndEducationCess: cessRaw ?? 0,
			taxDeposited: depositedRaw ?? moneyNumber(dec(slip.taxDeducted)),
			reasonForLowerDeduction: text(override?.reasonForLowerDeduction),
			certificateNumber: text(override?.certificateNumber),
			challan,
			payeeSrNo: payeeSrNoByCode.get(code) as number,
		});
	}
	if (unmappedRefs.length > 0) {
		const seen = new Set<string>();
		const employees = unmappedRefs.filter((ref) => {
			if (seen.has(ref.employeeCode)) return false;
			seen.add(ref.employeeCode);
			return true;
		});
		throw refusal(
			409,
			'tds_challan_mismatch',
			`${rows.length === 0 ? 'All' : 'Some'} deduction rows are not linked to any challan (no challan pays for their salary month and there is no sole quarter challan). Supply the missing challan(s) or explicit allocations.`,
			employees
		);
	}

	// Challan over-draw gate (sibling challan_payment_mismatches, ₹1 tolerance):
	// previously utilised + this return's allocation must not exceed the tax
	// component actually deposited (TDS + surcharge + cess).
	const allocatedByChallan = new Map<
		string,
		{ tax: number; rows: PaymentRow[] }
	>();
	for (const row of rows) {
		const entry = allocatedByChallan.get(row.challan.key) ?? {
			tax: 0,
			rows: [],
		};
		entry.tax += row.taxDeducted + row.surcharge + row.healthAndEducationCess;
		entry.rows.push(row);
		allocatedByChallan.set(row.challan.key, entry);
	}
	for (const challan of challans) {
		const entry = allocatedByChallan.get(challan.key);
		if (!entry) continue;
		const drawn = challan.previouslyUtilised + entry.tax;
		if (drawn - challan.taxComponent > 1) {
			throw refusal(
				409,
				'tds_challan_mismatch',
				`Challan ${challan.serial} (BSR ${challan.bsrCode}): only ${challan.taxComponent} of tax was deposited (TDS ${challan.tdsAmount} + surcharge ${challan.surchargeAmount} + cess ${challan.educationCess}), but ${drawn} is claimed against it — ${challan.previouslyUtilised} already utilised plus ${entry.tax} from the ${entry.rows.length} deduction row(s) here.`,
				entry.rows.map((r) => r.ref)
			);
		}
	}
	// Quarter-level reconciliation (sibling _check_reconciliation, ₹10 tolerance):
	// total deducted must not exceed total deposited across the supplied challans.
	const totalDeducted = rows.reduce((sum, r) => sum + r.taxDeducted, 0);
	const totalDepositedTax = challans.reduce(
		(sum, c) => sum + c.taxComponent,
		0
	);
	if (totalDeducted - totalDepositedTax > 10) {
		throw refusal(
			409,
			'tds_challan_mismatch',
			`TDS deducted (${totalDeducted}) exceeds TDS deposited via challans (${totalDepositedTax}) by more than the ₹10 tolerance. Record the missing challan(s) before preparing the review file.`,
			rows.map((r) => r.ref)
		);
	}

	// --- Sheets ------------------------------------------------------------------
	const sheets: TdsSheet[] = [sheet('payer_sheet', payerBlocks)];

	if (workbook === 'form24q_workbook') {
		const payeeRows: TdsSheetJsonValue[][] = payeeOrder.map((code) => {
			const own = classifications.get(code);
			const defaults = options.payeeDefaults ?? {};
			const entry = payeeByCode.get(code) as { pan: string; name: string };
			return [
				payeeSrNoByCode.get(code) as number,
				entry.pan,
				entry.name,
				own?.optingNewRegime ?? defaults.optingNewRegime ?? false,
				text(own?.employeeCategory) ??
					text(defaults.employeeCategory) ??
					'general',
				own?.isPanOperative ?? defaults.isPanOperative ?? false,
			];
		});
		sheets.push(
			sheet('payee_sheet', [
				tableBlock(
					'payee_table',
					[
						'sr_no',
						'pan',
						'name',
						'opting_new_regime',
						'employee_category',
						'is_pan_operative',
					],
					payeeRows
				),
			])
		);
		sheets.push(
			sheet('challan_sheet', [
				tableBlock(
					'challan_table',
					[
						'challan_serial',
						'bsr_code',
						'paid_date_epoch',
						'minor_head',
						'tds_amount',
						'surcharge',
						'health_and_education_cess',
						'interest',
						'late_filing_fees',
						'other_penalty',
						'utilized_amount',
					],
					challans.map((c) => [
						c.serial,
						c.bsrCode,
						epochMsIst(c.challanDateText),
						'tds_payable',
						Math.trunc(c.tdsAmount),
						Math.trunc(c.surchargeAmount),
						Math.trunc(c.educationCess),
						Math.trunc(c.interest),
						Math.trunc(c.fee),
						Math.trunc(c.others),
						Math.trunc(c.previouslyUtilised),
					])
				),
			])
		);
		sheets.push(
			sheet('payment_sheet', [
				tableBlock(
					'payment_table',
					[
						'payee_sr_no',
						'challan_serial',
						'bsr_code',
						'nature_of_payment',
						'payment_amount',
						'payment_date_epoch',
						'tds_amount',
						'surcharge',
						'health_and_education_cess',
						'deduction_date_epoch',
						'reason_for_lower_deduction',
						'certificate_number',
					],
					rows.map((r) => [
						r.payeeSrNo,
						r.challan.serial,
						r.challan.bsrCode,
						'payout_to_employees',
						r.amountPaid,
						epochMsIst(r.paymentDateText),
						r.taxDeducted,
						r.surcharge,
						r.healthAndEducationCess,
						epochMsIst(r.paymentDateText),
						r.reasonForLowerDeduction,
						r.certificateNumber,
					])
				),
			])
		);

		// Annexure II salary_detail_sheet (Q4 only): the six columns the sibling
		// fills, from operator annual figures reconciled to the frozen annualTax
		// of each payee's latest quarter slip; the remaining 94 follow the
		// sibling's schema blanks (0 for non-nullable numerics, else null).
		const detailRows: TdsSheetJsonValue[][] = [];
		if (quarter === 'Q4') {
			const annualByEmployee = new Map(
				(options.annualSalaryByEmployee ?? []).map((a) => [a.employeeCode, a])
			);
			const missingRefs: StatutoryEmployeeRef[] = [];
			const missingFields: string[] = [];
			for (const code of payeeOrder) {
				if (!annualByEmployee.has(code)) {
					missingFields.push(`${code}: annualSalary`);
					const slip = included.find((s) => s.ref.employeeCode === code);
					if (slip) missingRefs.push(slip.ref);
				}
			}
			if (missingFields.length > 0) {
				throw refusal(
					409,
					'tds_annual_salary_missing',
					`Q4 Annexure II needs operator-supplied annual salary figures for every payee; missing: ${missingFields.join(', ')}.`,
					missingRefs,
					missingFields
				);
			}
			for (const code of payeeOrder) {
				const annual = annualByEmployee.get(code) as TdsAnnualSalaryInput;
				const grossSalary = toFiniteNumber(annual.grossSalary);
				const totalTax = toFiniteNumber(annual.totalTax);
				const latest = included
					.filter((s) => s.ref.employeeCode === code)
					.at(-1) as PreparedSlip;
				if (grossSalary === undefined || totalTax === undefined) {
					throw inputRefusal(
						'tds_input_invalid',
						`Annual salary for ${code} must carry numeric grossSalary and totalTax.`
					);
				}
				if (!moneyEqual(totalTax, latest.evidence.annualTax)) {
					throw refusal(
						409,
						'tds_amount_mismatch',
						`Annual total tax for ${code} (${totalTax}) does not reconcile to the latest quarter slip's frozen annualTax (${latest.evidence.annualTax}).`,
						[latest.ref]
					);
				}
				const values: Record<string, TdsSheetJsonValue> = {
					payee_sr_no: payeeSrNoByCode.get(code) as number,
					income_tax_payable: moneyNumber(dec(totalTax)),
					surcharge: 0,
					health_and_education_cess: 0,
					tds_on_salary: moneyNumber(dec(totalTax)),
					salary_as_per_provisions_contained_in_section_17_1: moneyNumber(
						dec(grossSalary)
					),
				};
				detailRows.push(
					TDS_SALARY_DETAIL_HEADER.map((column) =>
						column in values
							? values[column]
							: SALARY_DETAIL_NUMERIC_REQUIRED.has(column)
								? 0
								: null
					)
				);
			}
		}
		sheets.push(
			sheet('salary_detail_sheet', [
				tableBlock('salary_detail_table', TDS_SALARY_DETAIL_HEADER, detailRows),
			])
		);
	} else {
		sheets.push(
			sheet('payee_sheet', [
				tableBlock(
					'payee_table',
					['sr_no', 'pan', 'name'],
					payeeOrder.map((code) => {
						const entry = payeeByCode.get(code) as {
							pan: string;
							name: string;
						};
						return [payeeSrNoByCode.get(code) as number, entry.pan, entry.name];
					})
				),
			])
		);
		sheets.push(
			sheet('challan_sheet', [
				tableBlock(
					'challan_table',
					[
						'bank_challan_number_or_ddo_serial_number',
						'bsr_code_or_form_24g_receipt_number',
						'bank_challan_or_transfer_voucher_date_epoch',
						'minor_head',
						'mode_of_payment',
						'nil_challan_indicator',
						'total_tax_deducted',
						'total_interest',
						'total_fee',
						'total_penalty',
						'total_tax_deposited',
					],
					challans.map((c) => [
						c.serial,
						c.bsrCode,
						epochMsIst(c.challanDateText),
						'tds_payable_by_taxpayer',
						'C',
						c.taxComponent === 0 ? 'Y' : 'N',
						Math.trunc(c.taxComponent),
						Math.trunc(c.interest),
						Math.trunc(c.fee),
						Math.trunc(c.others),
						Math.trunc(c.taxComponent),
					])
				),
			])
		);
		sheets.push(
			sheet('payment_sheet', [
				tableBlock(
					'payment_table',
					[
						'payee_sr_no',
						'bank_challan_number_or_ddo_serial_number',
						'bsr_code_or_form_24g_receipt_number',
						'nature_of_payment',
						'payment_amount',
						'payment_date_epoch',
						'total_tax_deducted',
						'deduction_date_epoch',
						'total_tax_deposited',
						'deposit_date_epoch',
						'reason_for_lower_deduction',
						'certificate_number',
					],
					rows.map((r) => [
						r.payeeSrNo,
						r.challan.serial,
						r.challan.bsrCode,
						'payments_made_to_employees_other_than_government_employees',
						r.amountPaid,
						epochMsIst(r.paymentDateText),
						r.taxDeducted,
						epochMsIst(r.paymentDateText),
						r.taxDeposited,
						epochMsIst(r.paymentDateText),
						r.reasonForLowerDeduction,
						r.certificateNumber,
					])
				),
			])
		);
	}

	const workbookJson: TdsWorkbook = {
		name: workbook,
		'@entity': 'workbook',
		sheets,
	};
	const fySuffix = String((financialYearStartYear + 1) % 100).padStart(2, '0');
	const dateFallbacks = included
		.filter((s) => s.usedFallbackDate)
		.map((s) => `${s.ref.employeeCode} ${s.monthKey}`);
	const opening = payeeOrder
		.map((code) => openingByEmployee.get(code))
		.filter((o): o is TdsReviewOpening => o !== undefined);

	return {
		filename: `REVIEW_TDS_${form}_FY${financialYearStartYear}-${fySuffix}_${quarter}.json`,
		contentType: 'application/json; charset=utf-8',
		body: `${JSON.stringify(workbookJson, null, 2)}\n`,
		workbook: workbookJson,
		rowCount: rows.length,
		totals: {
			amountPaid: moneyNumber(
				rows.reduce((sum, r) => R(sum).plus(r.amountPaid), R(0))
			),
			taxDeducted: moneyNumber(dec(totalDeducted)),
			taxDeposited: moneyNumber(
				rows.reduce((sum, r) => R(sum).plus(r.taxDeposited), R(0))
			),
		},
		review: {
			label: TDS_REVIEW_LABEL,
			status: 'not_submitted',
			workbook,
			form,
			financialYear,
			quarter,
			months: quarterMonths.map((m) => m.monthKey),
			payeeCount: payeeOrder.length,
			paymentRowCount: rows.length,
			dateFallbacks,
			opening,
			unsupported: TDS_REVIEW_UNSUPPORTED,
		},
	};
}
