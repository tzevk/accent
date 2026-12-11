import Decimal from 'decimal.js';
import ExcelJS from 'exceljs';
import { add, R, sub } from '@/lib/money';

/**
 * Offline operator-review TDS workbook for Accent (#501, ADR-0040).
 *
 * Ports the one local surface of the pinned India Payroll TDS feature
 * (`a9918501260e01e35138ae2d9af873b136ddc62e`): `tds/sheet_json.py`
 * `build_sheet_json`, assembled upstream from `tds/data_assembly.py`
 * deductee rows and submitted challans, with the pre-flight reconciliation
 * from `tds/filing.py` and `challan_payment_mismatches`. The payload built
 * here is the exact Sheet JSON workbook upstream uploads to Sandbox
 * (`form24q_workbook` before TY 2026-27, `form138_workbook` from TY
 * 2026-27) — but nothing is uploaded, submitted, or verified remotely.
 *
 * This slice generates only a review draft (Sheet JSON payload plus an
 * XLSX rendering). It cannot and does not generate the artifacts upstream
 * obtains from remote services: the final TXT, the FVU ZIP and Form 27A,
 * the e-file receipt, the CSI file, TRACES challan verification, the
 * potential-notice report, or an official Form 16 (Part A from TRACES,
 * Part B rendered by Sandbox, `tds/form16.py`). See
 * `TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS`. A draft is never labelled
 * as an official filing.
 *
 * Evidence is supplied typed by the caller (recorded payroll deduction
 * lines, deductor/responsible-person details, recorded challans, and
 * earlier-return utilisation per challan). Nothing is read from a
 * database, inferred from legacy Salary Profiles, or defaulted: missing
 * or mismatched reconciliation inputs return `blocked` with named
 * blockers and no workbook.
 *
 * Divergences from upstream, all fail-closed:
 * - Epoch milliseconds are midnight IST (Asia/Kolkata), matching upstream
 *   `tds/csi.py` and Sandbox examples; `sheet_json._epoch_ms` depends on
 *   the server timezone through `get_datetime().timestamp()`.
 * - Challan breakup amounts must be whole rupees; upstream silently
 *   truncates fractions with `int(flt(...))` in the sheet.
 * - Earlier-return utilisation is explicit supplied evidence (upstream
 *   queries other submitted returns); missing evidence blocks.
 * - A challan deposit must equal its breakup within ₹1 (upstream only
 *   enforces this when a breakup was entered).
 * - Deduction and payment dates must fall inside the quarter, and a Q4
 *   Form 24Q review needs a salary annexure figure per payee (upstream
 *   unchecked manual rows; employees without a slip are skipped).
 *
 * exceljs is in next.config.ts serverExternalPackages, so this module
 * must only be imported from server code.
 */

export const TAX_RETURN_REVIEW_UPSTREAM_PIN =
	'a9918501260e01e35138ae2d9af873b136ddc62e';

export type TaxReturnAmountInput = string | number;
export type TaxReturnQuarter = 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type TaxReturnWorkbookName = 'form24q_workbook' | 'form138_workbook';

export type TaxReturnChallanReference = Readonly<{
	challanSerialNo: string;
	bsrCode: string;
}>;

/** One recorded payroll deduction line for the quarter (upstream deductee row). */
export type RecordedDeductionLine = Readonly<{
	employeeId?: string | null;
	employeeName: string;
	pan: string;
	amountPaid: TaxReturnAmountInput;
	taxDeducted: TaxReturnAmountInput;
	surcharge?: TaxReturnAmountInput | null;
	healthAndEducationCess?: TaxReturnAmountInput | null;
	/** Deposited against this line; upstream falls back to taxDeducted when unset or zero. */
	taxDeposited?: TaxReturnAmountInput | null;
	/** `YYYY-MM-DD`. */
	dateOfPayment: string;
	/** `YYYY-MM-DD`. */
	dateOfDeduction: string;
	challan: TaxReturnChallanReference | null;
	optingNewRegime?: boolean;
	employeeCategory?: string | null;
	isPanOperative?: boolean | null;
	reasonForLowerDeduction?: string | null;
	certificateNumber?: string | null;
}>;

/** One recorded challan for the quarter (upstream submitted TDS Challan). */
export type RecordedChallan = Readonly<{
	challanSerialNo: string;
	bsrCode: string;
	/** `YYYY-MM-DD`. */
	challanDate: string;
	tdsAmount: TaxReturnAmountInput;
	surchargeAmount: TaxReturnAmountInput;
	educationCess: TaxReturnAmountInput;
	interest: TaxReturnAmountInput;
	fee: TaxReturnAmountInput;
	others: TaxReturnAmountInput;
	depositAmount: TaxReturnAmountInput;
	/**
	 * Tax already drawn from this challan by earlier returns. Explicit
	 * supplied evidence: `0` is a statement, absence blocks.
	 */
	taxUtilisedByEarlierReturns: TaxReturnAmountInput;
}>;

export type DeductorEvidence = Readonly<{
	name?: string | null;
	companyName?: string | null;
	tan: string;
	pan: string;
	branch?: string | null;
	gstin?: string | null;
	roadStreet?: string | null;
	areaLocality?: string | null;
	district?: string | null;
	state?: string | null;
	postalCode?: string | null;
	email?: string | null;
	contactNumber?: string | null;
	country?: string | null;
	flatDoorBlockNumber?: string | null;
	postOffice?: string | null;
	contactCountryCode?: string | null;
	typeCode?: string | null;
	governmentStateCode?: string | null;
	ministryCode?: string | null;
	ministryNameOther?: string | null;
	accountOfficeIdentificationNumber?: string | null;
}>;

export type ResponsiblePersonEvidence = Readonly<{
	name?: string | null;
	designation?: string | null;
	pan?: string | null;
	roadStreet?: string | null;
	areaLocality?: string | null;
	district?: string | null;
	state?: string | null;
	postalCode?: string | null;
	email?: string | null;
	contactNumber?: string | null;
	country?: string | null;
	flatDoorBlockNumber?: string | null;
	postOffice?: string | null;
	contactCountryCode?: string | null;
}>;

/** Annual figure behind the Q4 Form 24Q Annexure II row (upstream latest slip). */
export type SalaryAnnexureEvidence = Readonly<{
	payeeKey: string;
	grossSalary: TaxReturnAmountInput;
	totalTax: TaxReturnAmountInput;
}>;

export type TaxReturnReviewInput = Readonly<{
	/** e.g. `2026-2027` or `FY 2026-27`; the first 4-digit year is the FY start. */
	financialYear: string;
	quarter: TaxReturnQuarter;
	deductor: DeductorEvidence;
	responsiblePerson: ResponsiblePersonEvidence;
	deductees: readonly RecordedDeductionLine[];
	challans: readonly RecordedChallan[];
	salaryAnnexure?: readonly SalaryAnnexureEvidence[] | null;
	/** Overrides the year-derived workbook, as upstream `build_sheet_json(doc, workbook)`. */
	workbook?: TaxReturnWorkbookName | null;
}>;

export type TaxReturnSheetJsonCell = string | number | boolean | null;

export type TaxReturnSheetJsonListBlock = Readonly<{
	name: string;
	'@entity': 'list';
	items: readonly Readonly<Record<string, string | null>>[];
}>;

export type TaxReturnSheetJsonTableBlock = Readonly<{
	name: string;
	'@entity': 'table';
	header: readonly string[];
	rows: readonly (readonly TaxReturnSheetJsonCell[])[];
}>;

export type TaxReturnSheetJsonSheet = Readonly<{
	name: string;
	'@entity': 'sheet';
	blocks: readonly (
		| TaxReturnSheetJsonListBlock
		| TaxReturnSheetJsonTableBlock
	)[];
}>;

export type TaxReturnSheetJsonWorkbook = Readonly<{
	name: TaxReturnWorkbookName;
	'@entity': 'workbook';
	sheets: readonly TaxReturnSheetJsonSheet[];
}>;

export type TaxReturnReviewBlocker = Readonly<{
	code: string;
	message: string;
	field?: string;
}>;

export type ReadyTaxReturnReview = Readonly<{
	kind: 'ready';
	workbookName: TaxReturnWorkbookName;
	financialYear: string;
	quarter: TaxReturnQuarter;
	workbook: TaxReturnSheetJsonWorkbook;
	/** Draft file stem, e.g. `tds-form138-review-draft-2026-27-Q1`. */
	fileStem: string;
	totals: Readonly<{
		deducteeRows: number;
		payees: number;
		challans: number;
		amountPaid: string;
		taxDeducted: string;
		challanTaxDeposited: string;
	}>;
}>;

export type TaxReturnReviewResult =
	| ReadyTaxReturnReview
	| Readonly<{
			kind: 'blocked';
			workbookName: TaxReturnWorkbookName | null;
			blockers: readonly TaxReturnReviewBlocker[];
	  }>;

export type TaxReturnReviewArtifactNote = Readonly<{
	artifact: string;
	upstreamSource: string;
	reason: string;
}>;

export const TAX_RETURN_REVIEW_GENERATED_ARTIFACTS: readonly TaxReturnReviewArtifactNote[] =
	[
		{
			artifact: 'Operator-review Sheet JSON workbook payload',
			upstreamSource: 'tds/sheet_json.py build_sheet_json (local assembly)',
			reason:
				'Built locally from supplied recorded evidence; this is the review draft, not a filed statement.',
		},
		{
			artifact: 'Review XLSX rendering with draft banner',
			upstreamSource: 'Local rendering of the Sheet JSON payload',
			reason:
				'Built locally for operator review. Payload sheets mirror the Sheet JSON blocks.',
		},
	];

export const TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS: readonly TaxReturnReviewArtifactNote[] =
	[
		{
			artifact: 'Final TDS TXT statement',
			upstreamSource: 'tds/filing.py generate_txt -> Sandbox tds/reports/txt',
			reason:
				'Remote sandbox workflow: Sandbox builds and returns the TXT from the uploaded workbook.',
		},
		{
			artifact: 'FVU ZIP and Form 27A PDF',
			upstreamSource:
				'tds/filing.py generate_fvu -> Sandbox tds/compliance/fvu/generate',
			reason:
				'Remote sandbox workflow, and it also needs a CSI file (see below). Accent does not fabricate either file.',
		},
		{
			artifact: 'E-file acknowledgement / receipt',
			upstreamSource: 'tds/filing.py e_file -> Sandbox tds/compliance/e-file',
			reason:
				'Remote submission step. Submission stays outside Accent (ADR-0040).',
		},
		{
			artifact: 'CSI (Challan Status Inquiry) file',
			upstreamSource: 'tds/csi.py (OLTAS / TRACES OTP download)',
			reason:
				'External OTP-verified download against the deductor TRACES mobile; a person must obtain it.',
		},
		{
			artifact: 'TRACES challan verification',
			upstreamSource: 'tds/challans.py (Sandbox TRACES lookups)',
			reason:
				'Remote lookup needing TRACES credentials. This review uses only the supplied recorded challan evidence.',
		},
		{
			artifact: 'Potential-notice validation report',
			upstreamSource:
				'tds/filing.py validate -> Sandbox tds/analytics/potential-notices',
			reason:
				'Remote advisory check with a Sandbox verdict. Local reconciliation here is not a substitute.',
		},
		{
			artifact: 'Official Form 16 Part A',
			upstreamSource:
				'tds/form16.py run_part_a -> TRACES via Sandbox (after the Q4 return is filed)',
			reason:
				'Remote TRACES request needing a filed return and deductor TRACES credentials.',
		},
		{
			artifact: 'Official Form 16 Part B PDF',
			upstreamSource:
				'tds/form16.py run_part_b -> Sandbox tds/reports/form-16-part-b',
			reason: 'Remote rendering by Sandbox.',
		},
	];

// ------------------------------------------------------------------ constants

const WORKBOOK_24Q: TaxReturnWorkbookName = 'form24q_workbook';
const WORKBOOK_138: TaxReturnWorkbookName = 'form138_workbook';
const MINOR_HEAD_24Q = 'tds_payable';
const MINOR_HEAD_138 = 'tds_payable_by_taxpayer';
const NATURE_OF_PAYMENT_24Q = 'payout_to_employees';
const NATURE_OF_PAYMENT_138 =
	'payments_made_to_employees_other_than_government_employees';
const DEFAULT_MODE_OF_PAYMENT = 'C';
const DEFAULT_COUNTRY = 'INDIA';
const DEFAULT_DIALLING_CODE = '91';
/** Upstream challan-payment mismatch tolerance, rupees (`sheet_json.py`). */
const CHALLAN_MISMATCH_TOLERANCE_RUPEES = '1';
const IST_OFFSET_MS = 19800000; // Asia/Kolkata UTC+05:30, as in tds/csi.py.

const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAN_PATTERN = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
const PAN_PLACEHOLDERS = new Set(['PANNOTAVBL', 'PANAPPLIED', 'PANINVALID']);
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const QUARTERS: readonly TaxReturnQuarter[] = ['Q1', 'Q2', 'Q3', 'Q4'];
const QUARTER_FIRST_MONTH: Record<TaxReturnQuarter, number> = {
	Q1: 4,
	Q2: 7,
	Q3: 10,
	Q4: 1,
};
const MONTH_NAMES: Record<number, string> = {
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

// Non-nullable payer-sheet keys from the vendored Sandbox schemas
// (schemas/form24q_workbook.schema.json, form138_workbook.schema.json).
const MANDATORY_PAYER_KEYS: Record<
	TaxReturnWorkbookName,
	Readonly<{ payer: readonly string[]; responsiblePerson: readonly string[] }>
> = {
	form24q_workbook: {
		payer: [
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
		responsiblePerson: [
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
		payer: [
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
		responsiblePerson: [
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

// Annexure II salary_detail_table: the exact 100-column header and the
// per-column blanks from the vendored form24q schema (`table_blanks`):
// null for nullable columns, 0 for non-nullable numeric columns.
const SALARY_DETAIL_HEADER: readonly string[] = [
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

const SALARY_DETAIL_BLANKS: readonly (number | null)[] = [
	0,
	null,
	null,
	null,
	null,
	0,
	0,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	0,
	null,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	0,
	0,
	null,
	null,
	null,
	0,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	0,
	0,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	0,
	0,
	0,
	null,
	0,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
	null,
];

// ------------------------------------------------------------------ helpers

type DateParts = Readonly<{ year: number; month: number; day: number }>;

function parseDateParts(value: unknown): DateParts | null {
	if (typeof value !== 'string') return null;
	const match = DATE_PATTERN.exec(value.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const utc = new Date(Date.UTC(year, month - 1, day));
	if (
		utc.getUTCFullYear() !== year ||
		utc.getUTCMonth() !== month - 1 ||
		utc.getUTCDate() !== day
	) {
		return null;
	}
	return { year, month, day };
}

function formatDateParts(parts: DateParts): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Midnight IST epoch milliseconds (`tds/csi.py` `_epoch_ms`). */
function epochMsIst(parts: DateParts): number {
	return Date.UTC(parts.year, parts.month - 1, parts.day) - IST_OFFSET_MS;
}

function parseAmount(value: unknown): Decimal | null {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? R(value) : null;
	}
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!DECIMAL_PATTERN.test(trimmed)) return null;
	try {
		return new Decimal(trimmed);
	} catch {
		return null;
	}
}

function isMissingAmount(value: unknown): boolean {
	return (
		value === undefined ||
		value === null ||
		(typeof value === 'string' && value.trim() === '')
	);
}

/** Upstream `_text`: trimmed string or None. */
function textValue(value: unknown): string | null {
	if (typeof value === 'string') return value.trim() || null;
	if (typeof value === 'number' && Number.isFinite(value)) {
		return String(value);
	}
	return null;
}

function decimalString(value: Decimal): string {
	return value.toString();
}

/** Upstream `financial_year_start`: first 4-digit year in the label. */
export function financialYearStartYear(value: unknown): number | null {
	if (typeof value !== 'string' && typeof value !== 'number') return null;
	const digits = /\d{4}/.exec(String(value));
	return digits ? Number(digits[0]) : null;
}

/** Upstream `workbook_name_for`: Form 138 from TY 2026-27, else Form 24Q. */
export function workbookNameForFinancialYear(
	value: unknown
): TaxReturnWorkbookName | null {
	const start = financialYearStartYear(value);
	if (start === null) return null;
	return start >= 2026 ? WORKBOOK_138 : WORKBOOK_24Q;
}

function quarterRange(
	fyStartYear: number,
	quarter: TaxReturnQuarter
): Readonly<{ start: string; end: string }> {
	const firstMonth = QUARTER_FIRST_MONTH[quarter];
	const startYear = quarter === 'Q4' ? fyStartYear + 1 : fyStartYear;
	const startUtc = Date.UTC(startYear, firstMonth - 1, 1);
	const endUtc = Date.UTC(
		new Date(startUtc).getUTCFullYear(),
		new Date(startUtc).getUTCMonth() + 3,
		0
	);
	const toParts = (utcMs: number): DateParts => {
		const d = new Date(utcMs);
		return {
			year: d.getUTCFullYear(),
			month: d.getUTCMonth() + 1,
			day: d.getUTCDate(),
		};
	};
	return {
		start: formatDateParts(toParts(startUtc)),
		end: formatDateParts(toParts(endUtc)),
	};
}

/**
 * Salary month a challan paid on `challanDate` covers: the previous month
 * (`tds_challan.deduction_month_from_date`; TDS is deposited by the 7th of
 * the following month).
 */
export function deductionMonthFromDate(value: string): string | null {
	const parts = parseDateParts(value);
	if (!parts) return null;
	return MONTH_NAMES[parts.month === 1 ? 12 : parts.month - 1];
}

export type ChallanForMonthMap = Readonly<{
	id: string;
	challanDate?: string | null;
	deductionMonth?: string | null;
}>;

/**
 * Month -> challan assignment (`data_assembly.build_challan_month_map`):
 * an explicit deduction month wins, else the month is derived from the
 * challan date; the earliest challan per month wins; a single challan for
 * the quarter is the fallback for every month.
 */
export function buildChallanMonthMap(
	challans: readonly ChallanForMonthMap[]
): Readonly<{
	byMonth: Readonly<Record<string, string>>;
	soleChallanId: string | null;
}> {
	const sorted = [...challans].sort((a, b) => {
		const aDate = parseDateParts(a.challanDate)
			? String(a.challanDate)
			: '1900-01-01';
		const bDate = parseDateParts(b.challanDate)
			? String(b.challanDate)
			: '1900-01-01';
		if (aDate !== bDate) return aDate < bDate ? -1 : 1;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
	const byMonth: Record<string, string> = {};
	for (const challan of sorted) {
		const month =
			textValue(challan.deductionMonth) ??
			(challan.challanDate
				? deductionMonthFromDate(challan.challanDate)
				: null);
		if (month && !(month in byMonth)) byMonth[month] = challan.id;
	}
	return {
		byMonth,
		soleChallanId: challans.length === 1 ? challans[0].id : null,
	};
}

/**
 * Assign each recorded payroll line its challan by salary month, falling
 * back to the quarter's sole challan (`data_assembly.populate_deductees`).
 * Unresolved lines keep `challanId: null` for the caller to block on.
 */
export function assignChallansToRecordedLines<
	T extends Readonly<{ month: string }>,
>(
	lines: readonly T[],
	challans: readonly ChallanForMonthMap[]
): readonly (T & Readonly<{ challanId: string | null }>)[] {
	const { byMonth, soleChallanId } = buildChallanMonthMap(challans);
	return lines.map((line) => ({
		...line,
		challanId: byMonth[line.month] ?? soleChallanId,
	}));
}

// ------------------------------------------------------------------ parsing

type ParsedChallan = Readonly<{
	key: string;
	serial: string;
	bsr: string;
	date: DateParts;
	tds: Decimal;
	surcharge: Decimal;
	cess: Decimal;
	interest: Decimal;
	fee: Decimal;
	others: Decimal;
	deposit: Decimal;
	priorUtilised: Decimal;
}>;

type ParsedDeductee = Readonly<{
	rowNumber: number;
	payeeKey: string;
	name: string;
	pan: string;
	amountPaid: Decimal;
	taxDeducted: Decimal;
	surcharge: Decimal;
	cess: Decimal;
	taxDeposited: Decimal | null;
	dateOfPayment: DateParts;
	dateOfDeduction: DateParts;
	challanKey: string | null;
	optingNewRegime: boolean;
	employeeCategory: string;
	isPanOperative: boolean;
	reasonForLowerDeduction: string | null;
	certificateNumber: string | null;
}>;

function challanKeyOf(serial: string, bsr: string): string {
	return `${serial} ${bsr}`;
}

function normalizeBsr(value: unknown): string | null {
	const text =
		typeof value === 'number' && Number.isInteger(value)
			? String(value)
			: textValue(value);
	return text && /^\d{7}$/.test(text) ? text : null;
}

function isTruthyFlag(value: unknown): boolean {
	return value === true || value === 1 || value === '1';
}

function listBlock(
	name: string,
	items: readonly (readonly [string, string | null])[]
): TaxReturnSheetJsonListBlock {
	return {
		name,
		'@entity': 'list',
		items: items.map(([key, value]) => ({ [key]: value })),
	};
}

function tableBlock(
	name: string,
	header: readonly string[],
	rows: readonly (readonly TaxReturnSheetJsonCell[])[]
): TaxReturnSheetJsonTableBlock {
	return { name, '@entity': 'table', header, rows };
}

function sheetOf(
	name: string,
	blocks: readonly (
		| TaxReturnSheetJsonListBlock
		| TaxReturnSheetJsonTableBlock
	)[]
): TaxReturnSheetJsonSheet {
	return { name, '@entity': 'sheet', blocks };
}

// ------------------------------------------------------------------ builder

export function buildTaxReturnReviewWorkbook(
	input: TaxReturnReviewInput
): TaxReturnReviewResult {
	const blockers: TaxReturnReviewBlocker[] = [];
	const push = (code: string, message: string, field?: string) => {
		blockers.push(field ? { code, message, field } : { code, message });
	};

	if (!input || typeof input !== 'object') {
		return {
			kind: 'blocked',
			workbookName: null,
			blockers: [
				{
					code: 'input_missing',
					message: 'Tax return review evidence is missing.',
				},
			],
		};
	}

	const fyStart = financialYearStartYear(input.financialYear);
	if (fyStart === null) {
		push(
			'financial_year_unparseable',
			`Could not parse financial year from '${String(input.financialYear ?? '')}'.`,
			'financialYear'
		);
	}
	const quarterValid =
		typeof input.quarter === 'string' &&
		QUARTERS.includes(input.quarter as TaxReturnQuarter);
	if (!quarterValid) {
		push(
			'quarter_invalid',
			`Quarter '${String(input.quarter ?? '')}' is not one of Q1, Q2, Q3, Q4.`,
			'quarter'
		);
	}
	const quarter = quarterValid ? (input.quarter as TaxReturnQuarter) : null;
	const range =
		fyStart !== null && quarter ? quarterRange(fyStart, quarter) : null;

	let workbookName: TaxReturnWorkbookName | null = null;
	if (input.workbook !== undefined && input.workbook !== null) {
		if (input.workbook === WORKBOOK_24Q || input.workbook === WORKBOOK_138) {
			workbookName = input.workbook;
		} else {
			push(
				'workbook_unknown',
				`Unsupported TDS workbook '${String(input.workbook)}'.`,
				'workbook'
			);
			workbookName = workbookNameForFinancialYear(input.financialYear);
		}
	} else {
		workbookName = workbookNameForFinancialYear(input.financialYear);
	}

	const deductor = input.deductor ?? ({} as DeductorEvidence);
	const responsiblePerson =
		input.responsiblePerson ?? ({} as ResponsiblePersonEvidence);
	const tan = textValue(deductor.tan)?.toUpperCase() ?? null;
	const deductorPan = textValue(deductor.pan)?.toUpperCase() ?? null;
	const rpPan = textValue(responsiblePerson.pan)?.toUpperCase() ?? null;
	if (tan !== null && !TAN_PATTERN.test(tan)) {
		push(
			'tan_invalid',
			`TAN '${tan}' is not a valid TAN (expected format AAAA99999A).`,
			'deductor.tan'
		);
	}
	if (deductorPan !== null && !PAN_PATTERN.test(deductorPan)) {
		push(
			'deductor_pan_invalid',
			`Deductor PAN '${deductorPan}' is not a valid PAN (expected format AAAAA9999A).`,
			'deductor.pan'
		);
	}
	if (rpPan !== null && !PAN_PATTERN.test(rpPan)) {
		push(
			'responsible_person_pan_invalid',
			`Responsible Person PAN '${rpPan}' is not a valid PAN (expected format AAAAA9999A).`,
			'responsiblePerson.pan'
		);
	}

	// Payer blocks, with the upstream fallbacks (sheet_json _build_24q/_build_138).
	const deductorName =
		textValue(deductor.name) ?? textValue(deductor.companyName);
	const payerItems24Q: readonly (readonly [string, string | null])[] = [
		['name', deductorName],
		['tan', tan],
		['pan', deductorPan],
		['branch', textValue(deductor.branch)],
		['gstin', textValue(deductor.gstin)],
		['street', textValue(deductor.roadStreet)],
		['area', textValue(deductor.areaLocality) ?? textValue(deductor.district)],
		['city', textValue(deductor.district)],
		['state', textValue(deductor.state)],
		['postal_code', textValue(deductor.postalCode)],
		['email', textValue(deductor.email)],
		['mobile', textValue(deductor.contactNumber)],
	];
	const rpItems24Q: readonly (readonly [string, string | null])[] = [
		['designation', textValue(responsiblePerson.designation)],
		['name', textValue(responsiblePerson.name)],
		['pan', rpPan],
		[
			'street',
			textValue(responsiblePerson.roadStreet) ?? textValue(deductor.roadStreet),
		],
		[
			'area',
			textValue(responsiblePerson.areaLocality) ??
				textValue(deductor.areaLocality) ??
				textValue(responsiblePerson.district) ??
				textValue(deductor.district),
		],
		[
			'city',
			textValue(responsiblePerson.district) ?? textValue(deductor.district),
		],
		['state', textValue(responsiblePerson.state) ?? textValue(deductor.state)],
		[
			'postal_code',
			textValue(responsiblePerson.postalCode) ?? textValue(deductor.postalCode),
		],
		['email', textValue(responsiblePerson.email) ?? textValue(deductor.email)],
		[
			'mobile',
			textValue(responsiblePerson.contactNumber) ??
				textValue(deductor.contactNumber),
		],
	];
	const payerItems138: readonly (readonly [string, string | null])[] = [
		['name', deductorName],
		['tan', tan],
		['pan', deductorPan],
		['country', textValue(deductor.country) ?? DEFAULT_COUNTRY],
		['flat_door_block_number', textValue(deductor.flatDoorBlockNumber)],
		['post_office', textValue(deductor.postOffice)],
		['road_street_block_sector', textValue(deductor.roadStreet)],
		['area_locality', textValue(deductor.areaLocality)],
		['district', textValue(deductor.district)],
		['state', textValue(deductor.state)],
		['postal_code', textValue(deductor.postalCode)],
		['email', textValue(deductor.email)],
		[
			'contact_country_code',
			textValue(deductor.contactCountryCode) ?? DEFAULT_DIALLING_CODE,
		],
		['contact_number', textValue(deductor.contactNumber)],
		['deductor_type', textValue(deductor.typeCode)],
		['government_state_code', textValue(deductor.governmentStateCode)],
		['ministry_code', textValue(deductor.ministryCode)],
		['ministry_name_other', textValue(deductor.ministryNameOther)],
		[
			'account_office_identification_number',
			textValue(deductor.accountOfficeIdentificationNumber),
		],
		['gstin', textValue(deductor.gstin)],
	];
	const rpItems138: readonly (readonly [string, string | null])[] = [
		['name', textValue(responsiblePerson.name)],
		['designation', textValue(responsiblePerson.designation)],
		['pan', rpPan],
		[
			'flat_door_block_number',
			textValue(responsiblePerson.flatDoorBlockNumber) ??
				textValue(deductor.flatDoorBlockNumber),
		],
		[
			'post_office',
			textValue(responsiblePerson.postOffice) ?? textValue(deductor.postOffice),
		],
		[
			'road_street_block_sector',
			textValue(responsiblePerson.roadStreet) ?? textValue(deductor.roadStreet),
		],
		[
			'area_locality',
			textValue(responsiblePerson.areaLocality) ??
				textValue(deductor.areaLocality),
		],
		[
			'district',
			textValue(responsiblePerson.district) ?? textValue(deductor.district),
		],
		['state', textValue(responsiblePerson.state) ?? textValue(deductor.state)],
		[
			'postal_code',
			textValue(responsiblePerson.postalCode) ?? textValue(deductor.postalCode),
		],
		['email', textValue(responsiblePerson.email) ?? textValue(deductor.email)],
		[
			'country',
			textValue(responsiblePerson.country) ??
				textValue(deductor.country) ??
				DEFAULT_COUNTRY,
		],
		[
			'contact_country_code',
			textValue(responsiblePerson.contactCountryCode) ??
				textValue(deductor.contactCountryCode) ??
				DEFAULT_DIALLING_CODE,
		],
		[
			'contact_number',
			textValue(responsiblePerson.contactNumber) ??
				textValue(deductor.contactNumber),
		],
	];

	if (workbookName) {
		const mandatory = MANDATORY_PAYER_KEYS[workbookName];
		const payerItems =
			workbookName === WORKBOOK_24Q ? payerItems24Q : payerItems138;
		const rpItems = workbookName === WORKBOOK_24Q ? rpItems24Q : rpItems138;
		const payerValues = new Map(payerItems);
		const rpValues = new Map(rpItems);
		const missing: string[] = [];
		for (const key of mandatory.payer) {
			if (!payerValues.get(key)) missing.push(`Deductor: ${key}`);
		}
		for (const key of mandatory.responsiblePerson) {
			if (!rpValues.get(key)) missing.push(`Responsible Person: ${key}`);
		}
		if (missing.length > 0) {
			push(
				'deductor_profile_incomplete',
				`Deductor details are incomplete for ${workbookName}: ${missing.join(', ')}.`
			);
		}
	}

	// Challans.
	const rawChallans = Array.isArray(input.challans) ? input.challans : [];
	if (rawChallans.length === 0) {
		push('challans_missing', 'No recorded challan supplied for this quarter.');
	}
	const parsedChallans: ParsedChallan[] = [];
	const challanKeys = new Map<string, number>();
	rawChallans.forEach((raw, index) => {
		const label = `Challan ${index + 1}`;
		const serial = textValue(raw?.challanSerialNo);
		if (!serial) {
			push(
				'challan_serial_missing',
				`${label}: challan serial number is missing.`
			);
		}
		const bsrRaw = textValue(
			typeof raw?.bsrCode === 'number' ? String(raw.bsrCode) : raw?.bsrCode
		);
		const bsr = normalizeBsr(raw?.bsrCode);
		if (!bsr) {
			push(
				'challan_bsr_invalid',
				`${label}: BSR code '${bsrRaw ?? ''}' must be a 7-digit number.`
			);
		}
		const date = parseDateParts(raw?.challanDate);
		if (!date) {
			push(
				'challan_date_invalid',
				`${label}: challan date '${String(raw?.challanDate ?? '')}' is not a valid YYYY-MM-DD date.`
			);
		}
		const amountFields: readonly (readonly [keyof RecordedChallan, string])[] =
			[
				['tdsAmount', 'TDS amount'],
				['surchargeAmount', 'surcharge'],
				['educationCess', 'education cess'],
				['interest', 'interest'],
				['fee', 'fee'],
				['others', 'others'],
				['depositAmount', 'deposit amount'],
			];
		const amounts = new Map<string, Decimal>();
		let amountsOk = true;
		for (const [field, name] of amountFields) {
			const parsed = parseAmount(raw?.[field]);
			if (!parsed || parsed.isNegative() || !parsed.isInteger()) {
				amountsOk = false;
				push(
					'challan_amount_invalid',
					`${label}: ${name} '${String(raw?.[field] ?? '')}' must be a non-negative whole-rupee amount.`
				);
			} else {
				amounts.set(field, parsed);
			}
		}
		let priorUtilised: Decimal | null = null;
		if (isMissingAmount(raw?.taxUtilisedByEarlierReturns)) {
			push(
				'challan_prior_utilisation_missing',
				`${label}: tax utilised by earlier returns is not supplied evidence (use 0 when none).`
			);
		} else {
			const parsed = parseAmount(raw.taxUtilisedByEarlierReturns);
			if (!parsed || parsed.isNegative()) {
				push(
					'challan_prior_utilisation_invalid',
					`${label}: tax utilised by earlier returns '${String(raw.taxUtilisedByEarlierReturns)}' is invalid.`
				);
			} else {
				priorUtilised = parsed;
			}
		}
		if (serial && bsr) {
			const key = challanKeyOf(serial, bsr);
			challanKeys.set(key, (challanKeys.get(key) ?? 0) + 1);
		}
		if (serial && bsr && date && amountsOk && priorUtilised) {
			const breakup = add(
				amounts.get('tdsAmount')!,
				amounts.get('surchargeAmount')!,
				amounts.get('educationCess')!,
				amounts.get('interest')!,
				amounts.get('fee')!,
				amounts.get('others')!
			);
			const deposit = amounts.get('depositAmount')!;
			const diff = sub(breakup, deposit).abs();
			if (
				diff.gt(R(CHALLAN_MISMATCH_TOLERANCE_RUPEES)) &&
				(!breakup.isZero() || !deposit.isZero())
			) {
				push(
					'challan_breakup_mismatch',
					`${label}: total deposited (${decimalString(deposit)}) does not match the sum of the amount breakup (${decimalString(breakup)}).`
				);
			}
			parsedChallans.push({
				key: challanKeyOf(serial, bsr),
				serial,
				bsr,
				date,
				tds: amounts.get('tdsAmount')!,
				surcharge: amounts.get('surchargeAmount')!,
				cess: amounts.get('educationCess')!,
				interest: amounts.get('interest')!,
				fee: amounts.get('fee')!,
				others: amounts.get('others')!,
				deposit,
				priorUtilised,
			});
		}
	});
	for (const [key, count] of challanKeys) {
		if (count > 1) {
			const [serial, bsr] = key.split(' ');
			push(
				'challan_duplicate',
				`Challan ${serial} (BSR ${bsr}) is supplied ${count} times; the join to deduction rows would be ambiguous.`
			);
		}
	}
	const challanByKey = new Map(parsedChallans.map((c) => [c.key, c]));

	// Deductees.
	const rawDeductees = Array.isArray(input.deductees) ? input.deductees : [];
	if (rawDeductees.length === 0) {
		push(
			'deductees_missing',
			'No recorded deduction rows supplied for this quarter.'
		);
	}
	const parsedDeductees: ParsedDeductee[] = [];
	const payeeByKey = new Map<string, { pan: string; name: string }>();
	const conflictedPayees = new Set<string>();
	rawDeductees.forEach((raw, index) => {
		const rowNumber = index + 1;
		const label = `Row ${rowNumber}`;
		const name = textValue(raw?.employeeName) ?? '';
		if (!name) {
			push('deductee_name_missing', `${label}: employee name is missing.`);
		}
		const pan = textValue(raw?.pan)?.toUpperCase() ?? '';
		if (!PAN_PATTERN.test(pan) && !PAN_PLACEHOLDERS.has(pan)) {
			push(
				'deductee_pan_invalid',
				`${label}: ${name || '(unnamed)'} (${pan || 'blank'}) does not have a valid PAN. Fix it, or use PANNOTAVBL if genuinely unavailable.`
			);
		}
		const employeeId = textValue(raw?.employeeId);
		const payeeKey = employeeId ?? pan;
		if (!payeeKey) {
			push(
				'deductee_identity_missing',
				`${label}: neither employee nor PAN identifies the deductee.`
			);
		} else {
			const existing = payeeByKey.get(payeeKey);
			if (existing && (existing.pan !== pan || existing.name !== name)) {
				if (!conflictedPayees.has(payeeKey)) {
					conflictedPayees.add(payeeKey);
					push(
						'payee_identity_conflict',
						`Deductee ${payeeKey} is recorded with conflicting PAN or name evidence.`
					);
				}
			} else if (!existing) {
				payeeByKey.set(payeeKey, { pan, name });
			}
		}

		const amountPaid = parseAmount(raw?.amountPaid);
		const taxDeducted = parseAmount(raw?.taxDeducted);
		const surcharge =
			raw?.surcharge === undefined || raw?.surcharge === null
				? R(0)
				: parseAmount(raw.surcharge);
		const cess =
			raw?.healthAndEducationCess === undefined ||
			raw?.healthAndEducationCess === null
				? R(0)
				: parseAmount(raw.healthAndEducationCess);
		const taxDeposited =
			raw?.taxDeposited === undefined || raw?.taxDeposited === null
				? null
				: parseAmount(raw.taxDeposited);
		const amountsOk =
			amountPaid !== null &&
			!amountPaid.isNegative() &&
			taxDeducted !== null &&
			!taxDeducted.isNegative() &&
			surcharge !== null &&
			!surcharge.isNegative() &&
			cess !== null &&
			!cess.isNegative() &&
			(taxDeposited === null || !taxDeposited.isNegative());
		if (!amountsOk) {
			push(
				'deductee_amount_invalid',
				`${label}: amounts must be non-negative; amount paid, tax deducted, surcharge, cess and tax deposited could not be read as such.`
			);
		}

		const dateOfPayment = parseDateParts(raw?.dateOfPayment);
		const dateOfDeduction = parseDateParts(raw?.dateOfDeduction);
		if (!dateOfPayment || !dateOfDeduction) {
			push(
				'deductee_date_invalid',
				`${label}: payment and deduction dates must be valid YYYY-MM-DD dates.`
			);
		} else if (range) {
			if (
				formatDateParts(dateOfDeduction) < range.start ||
				formatDateParts(dateOfDeduction) > range.end
			) {
				push(
					'deductee_date_outside_quarter',
					`${label}: deduction date ${formatDateParts(dateOfDeduction)} is outside ${input.quarter} (${range.start} to ${range.end}).`
				);
			}
			if (
				formatDateParts(dateOfPayment) < range.start ||
				formatDateParts(dateOfPayment) > range.end
			) {
				push(
					'deductee_date_outside_quarter',
					`${label}: payment date ${formatDateParts(dateOfPayment)} is outside ${input.quarter} (${range.start} to ${range.end}).`
				);
			}
		}

		let challanKey: string | null = null;
		if (!raw?.challan) {
			push(
				'deductee_challan_unlinked',
				`${label}: ${name || '(unnamed)'} is not linked to any challan.`
			);
		} else {
			const serial = textValue(raw.challan.challanSerialNo) ?? '';
			const bsr =
				normalizeBsr(raw.challan.bsrCode) ??
				textValue(raw.challan.bsrCode) ??
				'';
			challanKey = challanKeyOf(serial, bsr);
			if (!challanByKey.has(challanKey)) {
				push(
					'deductee_challan_unknown',
					`${label}: challan ${serial} (BSR ${bsr}) is not one of the supplied quarter challans.`
				);
			}
		}

		if (
			name &&
			payeeKey &&
			amountsOk &&
			dateOfPayment &&
			dateOfDeduction &&
			amountPaid &&
			taxDeducted &&
			surcharge &&
			cess
		) {
			parsedDeductees.push({
				rowNumber,
				payeeKey,
				name,
				pan,
				amountPaid,
				taxDeducted,
				surcharge,
				cess,
				taxDeposited,
				dateOfPayment,
				dateOfDeduction,
				challanKey,
				optingNewRegime: isTruthyFlag(raw?.optingNewRegime),
				employeeCategory: textValue(raw?.employeeCategory) ?? 'general',
				isPanOperative: isTruthyFlag(raw?.isPanOperative),
				reasonForLowerDeduction: textValue(raw?.reasonForLowerDeduction),
				certificateNumber: textValue(raw?.certificateNumber),
			});
		}
	});

	// Challan/payment reconciliation (upstream challan_payment_mismatches).
	const allocatedByKey = new Map<string, { deducted: Decimal; rows: number }>();
	for (const row of parsedDeductees) {
		if (!row.challanKey) continue;
		const entry = allocatedByKey.get(row.challanKey) ?? {
			deducted: R(0),
			rows: 0,
		};
		entry.deducted = add(
			entry.deducted,
			row.taxDeducted,
			row.surcharge,
			row.cess
		);
		entry.rows += 1;
		allocatedByKey.set(row.challanKey, entry);
	}
	for (const challan of parsedChallans) {
		const entry = allocatedByKey.get(challan.key) ?? {
			deducted: R(0),
			rows: 0,
		};
		const available = add(challan.tds, challan.surcharge, challan.cess);
		const drawn = add(challan.priorUtilised, entry.deducted);
		const excess = sub(drawn, available);
		if (excess.gt(R(CHALLAN_MISMATCH_TOLERANCE_RUPEES))) {
			push(
				'challan_overdrawn',
				`Challan ${challan.serial} (BSR ${challan.bsr}): only ${decimalString(available)} of tax was deposited (TDS ${decimalString(challan.tds)} + surcharge ${decimalString(challan.surcharge)} + cess ${decimalString(challan.cess)}), but ${decimalString(drawn)} is being claimed against it — ${decimalString(challan.priorUtilised)} already utilised by earlier returns plus ${decimalString(entry.deducted)} from the ${entry.rows} deduction row(s) here. That is ${decimalString(excess)} too much.`
			);
		}
	}

	// Salary annexure (Form 24Q, Q4 only).
	const annexureByPayee = new Map<
		string,
		{ grossSalary: Decimal; totalTax: Decimal }
	>();
	const needsAnnexure = workbookName === WORKBOOK_24Q && quarter === 'Q4';
	if (needsAnnexure) {
		const rawAnnexure = Array.isArray(input.salaryAnnexure)
			? input.salaryAnnexure
			: [];
		for (const entry of rawAnnexure) {
			const payeeKey = textValue(entry?.payeeKey) ?? '';
			const grossSalary = parseAmount(entry?.grossSalary);
			const totalTax = parseAmount(entry?.totalTax);
			if (
				!payeeKey ||
				!grossSalary ||
				grossSalary.isNegative() ||
				!totalTax ||
				totalTax.isNegative()
			) {
				push(
					'salary_annexure_amount_invalid',
					`Salary annexure entry '${payeeKey || '(no payee)'}' needs a payee key and non-negative gross salary and total tax.`
				);
				continue;
			}
			if (annexureByPayee.has(payeeKey)) {
				push(
					'salary_annexure_duplicate',
					`Salary annexure for ${payeeKey} is supplied more than once.`
				);
				continue;
			}
			if (!payeeByKey.has(payeeKey)) {
				push(
					'salary_annexure_unknown_payee',
					`Salary annexure entry ${payeeKey} does not match any deductee in this quarter.`
				);
				continue;
			}
			annexureByPayee.set(payeeKey, { grossSalary, totalTax });
		}
		for (const payeeKey of payeeByKey.keys()) {
			if (!annexureByPayee.has(payeeKey)) {
				push(
					'salary_annexure_missing',
					`Q4 salary annexure figure for ${payeeKey} is missing; the latest-slip evidence must be supplied explicitly.`
				);
			}
		}
	}

	if (blockers.length > 0 || !workbookName || !quarter || fyStart === null) {
		return { kind: 'blocked', workbookName, blockers };
	}

	// Payee serials: first-seen order over the deductee rows (upstream).
	const payeeSerials = new Map<string, number>();
	const payees: ParsedDeductee[] = [];
	for (const row of parsedDeductees) {
		if (!payeeSerials.has(row.payeeKey)) {
			payeeSerials.set(row.payeeKey, payeeSerials.size + 1);
			payees.push(row);
		}
	}
	const depositedOf = (row: ParsedDeductee): Decimal =>
		// Upstream `_deposited`: an explicit zero falls back to tax deducted.
		row.taxDeposited && !row.taxDeposited.isZero()
			? row.taxDeposited
			: row.taxDeducted;

	const challanOf = (row: ParsedDeductee): ParsedChallan | undefined =>
		row.challanKey ? challanByKey.get(row.challanKey) : undefined;

	let workbook: TaxReturnSheetJsonWorkbook;
	if (workbookName === WORKBOOK_24Q) {
		const payeeRows = payees.map((row) => [
			payeeSerials.get(row.payeeKey)!,
			row.pan,
			row.name,
			row.optingNewRegime,
			row.employeeCategory,
			row.isPanOperative,
		]);
		const challanRows = parsedChallans.map((challan) => [
			challan.serial,
			challan.bsr,
			epochMsIst(challan.date),
			MINOR_HEAD_24Q,
			challan.tds.toNumber(),
			challan.surcharge.toNumber(),
			challan.cess.toNumber(),
			challan.interest.toNumber(),
			challan.fee.toNumber(),
			challan.others.toNumber(),
			Math.trunc(challan.priorUtilised.toNumber()),
		]);
		const paymentRows = parsedDeductees.map((row) => {
			const challan = challanOf(row);
			return [
				payeeSerials.get(row.payeeKey)!,
				challan?.serial ?? null,
				challan?.bsr ?? null,
				NATURE_OF_PAYMENT_24Q,
				row.amountPaid.toNumber(),
				epochMsIst(row.dateOfPayment),
				row.taxDeducted.toNumber(),
				row.surcharge.toNumber(),
				row.cess.toNumber(),
				epochMsIst(row.dateOfDeduction),
				row.reasonForLowerDeduction,
				row.certificateNumber,
			];
		});
		const salaryRows: TaxReturnSheetJsonCell[][] = [];
		if (quarter === 'Q4') {
			for (const payee of payees) {
				const entry = annexureByPayee.get(payee.payeeKey)!;
				const filled: Record<string, TaxReturnSheetJsonCell> = {
					payee_sr_no: payeeSerials.get(payee.payeeKey)!,
					income_tax_payable: entry.totalTax.toNumber(),
					surcharge: 0,
					health_and_education_cess: 0,
					tds_on_salary: entry.totalTax.toNumber(),
					salary_as_per_provisions_contained_in_section_17_1:
						entry.grossSalary.toNumber(),
				};
				salaryRows.push(
					SALARY_DETAIL_HEADER.map(
						(column, index) => filled[column] ?? SALARY_DETAIL_BLANKS[index]
					)
				);
			}
		}
		workbook = {
			name: WORKBOOK_24Q,
			'@entity': 'workbook',
			sheets: [
				sheetOf('payer_sheet', [
					listBlock('payer_list', payerItems24Q),
					listBlock('responsible_person_list', rpItems24Q),
				]),
				sheetOf('payee_sheet', [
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
				]),
				sheetOf('challan_sheet', [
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
						challanRows
					),
				]),
				sheetOf('payment_sheet', [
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
						paymentRows
					),
				]),
				sheetOf('salary_detail_sheet', [
					tableBlock('salary_detail_table', SALARY_DETAIL_HEADER, salaryRows),
				]),
			],
		};
	} else {
		const payeeRows = payees.map((row) => [
			payeeSerials.get(row.payeeKey)!,
			row.pan,
			row.name,
		]);
		const challanRows = parsedChallans.map((challan) => {
			const tax = add(challan.tds, challan.surcharge, challan.cess);
			return [
				challan.serial,
				challan.bsr,
				epochMsIst(challan.date),
				MINOR_HEAD_138,
				DEFAULT_MODE_OF_PAYMENT,
				challan.deposit.isZero() ? 'Y' : 'N',
				Math.trunc(tax.toNumber()),
				challan.interest.toNumber(),
				challan.fee.toNumber(),
				challan.others.toNumber(),
				Math.trunc(tax.toNumber()),
			];
		});
		const paymentRows = parsedDeductees.map((row) => {
			const challan = challanOf(row);
			return [
				payeeSerials.get(row.payeeKey)!,
				challan?.serial ?? null,
				challan?.bsr ?? null,
				NATURE_OF_PAYMENT_138,
				row.amountPaid.toNumber(),
				epochMsIst(row.dateOfPayment),
				row.taxDeducted.toNumber(),
				epochMsIst(row.dateOfDeduction),
				depositedOf(row).toNumber(),
				// Upstream reuses the deduction date as the deposit date here.
				epochMsIst(row.dateOfDeduction),
				row.reasonForLowerDeduction,
				row.certificateNumber,
			];
		});
		workbook = {
			name: WORKBOOK_138,
			'@entity': 'workbook',
			sheets: [
				sheetOf('payer_sheet', [
					listBlock('payer_list', payerItems138),
					listBlock('responsible_person_list', rpItems138),
				]),
				sheetOf('payee_sheet', [
					tableBlock('payee_table', ['sr_no', 'pan', 'name'], payeeRows),
				]),
				sheetOf('challan_sheet', [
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
						challanRows
					),
				]),
				sheetOf('payment_sheet', [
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
						paymentRows
					),
				]),
			],
		};
	}

	const fyLabel = `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
	const formCode = workbookName === WORKBOOK_138 ? '138' : '24Q';
	const amountPaidTotal = parsedDeductees.reduce(
		(sum, row) => add(sum, row.amountPaid),
		R(0)
	);
	const taxDeductedTotal = parsedDeductees.reduce(
		(sum, row) => add(sum, row.taxDeducted),
		R(0)
	);
	const challanTaxTotal = parsedChallans.reduce(
		(sum, challan) => add(sum, challan.tds, challan.surcharge, challan.cess),
		R(0)
	);

	return {
		kind: 'ready',
		workbookName,
		financialYear: String(input.financialYear),
		quarter,
		workbook,
		fileStem: `tds-form${formCode}-review-draft-${fyLabel}-${quarter}`,
		totals: {
			deducteeRows: parsedDeductees.length,
			payees: payees.length,
			challans: parsedChallans.length,
			amountPaid: decimalString(amountPaidTotal),
			taxDeducted: decimalString(taxDeductedTotal),
			challanTaxDeposited: decimalString(challanTaxTotal),
		},
	};
}

// ------------------------------------------------------------------ serializers

export function serializeTaxReturnReviewWorkbookJson(
	review: ReadyTaxReturnReview
): Readonly<{ filename: string; content: string }> {
	return {
		filename: `${review.fileStem}-sheet.json`,
		content: JSON.stringify(review.workbook, null, 2),
	};
}

function setHeaderFill(cell: ExcelJS.Cell): void {
	cell.fill = {
		type: 'pattern',
		pattern: 'solid',
		fgColor: { argb: 'FF7F2487' },
	};
	cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
}

/**
 * XLSX rendering of a ready review: a draft-banner Review sheet first,
 * then one worksheet per Sheet JSON sheet. List blocks render as
 * key/value rows under their block name; table blocks render header plus
 * rows with the payload values unchanged (epoch columns stay numeric).
 */
export function buildTaxReturnReviewExcelWorkbook(
	review: ReadyTaxReturnReview
): ExcelJS.Workbook {
	const wb = new ExcelJS.Workbook();
	const reviewSheet = wb.addWorksheet('Review', {
		views: [{ state: 'frozen', ySplit: 1 }],
	});
	reviewSheet.columns = [{ width: 38 }, { width: 110 }];
	const banner = reviewSheet.addRow([
		'Operator-review draft — NOT an official TDS filing',
		'',
	]);
	banner.getCell(1).font = { bold: true, size: 14 };
	const rows: readonly (readonly [string, string | number])[] = [
		[
			'Status',
			'For operator review only. Do not submit, e-file, or present this file as a TDS statement.',
		],
		['Workbook', review.workbookName],
		['Financial year', review.financialYear],
		['Quarter', review.quarter],
		['Deductee rows', review.totals.deducteeRows],
		['Payees', review.totals.payees],
		['Challans', review.totals.challans],
		['Amount paid (total, ₹)', review.totals.amountPaid],
		['Tax deducted (total, ₹)', review.totals.taxDeducted],
		['Challan tax deposited (total, ₹)', review.totals.challanTaxDeposited],
		[
			'Source',
			`Pinned India Payroll ${TAX_RETURN_REVIEW_UPSTREAM_PIN} Sheet JSON payload, assembled offline from supplied recorded evidence. No remote service was called and no data was transmitted.`,
		],
		[
			'Dates',
			'Epoch columns are milliseconds since the Unix epoch at midnight IST (Asia/Kolkata).',
		],
		['', ''],
		['Generated by this offline slice', ''],
		...TAX_RETURN_REVIEW_GENERATED_ARTIFACTS.map(
			(note) =>
				[note.artifact, `${note.reason} (${note.upstreamSource})`] as const
		),
		['', ''],
		['Artifacts NOT generated by this offline slice', ''],
		...TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS.map(
			(note) =>
				[note.artifact, `${note.reason} (${note.upstreamSource})`] as const
		),
	];
	for (const row of rows) reviewSheet.addRow([...row]);

	for (const sheet of review.workbook.sheets) {
		const ws = wb.addWorksheet(sheet.name, {
			views: [{ state: 'frozen', ySplit: 1 }],
		});
		for (const block of sheet.blocks) {
			if (block['@entity'] === 'list') {
				const title = ws.addRow([block.name]);
				title.getCell(1).font = { bold: true };
				const header = ws.addRow(['key', 'value']);
				setHeaderFill(header.getCell(1));
				setHeaderFill(header.getCell(2));
				for (const item of block.items) {
					for (const [key, value] of Object.entries(item)) {
						ws.addRow([key, value ?? '']);
					}
				}
				ws.addRow([]);
			} else {
				const header = ws.addRow([...block.header]);
				header.eachCell((cell) => setHeaderFill(cell));
				for (const row of block.rows) {
					ws.addRow(row.map((cell) => cell ?? null));
				}
				ws.addRow([]);
				ws.columns = block.header.map((column) => ({
					key: column,
					width: Math.min(44, Math.max(14, column.length + 2)),
				}));
			}
		}
	}
	return wb;
}

export async function serializeTaxReturnReviewWorkbookXlsx(
	review: ReadyTaxReturnReview
): Promise<Readonly<{ filename: string; content: Uint8Array }>> {
	const wb = buildTaxReturnReviewExcelWorkbook(review);
	const buffer = await wb.xlsx.writeBuffer();
	return {
		filename: `${review.fileStem}.xlsx`,
		content: Buffer.from(buffer),
	};
}
