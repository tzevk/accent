import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { R } from '@/lib/money';
import {
	computePfWage,
	ESI_EMPLOYEE_COMPONENT,
	EPF_EMPLOYEE_COMPONENT,
	esiWage,
	isPfWageComponent,
	LWF_COMPONENT,
	VPF_COMPONENT,
	type StatutoryEarning,
} from './india-statutory-contributions';
import {
	buildEcrFile,
	buildEsicRegisterRow,
	buildLwfRegisterRow,
	formatEsicRegisterCsv,
	formatLwfRegisterCsv,
	type EpfEcrEvidence,
	type EsicRegisterRow,
	type LwfRegisterRow,
} from './statutory-files';
import {
	buildTaxReturnReviewWorkbook,
	assignChallansToRecordedLines,
	serializeTaxReturnReviewWorkbookJson,
	serializeTaxReturnReviewWorkbookXlsx,
	TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS,
	type ReadyTaxReturnReview,
	type RecordedDeductionLine,
	type SalaryAnnexureEvidence,
	type TaxReturnQuarter,
	type TaxReturnReviewArtifactNote,
	type TaxReturnReviewResult,
} from './tax-return-review';
import {
	PayrollSlipProvenanceError,
	readPayrollSlipProvenanceBySlipId,
	type PayrollSlipProvenancePayload,
	type StoredPayrollSlipProvenance,
} from './slip-provenance';

/**
 * Operator-review statutory export over saved evidence (#501, ADR-0040).
 *
 * Reads finalized Payroll Runs' recorded Payroll Slips for one explicit
 * month and company, plus each slip's saved calculation provenance, and
 * formats the pinned India Payroll outputs through `statutory-files.ts`
 * (EPF ECR, ESIC register CSV, LWF register CSV) and the offline TDS
 * review builder in `tax-return-review.ts` (Sheet JSON / XLSX payloads).
 *
 * Nothing is recomputed from current salary settings, agreements, or
 * Salary Profiles, and no identity, wage, or challan is invented:
 * - A slip is in scope only when its month's Payroll Run is `finalized`
 *   or `paid`, the employee's recorded company matches exactly, and the
 *   slip's payment status is `paid` or `processed` (the recorded
 *   equivalent of a submitted slip). Out-of-scope slips are named in
 *   `scope.excludedSlips`, never silently dropped.
 * - PF/ESI wages, applicability flags, disability/LWF flags, employment
 *   state, and day counts come from the slip's saved provenance payload
 *   (recorded component lines and the frozen statutory provenance), or
 *   from recorded slip/employee columns. A slip without provenance, or
 *   with a null recorded flag, blocks every format that needs it with a
 *   named blocker. Recorded line amounts that disagree with recorded
 *   slip columns block as `amount_mismatch`.
 * - UAN, ESIC number, PAN, names, department/designation, and employment
 *   dates are read from the current employee record at export time; the
 *   provenance payload freezes no identity fields. This limit is always
 *   reported. The ECR member name is the recorded employee name, not a
 *   name verified against PF/UAN records.
 * - Accent stores no TDS challan records and no deductor TAN or
 *   responsible-person evidence. GET therefore reports the tax-review
 *   formats as blocked with `tds_reviewed_evidence_required` instead of
 *   substituting placeholders. POST supplies strict, bounded, reviewed
 *   (never persisted) deductor/responsible-person/challan evidence for
 *   one request (`reviewedTaxReturnEvidenceSchema`); deduction rows and
 *   Q4 annexure figures still come only from recorded slips. A review
 *   draft is never an official filing: submission, e-filing, CSI,
 *   TRACES verification, and remittance stay outside Accent, and no
 *   output is ever labelled as an externally generated file.
 * - Company proof is strict: exactly one active company record must
 *   match, and every included slip's frozen provenance `companyKey`
 *   must strictly equal that record's name. SQL selection admits a slip
 *   when its frozen provenance `companyKey` equals the requested company
 *   (even if the employee has since moved), or — for legacy rows with no
 *   frozen key — only when the current employee company matches; known
 *   other-company rows are never admitted. Missing or unequal frozen
 *   keys then exclude the slip and block every format with
 *   `company_slip_mismatch`. An arbitrary caller-supplied company string
 *   is never assumed to equal a reviewed company key.
 *
 * File generation never submits or remits anything.
 */

// ── Query contract ──────────────────────────────────────────────────────

export const STATUTORY_EXPORT_FORMATS = [
	'ecr',
	'esic-register',
	'lwf-register',
	'tds-review-json',
	'tds-review-xlsx',
] as const;

export type StatutoryExportFormat = (typeof STATUTORY_EXPORT_FORMATS)[number];

export type StatutoryExportKind =
	| 'filing-file'
	| 'operator-review-register'
	| 'offline-tax-review';

export const STATUTORY_EXPORT_KIND: Readonly<
	Record<StatutoryExportFormat, StatutoryExportKind>
> = {
	ecr: 'filing-file',
	'esic-register': 'operator-review-register',
	'lwf-register': 'operator-review-register',
	'tds-review-json': 'offline-tax-review',
	'tds-review-xlsx': 'offline-tax-review',
};

export const STATUTORY_EXPORT_CONTENT_TYPES: Readonly<
	Record<StatutoryExportFormat, string>
> = {
	ecr: 'text/plain; charset=utf-8',
	'esic-register': 'text/csv; charset=utf-8',
	'lwf-register': 'text/csv; charset=utf-8',
	'tds-review-json': 'application/json; charset=utf-8',
	'tds-review-xlsx':
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export type StatutoryExportQuery = Readonly<{
	/** Payroll month as `YYYY-MM`. */
	month: string;
	/** Exact recorded company name (`employees.company_name`). */
	company: string;
	format: StatutoryExportFormat | null;
	/** TDS quarter; derived from `month` when omitted. */
	quarter: TaxReturnQuarter;
}>;

export class StatutoryExportError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'StatutoryExportError';
		this.status = status;
		this.code = code;
	}
}

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])(?:-01)?$/;
const QUARTERS: readonly TaxReturnQuarter[] = ['Q1', 'Q2', 'Q3', 'Q4'];
const MONTH_NAMES = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
] as const;

export function indianFiscalYearStart(month: string): number {
	const [year, monthNumber] = month.split('-').map(Number);
	return monthNumber >= 4 ? year : year - 1;
}

export function indianQuarterOfMonth(month: string): TaxReturnQuarter {
	const monthNumber = Number(month.slice(5, 7));
	if (monthNumber >= 4 && monthNumber <= 6) return 'Q1';
	if (monthNumber >= 7 && monthNumber <= 9) return 'Q2';
	if (monthNumber >= 10) return 'Q3';
	return 'Q4';
}

export function quarterMonths(
	fiscalYearStart: number,
	quarter: TaxReturnQuarter
): readonly string[] {
	switch (quarter) {
		case 'Q1':
			return [
				`${fiscalYearStart}-04`,
				`${fiscalYearStart}-05`,
				`${fiscalYearStart}-06`,
			];
		case 'Q2':
			return [
				`${fiscalYearStart}-07`,
				`${fiscalYearStart}-08`,
				`${fiscalYearStart}-09`,
			];
		case 'Q3':
			return [
				`${fiscalYearStart}-10`,
				`${fiscalYearStart}-11`,
				`${fiscalYearStart}-12`,
			];
		case 'Q4':
			return [
				`${fiscalYearStart + 1}-01`,
				`${fiscalYearStart + 1}-02`,
				`${fiscalYearStart + 1}-03`,
			];
	}
}

function badRequest(code: string, message: string): never {
	throw new StatutoryExportError(400, code, message);
}

/**
 * Parses and validates the export query. `company` is the canonical
 * parameter; `companyKey` is accepted as an alias, and supplying both
 * with different values is a conflict.
 */
export function parseStatutoryExportQuery(params: {
	get(name: string): string | null;
}): StatutoryExportQuery {
	const rawMonth = params.get('month')?.trim() ?? '';
	const monthMatch = MONTH_PATTERN.exec(rawMonth);
	if (!monthMatch) {
		badRequest(
			'invalid_month',
			'Query parameter month is required and must be YYYY-MM.'
		);
	}
	const month = `${monthMatch[1]}-${monthMatch[2]}`;

	const company = params.get('company')?.trim() ?? '';
	const companyKey = params.get('companyKey')?.trim() ?? '';
	if (company && companyKey && company !== companyKey) {
		badRequest(
			'conflicting_company_params',
			'Query parameters company and companyKey disagree; supply one company.'
		);
	}
	const resolvedCompany = company || companyKey;
	if (!resolvedCompany || resolvedCompany.length > 255) {
		badRequest(
			'invalid_company',
			'Query parameter company is required (exact recorded company name).'
		);
	}

	const rawFormat = params.get('format')?.trim() ?? '';
	let format: StatutoryExportFormat | null = null;
	if (rawFormat !== '') {
		if (!(STATUTORY_EXPORT_FORMATS as readonly string[]).includes(rawFormat)) {
			badRequest(
				'invalid_format',
				`Query parameter format must be one of: ${STATUTORY_EXPORT_FORMATS.join(', ')}.`
			);
		}
		format = rawFormat as StatutoryExportFormat;
	}

	const derivedQuarter = indianQuarterOfMonth(month);
	const rawQuarter = params.get('quarter')?.trim() ?? '';
	let quarter: TaxReturnQuarter = derivedQuarter;
	if (rawQuarter !== '') {
		if (!(QUARTERS as readonly string[]).includes(rawQuarter)) {
			badRequest(
				'invalid_quarter',
				'Query parameter quarter must be one of: Q1, Q2, Q3, Q4.'
			);
		}
		if (
			format !== null &&
			format !== 'tds-review-json' &&
			format !== 'tds-review-xlsx'
		) {
			badRequest(
				'invalid_quarter',
				'Query parameter quarter applies only to the tds-review formats.'
			);
		}
		quarter = rawQuarter as TaxReturnQuarter;
		if (quarter !== derivedQuarter) {
			badRequest(
				'quarter_month_mismatch',
				`Quarter ${quarter} does not contain month ${month}; the quarter for that month is ${derivedQuarter}.`
			);
		}
	}

	return { month, company: resolvedCompany, format, quarter };
}

// ── Report shapes ───────────────────────────────────────────────────────

export type StatutoryExportBlocker = Readonly<{
	code: string;
	message: string;
	employeeId?: string;
	slipId?: number;
	field?: string;
}>;

export type StatutoryExportLimit = Readonly<{
	code: string;
	message: string;
}>;

export type StatutoryExportExcludedSlip = Readonly<{
	slipId: number;
	employeeId: number | null;
	employeeCode: string | null;
	paymentStatus: string | null;
	reason: string;
}>;

export type StatutoryExportFormatReport = Readonly<{
	format: StatutoryExportFormat;
	kind: StatutoryExportKind;
	/** Always false: Accent generates review files; filing stays outside. */
	officialFiling: false;
	status: 'ready' | 'blocked';
	filename?: string;
	rowCount?: number;
	totals?: ReadyTaxReturnReview['totals'];
	blockers: readonly StatutoryExportBlocker[];
	limits: readonly StatutoryExportLimit[];
	notGeneratedArtifacts?: readonly TaxReturnReviewArtifactNote[];
}>;

export type StatutoryExportReport = Readonly<{
	month: string;
	company: string;
	period: Readonly<{ startDate: string; endDate: string }>;
	run: Readonly<{ status: string }> | null;
	scope: Readonly<{
		inScopeSlipCount: number;
		excludedSlips: readonly StatutoryExportExcludedSlip[];
	}>;
	formats: readonly StatutoryExportFormatReport[];
	limits: readonly StatutoryExportLimit[];
}>;

export type StatutoryExportFileResult =
	| Readonly<{
			kind: 'ready';
			format: StatutoryExportFormat;
			filename: string;
			contentType: string;
			body: string | Uint8Array<ArrayBuffer>;
			rowCount: number;
	  }>
	| Readonly<{
			kind: 'blocked';
			format: StatutoryExportFormat;
			blockers: readonly StatutoryExportBlocker[];
			report: StatutoryExportReport;
	  }>;

// ── Reviewed TDS evidence (POST only, never persisted) ─────────────────

/**
 * Strict reviewed evidence for the offline tax review. Supplied by the
 * operator in the POST body for one request; never stored, never taken
 * from the URL, and never a substitute for recorded slips: deduction
 * rows and Q4 annexure figures always come from recorded Payroll Slips.
 * Unknown keys (including any attempt to supply deductees or annexure
 * figures) are rejected, and every bound is finite.
 */
const reviewedText = (max: number) => z.string().trim().min(1).max(max);
const reviewedOptionalText = (max: number) =>
	z.string().trim().max(max).optional();
const reviewedAmount = z
	.union([
		z
			.string()
			.trim()
			.regex(
				/^\d{1,12}(\.\d{1,2})?$/,
				'amount must be a non-negative decimal with at most 2 decimal places'
			),
		z.number().finite().nonnegative().max(999_999_999_999),
	])
	.transform((value) => String(value));

const reviewedChallanSchema = z.strictObject({
	challanSerialNo: reviewedText(20),
	bsrCode: reviewedText(20),
	challanDate: z
		.string()
		.trim()
		.regex(/^\d{4}-\d{2}-\d{2}$/, 'challanDate must be YYYY-MM-DD'),
	tdsAmount: reviewedAmount,
	surchargeAmount: reviewedAmount,
	educationCess: reviewedAmount,
	interest: reviewedAmount,
	fee: reviewedAmount,
	others: reviewedAmount,
	depositAmount: reviewedAmount,
	taxUtilisedByEarlierReturns: reviewedAmount,
});

export const reviewedTaxReturnEvidenceSchema = z.strictObject({
	deductor: z.strictObject({
		name: reviewedOptionalText(255),
		companyName: reviewedOptionalText(255),
		tan: reviewedText(10),
		pan: reviewedText(10),
		branch: reviewedOptionalText(100),
		gstin: reviewedOptionalText(20),
		roadStreet: reviewedOptionalText(255),
		areaLocality: reviewedOptionalText(255),
		district: reviewedOptionalText(255),
		state: reviewedOptionalText(255),
		postalCode: reviewedOptionalText(20),
		email: reviewedOptionalText(255),
		contactNumber: reviewedOptionalText(40),
		country: reviewedOptionalText(255),
		flatDoorBlockNumber: reviewedOptionalText(100),
		postOffice: reviewedOptionalText(100),
		contactCountryCode: reviewedOptionalText(10),
		typeCode: reviewedOptionalText(20),
		governmentStateCode: reviewedOptionalText(20),
		ministryCode: reviewedOptionalText(20),
		ministryNameOther: reviewedOptionalText(255),
		accountOfficeIdentificationNumber: reviewedOptionalText(100),
	}),
	responsiblePerson: z.strictObject({
		name: reviewedOptionalText(255),
		designation: reviewedOptionalText(255),
		pan: reviewedOptionalText(10),
		roadStreet: reviewedOptionalText(255),
		areaLocality: reviewedOptionalText(255),
		district: reviewedOptionalText(255),
		state: reviewedOptionalText(255),
		postalCode: reviewedOptionalText(20),
		email: reviewedOptionalText(255),
		contactNumber: reviewedOptionalText(40),
		country: reviewedOptionalText(255),
		flatDoorBlockNumber: reviewedOptionalText(100),
		postOffice: reviewedOptionalText(100),
		contactCountryCode: reviewedOptionalText(10),
	}),
	challans: z.array(reviewedChallanSchema).max(200),
});

export type ReviewedTaxReturnEvidence = z.infer<
	typeof reviewedTaxReturnEvidenceSchema
>;

// ── Stored row decoding ─────────────────────────────────────────────────

const dateCell = z.union([z.string(), z.date()]).nullable();
const amountCell = z.union([z.string(), z.number()]).nullable();
const textCell = z.string().nullable();

const companyRowsSchema = z.array(
	z.object({
		company_name: z.string(),
		pan_number: textCell,
		gstin: textCell,
		address: textCell,
		city: textCell,
		state: textCell,
		country: textCell,
		postal_code: textCell,
		email: textCell,
		phone: textCell,
		mobile_number: textCell,
	})
);
type CompanyRow = z.infer<typeof companyRowsSchema>[number];

const runRowsSchema = z.array(z.object({ status: z.string() }));
const quarterRunRowsSchema = z.array(
	z.object({
		year: z.number().int(),
		month: z.number().int(),
		status: z.string(),
	})
);

const slipRowsSchema = z.array(
	z.object({
		slip_id: z.number().int().positive(),
		employee_id: z.number().int(),
		slip_month: dateCell,
		gross: amountCell,
		total_earnings: amountCell,
		pf_employee: amountCell,
		esic_employee: amountCell,
		tds: amountCell,
		payment_status: textCell,
		payment_date: dateCell,
		payable_days: amountCell,
		days_absent: amountCell,
		lop_days: amountCell,
		employee_code: textCell,
		first_name: textCell,
		middle_name: textCell,
		last_name: textCell,
		department: textCell,
		designation: textCell,
		position: textCell,
		uan: textCell,
		esi_no: textCell,
		pan: textCell,
		joining_date: dateCell,
		hire_date: dateCell,
		exit_date: dateCell,
	})
);
type SlipRow = z.infer<typeof slipRowsSchema>[number];

function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}

// ── Small helpers ───────────────────────────────────────────────────────

const AMOUNT_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function amountText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	return AMOUNT_PATTERN.test(text) ? text : null;
}

function amountsEqual(a: string, b: string): boolean {
	try {
		return R(a).eq(R(b));
	} catch {
		return false;
	}
}

function textOrEmpty(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function storedDayText(value: string | Date | null): string | null {
	if (value === null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = value.trim();
	return text === '' ? null : text.slice(0, 10);
}

type MonthPeriod = Readonly<{
	startDate: string;
	endDate: string;
	year: number;
	monthNumber: number;
}>;

function monthPeriod(month: string): MonthPeriod {
	const [year, monthNumber] = month.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return {
		startDate: `${month}-01`,
		endDate: `${month}-${String(lastDay).padStart(2, '0')}`,
		year,
		monthNumber,
	};
}

function nextMonthStart(month: string): string {
	const period = monthPeriod(month);
	return period.monthNumber === 12
		? `${period.year + 1}-01-01`
		: `${period.year}-${String(period.monthNumber + 1).padStart(2, '0')}-01`;
}

function isFinalizedRunStatus(status: string | null | undefined): boolean {
	return status === 'finalized' || status === 'paid';
}

function isPayableSlipStatus(status: string | null | undefined): boolean {
	return status === 'paid' || status === 'processed';
}

function employeeDisplayName(row: SlipRow): string {
	return [row.first_name, row.middle_name, row.last_name]
		.map((part) => textOrEmpty(part))
		.filter((part) => part !== '')
		.join(' ');
}

function slipMonthKey(row: SlipRow): string | null {
	const day = storedDayText(row.slip_month);
	return day === null ? null : day.slice(0, 7);
}

function normalizedComponentName(name: string): string {
	return name
		.toLowerCase()
		.replace(/\./g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

// ── Provenance evidence extraction ──────────────────────────────────────

const derivedEarningRowSchema = z.object({
	code: z.string(),
	name: z.string(),
	amount: z.string(),
	defaultAmount: z.string(),
	statistical: z.boolean(),
	excludeFromTotal: z.boolean(),
});

const statutoryProvenanceSchema = z.object({
	employee: z
		.object({
			epfApplicable: z.boolean().nullable().optional(),
			contributeOnActualPfWage: z.boolean().nullable().optional(),
			isPersonWithDisability: z.boolean().nullable().optional(),
			lwfExempted: z.boolean().nullable().optional(),
			employmentState: z.string().nullable().optional(),
			vpf: z
				.object({
					kind: z.string(),
					amount: z.union([z.string(), z.number()]).nullable().optional(),
					percentage: z.union([z.string(), z.number()]).nullable().optional(),
				})
				.nullable()
				.optional(),
		})
		.optional(),
	derivedEarnings: z.array(derivedEarningRowSchema).optional(),
	componentNames: z.record(z.string(), z.string()).optional(),
	period: z.object({ startDate: z.string(), endDate: z.string() }).optional(),
});
type StatutoryProvenanceParts = z.infer<typeof statutoryProvenanceSchema>;

type SlipEvidence = Readonly<{
	row: SlipRow;
	provenance: StoredPayrollSlipProvenance | null;
	/** Set when the stored provenance row exists but cannot be verified. */
	invalidProvenanceMessage: string | null;
}>;

function statutoryParts(
	payload: PayrollSlipProvenancePayload
): StatutoryProvenanceParts | null {
	const parsed = statutoryProvenanceSchema.safeParse(
		payload.statutoryProvenance ?? {}
	);
	return parsed.success ? parsed.data : null;
}

const frozenCompanyKeySchema = z.object({
	companyKey: z.string().optional(),
});

/**
 * The exact reviewed company key frozen into the slip provenance payload
 * at calculation time (top-level `companyKey`). Null when the payload
 * predates the field or records it blank; never derived from the
 * current employee record.
 */
function frozenCompanyKey(
	payload: PayrollSlipProvenancePayload
): string | null {
	const parsed = frozenCompanyKeySchema.safeParse(payload);
	const key = parsed.success ? parsed.data.companyKey : undefined;
	return typeof key === 'string' && key !== '' ? key : null;
}

type DerivedEarningRow = z.infer<typeof derivedEarningRowSchema>;

/** Recorded provenance earning lines in the contributions module's wage shape (no additional-salary flag is stored). */
function toStatutoryEarnings(
	derived: readonly DerivedEarningRow[]
): readonly StatutoryEarning[] {
	return derived.map((line) => ({
		name: line.name,
		amount: line.amount,
		defaultAmount: line.defaultAmount,
		statistical: line.statistical,
		excludeFromTotal: line.excludeFromTotal,
	}));
}

type DeductionLineLookup =
	| Readonly<{ state: 'found'; amount: string }>
	| Readonly<{ state: 'absent' }>
	| Readonly<{ state: 'duplicate' }>;

function deductionLineAmount(
	payload: PayrollSlipProvenancePayload,
	componentNames: Readonly<Record<string, string>>,
	targetName: string
): DeductionLineLookup {
	const wanted = normalizedComponentName(targetName);
	const matches = payload.components.deductions.filter((line) => {
		const display = componentNames[line.code] ?? line.code.replace(/_/g, ' ');
		return normalizedComponentName(display) === wanted;
	});
	if (matches.length === 0) return { state: 'absent' };
	if (matches.length > 1) return { state: 'duplicate' };
	return { state: 'found', amount: matches[0]!.amount };
}

function refundOfAdvancesAmount(
	payload: PayrollSlipProvenancePayload,
	componentNames: Readonly<Record<string, string>>
): string {
	let total = R(0);
	for (const line of payload.components.deductions) {
		const display = (componentNames[line.code] ?? line.code).toLowerCase();
		if (display.includes('refund')) total = total.add(R(line.amount));
	}
	return total.toFixed(2);
}

function vpfElectionIsPositive(
	election: NonNullable<StatutoryProvenanceParts['employee']>['vpf']
): boolean {
	if (!election) return false;
	const raw =
		election.kind === 'amount' ? election.amount : election.percentage;
	const amount = amountText(raw);
	return amount !== null && R(amount).gt(0);
}

// ── Context loading ─────────────────────────────────────────────────────

type ExportContext = Readonly<{
	query: StatutoryExportQuery;
	period: MonthPeriod;
	companyRow: CompanyRow | null;
	companyBlocker: StatutoryExportBlocker | null;
	runStatus: string | null;
	runBlocker: StatutoryExportBlocker | null;
	inScope: readonly SlipEvidence[];
	excludedSlips: readonly StatutoryExportExcludedSlip[];
	quarterRunBlockers: readonly StatutoryExportBlocker[];
	monthScopeBlockers: readonly StatutoryExportBlocker[];
	quarterScopeBlockers: readonly StatutoryExportBlocker[];
	quarterSlips: readonly SlipRow[];
	fiscalYearSlips: readonly SlipRow[];
	fiscalYear: string;
}>;

async function readSlipsForRange(
	connection: PoolConnection,
	fromMonthDate: string,
	toMonthDateExclusive: string,
	company: string
): Promise<readonly SlipRow[]> {
	const [rows] = await dbFor(connection).execute(sql`
		SELECT ps.id AS slip_id, ps.employee_id, ps.month AS slip_month,
		       ps.gross, ps.total_earnings, ps.pf_employee, ps.esic_employee,
		       ps.tds, ps.payment_status, ps.payment_date, ps.payable_days,
		       ps.days_absent, ps.lop_days,
		       e.employee_id AS employee_code, e.first_name, e.middle_name,
		       e.last_name, e.department, e.designation, e.position, e.uan,
		       e.esi_no, e.pan, e.joining_date, e.hire_date, e.exit_date
		  FROM payroll_slips ps
		  LEFT JOIN employees e ON e.id = ps.employee_id AND e.isDelete = 0
		  LEFT JOIN payroll_slip_provenance pp ON pp.slip_id = ps.id
		 WHERE ps.month >= ${fromMonthDate}
		   AND ps.month < ${toMonthDateExclusive}
		   AND (
		     (pp.slip_id IS NOT NULL
		      AND JSON_VALID(pp.payload)
		      AND JSON_UNQUOTE(JSON_EXTRACT(pp.payload, '$.companyKey')) = ${company})
		     OR ((pp.slip_id IS NULL
		          OR NOT JSON_VALID(pp.payload)
		          OR JSON_EXTRACT(pp.payload, '$.companyKey') IS NULL)
		         AND e.company_name = ${company})
		   )
		 ORDER BY e.employee_id ASC, ps.month ASC, ps.id ASC
	`);
	return slipRowsSchema.parse(rows);
}

async function loadContext(
	connection: PoolConnection,
	query: StatutoryExportQuery
): Promise<ExportContext> {
	const db = dbFor(connection);
	const period = monthPeriod(query.month);
	const fiscalYearStart = indianFiscalYearStart(query.month);
	const fiscalYear = `${fiscalYearStart}-${String(fiscalYearStart + 1).slice(2)}`;
	const quarterMonthList = quarterMonths(fiscalYearStart, query.quarter);

	const [companyRows] = await db.execute(sql`
		SELECT company_name, pan_number, gstin, address, city, state, country,
		       postal_code, email, phone, mobile_number
		  FROM companies
		 WHERE isDelete = 0 AND company_name = ${query.company}
	`);
	const companies = companyRowsSchema.parse(companyRows);
	let companyBlocker: StatutoryExportBlocker | null = null;
	if (companies.length === 0) {
		companyBlocker = {
			code: 'company_not_found',
			message: `No active company record matches "${query.company}". Supply the exact recorded company name.`,
		};
	} else if (companies.length > 1) {
		companyBlocker = {
			code: 'company_ambiguous',
			message: `More than one active company record matches "${query.company}"; the company identity is ambiguous.`,
		};
	}
	const companyRow = companies.length === 1 ? companies[0]! : null;

	const [runRows] = await db.execute(sql`
		SELECT status FROM payroll_runs
		 WHERE month = ${period.monthNumber} AND year = ${period.year}
		   AND run_number = 1
		 LIMIT 1
	`);
	const runStatus = runRowsSchema.parse(runRows)[0]?.status ?? null;
	let runBlocker: StatutoryExportBlocker | null = null;
	if (runStatus === null) {
		runBlocker = {
			code: 'payroll_run_not_finalized',
			message: `No Payroll Run exists for ${query.month}; statutory export requires a finalized or paid run.`,
		};
	} else if (!isFinalizedRunStatus(runStatus)) {
		runBlocker = {
			code: 'payroll_run_not_finalized',
			message: `The Payroll Run for ${query.month} is "${runStatus}"; statutory export requires a finalized or paid run.`,
		};
	}

	const monthRows = await readSlipsForRange(
		connection,
		period.startDate,
		nextMonthStart(query.month),
		query.company
	);

	// Company proof is the frozen top-level provenance `companyKey`: it
	// must strictly equal the resolved company record's name. The current
	// employee record is never substituted as proof (it is only the SQL
	// selection pre-filter). Any failure excludes the slip and blocks.
	const monthScopeBySlip = new Map<number, StatutoryExportBlocker>();
	const quarterScopeBySlip = new Map<number, StatutoryExportBlocker>();
	type ProvenanceLoad = Readonly<{
		provenance: StoredPayrollSlipProvenance | null;
		invalidProvenanceMessage: string | null;
	}>;
	const provenanceCache = new Map<number, ProvenanceLoad>();
	const loadProvenance = async (row: SlipRow): Promise<ProvenanceLoad> => {
		const cached = provenanceCache.get(row.slip_id);
		if (cached) return cached;
		let provenance: StoredPayrollSlipProvenance | null = null;
		let invalidProvenanceMessage: string | null = null;
		try {
			provenance = await readPayrollSlipProvenanceBySlipId(
				connection,
				row.slip_id
			);
		} catch (error) {
			if (error instanceof PayrollSlipProvenanceError) {
				invalidProvenanceMessage = error.message;
			} else {
				throw error;
			}
		}
		const load: ProvenanceLoad = { provenance, invalidProvenanceMessage };
		provenanceCache.set(row.slip_id, load);
		return load;
	};
	const noteScopeBlocker = (
		blocker: StatutoryExportBlocker,
		bySlip: Map<number, StatutoryExportBlocker>
	) => {
		if (blocker.slipId !== undefined && !bySlip.has(blocker.slipId)) {
			bySlip.set(blocker.slipId, blocker);
		}
	};
	const identityMissing = (row: SlipRow): boolean =>
		row.employee_code === null || row.employee_code.trim() === '';
	const noteIdentityMissing = (
		row: SlipRow,
		bySlip: Map<number, StatutoryExportBlocker>
	) => {
		noteScopeBlocker(
			{
				code: 'employee_identity_missing',
				message: `Slip ${row.slip_id} has no active employee identity after the soft-delete-filtered join; the finalized slip is preserved as named missing evidence, never silently dropped from a filing.`,
				slipId: row.slip_id,
				field: 'employee_id',
			},
			bySlip
		);
	};
	// Returns the truthful scope-blocker code, or null when company
	// identity is proven. Genuinely missing provenance stays distinct
	// (`provenance_missing`) from decoded provenance whose frozen key is
	// absent or unequal (`company_slip_mismatch`).
	const companyProofFails = (
		row: SlipRow,
		load: ProvenanceLoad,
		bySlip: Map<number, StatutoryExportBlocker>
	): 'provenance_missing' | 'company_slip_mismatch' | null => {
		if (!companyRow || load.invalidProvenanceMessage) return null;
		if (!load.provenance) {
			noteScopeBlocker(
				{
					code: 'provenance_missing',
					message: `Slip ${row.slip_id} (${row.employee_code}) has no saved provenance; its statutory wages, flags, and frozen companyKey are not recorded evidence.`,
					employeeId: row.employee_code ?? undefined,
					slipId: row.slip_id,
					field: 'payroll_slip_provenance',
				},
				bySlip
			);
			return 'provenance_missing';
		}
		const key = frozenCompanyKey(load.provenance.payload);
		if (key !== null && key === companyRow.company_name) return null;
		noteScopeBlocker(
			{
				code: 'company_slip_mismatch',
				message:
					key === null
						? `Slip ${row.slip_id} (${row.employee_code}) provenance records no frozen companyKey; company identity is not proven and the current employee company is never substituted.`
						: `Slip ${row.slip_id} (${row.employee_code}) frozen companyKey "${key}" does not strictly equal the resolved company record "${companyRow.company_name}"; the slip is excluded and every format is blocked until the recorded company is proven.`,
				employeeId: row.employee_code ?? undefined,
				slipId: row.slip_id,
				field: 'companyKey',
			},
			bySlip
		);
		return 'company_slip_mismatch';
	};
	const excludedSlips: StatutoryExportExcludedSlip[] = [];
	const inScopeRows: SlipRow[] = [];
	for (const row of monthRows) {
		if (identityMissing(row)) {
			noteIdentityMissing(row, monthScopeBySlip);
			excludedSlips.push({
				slipId: row.slip_id,
				employeeId: row.employee_id,
				employeeCode: row.employee_code,
				paymentStatus: row.payment_status,
				reason: 'employee_identity_missing',
			});
		} else if (runBlocker) {
			excludedSlips.push({
				slipId: row.slip_id,
				employeeId: row.employee_id,
				employeeCode: row.employee_code,
				paymentStatus: row.payment_status,
				reason: 'payroll_run_not_finalized',
			});
		} else if (!isPayableSlipStatus(row.payment_status)) {
			excludedSlips.push({
				slipId: row.slip_id,
				employeeId: row.employee_id,
				employeeCode: row.employee_code,
				paymentStatus: row.payment_status,
				reason: 'payment_status_not_finalized',
			});
		} else {
			inScopeRows.push(row);
		}
	}

	const inScope: SlipEvidence[] = [];
	for (const row of inScopeRows) {
		const load = await loadProvenance(row);
		const proofFailure = companyProofFails(row, load, monthScopeBySlip);
		if (proofFailure) {
			excludedSlips.push({
				slipId: row.slip_id,
				employeeId: row.employee_id,
				employeeCode: row.employee_code,
				paymentStatus: row.payment_status,
				reason: proofFailure,
			});
			continue;
		}
		inScope.push({
			row,
			provenance: load.provenance,
			invalidProvenanceMessage: load.invalidProvenanceMessage,
		});
	}

	// Quarter/FY evidence feeds only the TDS formats. Month-only file
	// downloads skip these queries entirely, and quarter/FY scope
	// blockers never leak into month-format readiness.
	const needsQuarter =
		query.format === null ||
		query.format === 'tds-review-json' ||
		query.format === 'tds-review-xlsx';
	const quarterRunBlockers: StatutoryExportBlocker[] = [];
	const quarterFinalizedSlips: SlipRow[] = [];
	let fiscalYearSlips: readonly SlipRow[] = [];
	if (needsQuarter) {
		const [quarterRunRows] = await db.execute(sql`
			SELECT year, month, status FROM payroll_runs
			 WHERE run_number = 1
			   AND year IN (${fiscalYearStart}, ${fiscalYearStart + 1})
		`);
		const runStatusByMonth = new Map<string, string>();
		for (const run of quarterRunRowsSchema.parse(quarterRunRows)) {
			runStatusByMonth.set(
				`${run.year}-${String(run.month).padStart(2, '0')}`,
				run.status
			);
		}
		for (const qMonth of quarterMonthList) {
			const status = runStatusByMonth.get(qMonth) ?? null;
			if (!isFinalizedRunStatus(status)) {
				quarterRunBlockers.push({
					code: 'payroll_run_not_finalized',
					message:
						status === null
							? `No Payroll Run exists for ${qMonth}; the ${query.quarter} tax review covers ${quarterMonthList.join(', ')} and requires finalized or paid runs for every quarter month.`
							: `The Payroll Run for ${qMonth} is "${status}"; the ${query.quarter} tax review requires finalized or paid runs for every quarter month.`,
				});
			}
		}
		const quarterSlipRows = await readSlipsForRange(
			connection,
			`${quarterMonthList[0]}-01`,
			nextMonthStart(quarterMonthList[quarterMonthList.length - 1]!),
			query.company
		);
		for (const row of quarterSlipRows) {
			const monthKey = slipMonthKey(row);
			if (
				monthKey === null ||
				!isFinalizedRunStatus(runStatusByMonth.get(monthKey)) ||
				!isPayableSlipStatus(row.payment_status)
			) {
				continue;
			}
			if (identityMissing(row)) {
				noteIdentityMissing(row, quarterScopeBySlip);
				continue;
			}
			const load = await loadProvenance(row);
			if (load.invalidProvenanceMessage) {
				noteScopeBlocker(
					{
						code: 'evidence_invalid',
						message: `Stored provenance for slip ${row.slip_id} (${row.employee_code}) cannot be verified: ${load.invalidProvenanceMessage}`,
						employeeId: row.employee_code ?? undefined,
						slipId: row.slip_id,
						field: 'payroll_slip_provenance',
					},
					quarterScopeBySlip
				);
				continue;
			}
			if (companyProofFails(row, load, quarterScopeBySlip)) continue;
			quarterFinalizedSlips.push(row);
		}

		if (query.quarter === 'Q4') {
			const fyRows = await readSlipsForRange(
				connection,
				`${fiscalYearStart}-04-01`,
				`${fiscalYearStart + 1}-04-01`,
				query.company
			);
			const fyFinalizedSlips: SlipRow[] = [];
			for (const row of fyRows) {
				const monthKey = slipMonthKey(row);
				if (
					monthKey === null ||
					!isFinalizedRunStatus(runStatusByMonth.get(monthKey)) ||
					!isPayableSlipStatus(row.payment_status)
				) {
					continue;
				}
				if (identityMissing(row)) {
					noteIdentityMissing(row, quarterScopeBySlip);
					continue;
				}
				const load = await loadProvenance(row);
				if (load.invalidProvenanceMessage) {
					noteScopeBlocker(
						{
							code: 'evidence_invalid',
							message: `Stored provenance for slip ${row.slip_id} (${row.employee_code}) cannot be verified: ${load.invalidProvenanceMessage}`,
							employeeId: row.employee_code ?? undefined,
							slipId: row.slip_id,
							field: 'payroll_slip_provenance',
						},
						quarterScopeBySlip
					);
					continue;
				}
				if (companyProofFails(row, load, quarterScopeBySlip)) continue;
				fyFinalizedSlips.push(row);
			}
			fiscalYearSlips = fyFinalizedSlips;
		}
	}

	return {
		query,
		period,
		companyRow,
		companyBlocker,
		runStatus,
		runBlocker,
		inScope,
		excludedSlips,
		quarterRunBlockers,
		monthScopeBlockers: [...monthScopeBySlip.values()],
		quarterScopeBlockers: [...quarterScopeBySlip.values()],
		quarterSlips: quarterFinalizedSlips,
		fiscalYearSlips,
		fiscalYear,
	};
}

// ── Format evaluation ───────────────────────────────────────────────────

type TextFile = Readonly<{
	filename: string;
	content: string;
	rowCount: number;
}>;

type FormatEvaluation = Readonly<{
	entry: StatutoryExportFormatReport;
	textFile?: TextFile;
	tdsReview?: ReadyTaxReturnReview;
}>;

function baseBlockers(ctx: ExportContext): StatutoryExportBlocker[] {
	const blockers: StatutoryExportBlocker[] = [];
	if (ctx.companyBlocker) blockers.push(ctx.companyBlocker);
	if (ctx.runBlocker) blockers.push(ctx.runBlocker);
	for (const blocker of ctx.monthScopeBlockers) blockers.push(blocker);
	if (!ctx.companyBlocker && !ctx.runBlocker && ctx.inScope.length === 0) {
		blockers.push({
			code: 'no_in_scope_slips',
			message: `No finalized or paid Payroll Slips for ${ctx.query.company} in ${ctx.query.month} are in scope.`,
		});
	}
	for (const slip of ctx.inScope) {
		if (slip.invalidProvenanceMessage) {
			blockers.push({
				code: 'evidence_invalid',
				message: `Stored provenance for slip ${slip.row.slip_id} (${slip.row.employee_code}) cannot be verified: ${slip.invalidProvenanceMessage}`,
				employeeId: slip.row.employee_code ?? undefined,
				slipId: slip.row.slip_id,
				field: 'payroll_slip_provenance',
			});
		}
	}
	return blockers;
}

function makeEntry(
	format: StatutoryExportFormat,
	blockers: readonly StatutoryExportBlocker[],
	limits: readonly StatutoryExportLimit[],
	extra?: {
		filename?: string;
		rowCount?: number;
		totals?: ReadyTaxReturnReview['totals'];
	}
): StatutoryExportFormatReport {
	const isTds = format === 'tds-review-json' || format === 'tds-review-xlsx';
	return {
		format,
		kind: STATUTORY_EXPORT_KIND[format],
		officialFiling: false,
		status: blockers.length === 0 ? 'ready' : 'blocked',
		...extra,
		blockers,
		limits,
		...(isTds
			? { notGeneratedArtifacts: TAX_RETURN_REVIEW_NOT_GENERATED_ARTIFACTS }
			: {}),
	};
}

function slipBlocker(
	code: string,
	message: string,
	row: SlipRow,
	field?: string
): StatutoryExportBlocker {
	return {
		code,
		message,
		employeeId: row.employee_code ?? undefined,
		slipId: row.slip_id,
		...(field ? { field } : {}),
	};
}

function provenanceMissingBlocker(row: SlipRow): StatutoryExportBlocker {
	return slipBlocker(
		'provenance_missing',
		`Slip ${row.slip_id} (${row.employee_code}) has no saved calculation provenance; its statutory wages and flags are not recorded evidence.`,
		row,
		'payroll_slip_provenance'
	);
}

function csvFilters(ctx: ExportContext) {
	return {
		company: ctx.query.company,
		month: MONTH_NAMES[ctx.period.monthNumber - 1]!,
		year: String(ctx.period.year),
	};
}

function evaluateEcr(ctx: ExportContext): FormatEvaluation {
	const blockers = baseBlockers(ctx);
	const limits: StatutoryExportLimit[] = [
		{
			code: 'refund_of_advances_from_recorded_lines',
			message:
				'Refund of advances is summed from recorded deduction lines whose component name contains "refund"; when the complete recorded line set contains none, 0 is exported.',
		},
	];
	const evidenceRows: EpfEcrEvidence[] = [];

	for (const slip of ctx.inScope) {
		const row = slip.row;
		if (slip.invalidProvenanceMessage) continue;
		if (!slip.provenance) {
			blockers.push(provenanceMissingBlocker(row));
			continue;
		}
		const payload = slip.provenance.payload;
		const parts = statutoryParts(payload);
		const employee = parts?.employee;
		if (!parts || !employee) {
			blockers.push(
				slipBlocker(
					'provenance_missing',
					`Slip ${row.slip_id} (${row.employee_code}) has no saved statutory provenance (applicability flags, wage lines, or employment state).`,
					row,
					'statutoryProvenance'
				)
			);
			continue;
		}
		if (
			employee.epfApplicable === null ||
			employee.epfApplicable === undefined
		) {
			blockers.push(
				slipBlocker(
					'epf_applicability_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no EPF applicability for the ECR.`,
					row,
					'epfApplicable'
				)
			);
			continue;
		}
		// The register drops slips whose assignment is not EPF-applicable.
		if (!employee.epfApplicable) continue;

		const slipBlockersStart = blockers.length;
		if (
			employee.contributeOnActualPfWage === null ||
			employee.contributeOnActualPfWage === undefined
		) {
			blockers.push(
				slipBlocker(
					'contribute_on_actual_pf_wage_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no contribute-on-actual-PF-wage election for the ECR.`,
					row,
					'contributeOnActualPfWage'
				)
			);
		}
		const uan = textOrEmpty(row.uan);
		if (uan === '') {
			blockers.push(
				slipBlocker(
					'uan_missing',
					`Employee ${row.employee_code} (slip ${row.slip_id}) has no recorded UAN; the ECR cannot be generated for them.`,
					row,
					'uan'
				)
			);
		}
		const pfName = employeeDisplayName(row);
		if (pfName === '') {
			blockers.push(
				slipBlocker(
					'pf_name_missing',
					`Employee ${row.employee_code} (slip ${row.slip_id}) has no recorded name for the ECR member name.`,
					row,
					'pfName'
				)
			);
		}
		const derived = parts.derivedEarnings;
		let pfWage = '0';
		if (!derived) {
			blockers.push(
				slipBlocker(
					'evidence_invalid',
					`Slip ${row.slip_id} (${row.employee_code}) records no derived earning lines; the PF wage cannot be evidenced.`,
					row,
					'derivedEarnings'
				)
			);
		} else {
			if (!derived.some((line) => isPfWageComponent(line.name))) {
				blockers.push(
					slipBlocker(
						'wage_component_missing',
						`Slip ${row.slip_id} (${row.employee_code}) records no Basic, Dearness Allowance, or Retaining Allowance earning, so no PF wage can be computed.`,
						row,
						'derivedEarnings'
					)
				);
			} else {
				pfWage = computePfWage(toStatutoryEarnings(derived), 'amount').toFixed(
					2
				);
			}
		}
		const gross = amountText(row.gross);
		if (gross === null) {
			blockers.push(
				slipBlocker(
					'amount_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no gross wages.`,
					row,
					'gross'
				)
			);
		} else {
			const provenanceGross = amountText(payload.totals.grossPay);
			if (provenanceGross !== null && !amountsEqual(provenanceGross, gross)) {
				blockers.push(
					slipBlocker(
						'amount_mismatch',
						`Slip ${row.slip_id} (${row.employee_code}) provenance gross (${provenanceGross}) does not match the recorded slip gross (${gross}).`,
						row,
						'gross'
					)
				);
			}
		}
		const componentNames = parts.componentNames ?? {};
		const epfLine = deductionLineAmount(
			payload,
			componentNames,
			EPF_EMPLOYEE_COMPONENT
		);
		if (epfLine.state === 'duplicate') {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) records more than one ${EPF_EMPLOYEE_COMPONENT} deduction line.`,
					row,
					'pf_employee'
				)
			);
		}
		const pfColumn = amountText(row.pf_employee);
		if (
			epfLine.state === 'found' &&
			pfColumn !== null &&
			!amountsEqual(epfLine.amount, pfColumn)
		) {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) recorded ${EPF_EMPLOYEE_COMPONENT} line (${epfLine.amount}) does not match the slip pf_employee column (${pfColumn}).`,
					row,
					'pf_employee'
				)
			);
		}
		const employeeEpf =
			pfColumn ?? (epfLine.state === 'found' ? epfLine.amount : null);
		if (employeeEpf === null) {
			blockers.push(
				slipBlocker(
					'amount_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no employee EPF amount.`,
					row,
					'pf_employee'
				)
			);
		}
		const vpfLine = deductionLineAmount(payload, componentNames, VPF_COMPONENT);
		if (vpfLine.state === 'duplicate') {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) records more than one ${VPF_COMPONENT} deduction line.`,
					row,
					'voluntaryPf'
				)
			);
		}
		if (vpfLine.state === 'absent' && vpfElectionIsPositive(employee.vpf)) {
			blockers.push(
				slipBlocker(
					'vpf_amount_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records a voluntary PF election but no ${VPF_COMPONENT} deduction line.`,
					row,
					'voluntaryPf'
				)
			);
		}
		const lopDays = amountText(row.lop_days);
		if (lopDays === null) {
			blockers.push(
				slipBlocker(
					'amount_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no leave-without-pay days.`,
					row,
					'lop_days'
				)
			);
		}
		const absentDays = amountText(row.days_absent);
		if (absentDays === null) {
			blockers.push(
				slipBlocker(
					'amount_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no absent days.`,
					row,
					'days_absent'
				)
			);
		}
		if (
			parts.period &&
			parts.period.startDate.slice(0, 7) !== ctx.query.month
		) {
			blockers.push(
				slipBlocker(
					'period_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) provenance period starts ${parts.period.startDate}, outside ${ctx.query.month}.`,
					row,
					'period'
				)
			);
		}
		if (blockers.length > slipBlockersStart) continue;
		evidenceRows.push({
			employeeId: row.employee_code!,
			uan,
			pfName,
			grossWages: gross!,
			pfWage,
			employeeEpf: employeeEpf!,
			voluntaryPf: vpfLine.state === 'found' ? vpfLine.amount : '0',
			epfApplicable: true,
			contributeOnActualPfWage: employee.contributeOnActualPfWage!,
			periodStartDate: ctx.period.startDate,
			periodEndDate: ctx.period.endDate,
			dateOfJoining:
				storedDayText(row.joining_date) ?? storedDayText(row.hire_date),
			dateOfRelieving: storedDayText(row.exit_date),
			leaveWithoutPayDays: lopDays!,
			absentDays: absentDays!,
			paymentDays: payload.paymentDays,
			totalWorkingDays: payload.totalWorkingDays,
			refundOfAdvances: refundOfAdvancesAmount(payload, componentNames),
		});
	}

	let textFile: TextFile | undefined;
	if (blockers.length === 0) {
		if (evidenceRows.length === 0) {
			blockers.push({
				code: 'no_ecr_rows',
				message: `No in-scope slip for ${ctx.query.company} in ${ctx.query.month} is recorded EPF-applicable; an empty ECR would not be evidence.`,
			});
		} else {
			try {
				const file = buildEcrFile(evidenceRows, csvFilters(ctx));
				textFile = file;
			} catch (error) {
				blockers.push({
					code: 'file_build_failed',
					message: error instanceof Error ? error.message : 'ECR build failed.',
					field: 'ecr',
				});
			}
		}
	}

	return {
		entry: makeEntry('ecr', blockers, limits, {
			filename: textFile?.filename,
			rowCount: textFile?.rowCount,
		}),
		textFile,
	};
}

function evaluateEsic(ctx: ExportContext): FormatEvaluation {
	const blockers = baseBlockers(ctx);
	const limits: StatutoryExportLimit[] = [];
	const rows: EsicRegisterRow[] = [];

	for (const slip of ctx.inScope) {
		const row = slip.row;
		if (slip.invalidProvenanceMessage) continue;
		if (!slip.provenance) {
			blockers.push(provenanceMissingBlocker(row));
			continue;
		}
		const payload = slip.provenance.payload;
		const parts = statutoryParts(payload);
		const employee = parts?.employee;
		if (!parts || !employee) {
			blockers.push(
				slipBlocker(
					'provenance_missing',
					`Slip ${row.slip_id} (${row.employee_code}) has no saved statutory provenance (disability flag or wage lines).`,
					row,
					'statutoryProvenance'
				)
			);
			continue;
		}
		const slipBlockersStart = blockers.length;
		if (
			employee.isPersonWithDisability === null ||
			employee.isPersonWithDisability === undefined
		) {
			blockers.push(
				slipBlocker(
					'disability_flag_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no person-with-disability flag; ESI coverage cannot be judged.`,
					row,
					'isPersonWithDisability'
				)
			);
		}
		const derived = parts.derivedEarnings;
		if (!derived) {
			blockers.push(
				slipBlocker(
					'evidence_invalid',
					`Slip ${row.slip_id} (${row.employee_code}) records no derived earning lines; ESI wages cannot be evidenced.`,
					row,
					'derivedEarnings'
				)
			);
		} else {
			const hasPayableWage = derived.some(
				(line) =>
					!line.statistical &&
					!line.excludeFromTotal &&
					isPfWageComponent(line.name)
			);
			if (!hasPayableWage) {
				blockers.push(
					slipBlocker(
						'wage_component_missing',
						`Slip ${row.slip_id} (${row.employee_code}) records no payable Basic, Dearness Allowance, or Retaining Allowance earning, so no ESI wage can be computed.`,
						row,
						'derivedEarnings'
					)
				);
			}
		}
		const componentNames = parts.componentNames ?? {};
		const esiLine = deductionLineAmount(
			payload,
			componentNames,
			ESI_EMPLOYEE_COMPONENT
		);
		if (esiLine.state === 'duplicate') {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) records more than one ${ESI_EMPLOYEE_COMPONENT} deduction line.`,
					row,
					'esic_employee'
				)
			);
		}
		const esiColumn = amountText(row.esic_employee);
		if (
			esiLine.state === 'found' &&
			esiColumn !== null &&
			!amountsEqual(esiLine.amount, esiColumn)
		) {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) recorded ${ESI_EMPLOYEE_COMPONENT} line (${esiLine.amount}) does not match the slip esic_employee column (${esiColumn}).`,
					row,
					'esic_employee'
				)
			);
		}
		if (blockers.length > slipBlockersStart || !derived) continue;
		try {
			rows.push(
				buildEsicRegisterRow({
					employeeId: row.employee_code!,
					esicCardNo: row.esi_no,
					department: row.department,
					designation: row.designation ?? row.position,
					esiWages: esiWage(toStatutoryEarnings(derived), 'amount').toFixed(2),
					fullCycleEsiWages: esiWage(
						toStatutoryEarnings(derived),
						'defaultAmount'
					).toFixed(2),
					isPersonWithDisability: employee.isPersonWithDisability!,
				})
			);
		} catch (error) {
			blockers.push(
				slipBlocker(
					'evidence_invalid',
					`Slip ${row.slip_id} (${row.employee_code}): ${error instanceof Error ? error.message : 'ESIC evidence is invalid.'}`,
					row,
					'derivedEarnings'
				)
			);
		}
	}

	const blankCardCount = rows.filter((r) => r.esicCardNo.trim() === '').length;
	if (blankCardCount > 0) {
		limits.push({
			code: 'esic_number_blank_rows',
			message: `${blankCardCount} ESIC register row(s) have no recorded ESIC number; the register exports the blank as recorded instead of inventing one.`,
		});
	}

	let textFile: TextFile | undefined;
	if (blockers.length === 0) {
		if (rows.length === 0) {
			blockers.push({
				code: 'no_esic_rows',
				message: `No in-scope slips for ${ctx.query.company} in ${ctx.query.month} can form ESIC register rows.`,
			});
		} else {
			try {
				textFile = formatEsicRegisterCsv(rows, csvFilters(ctx));
			} catch (error) {
				blockers.push({
					code: 'file_build_failed',
					message:
						error instanceof Error
							? error.message
							: 'ESIC register build failed.',
					field: 'esic-register',
				});
			}
		}
	}

	return {
		entry: makeEntry('esic-register', blockers, limits, {
			filename: textFile?.filename,
			rowCount: textFile?.rowCount,
		}),
		textFile,
	};
}

function evaluateLwf(ctx: ExportContext): FormatEvaluation {
	const blockers = baseBlockers(ctx);
	const limits: StatutoryExportLimit[] = [];
	const rows: LwfRegisterRow[] = [];

	for (const slip of ctx.inScope) {
		const row = slip.row;
		if (slip.invalidProvenanceMessage) continue;
		if (!slip.provenance) {
			blockers.push(provenanceMissingBlocker(row));
			continue;
		}
		const payload = slip.provenance.payload;
		const parts = statutoryParts(payload);
		const employee = parts?.employee;
		if (!parts || !employee) {
			blockers.push(
				slipBlocker(
					'provenance_missing',
					`Slip ${row.slip_id} (${row.employee_code}) has no saved statutory provenance (employment state or LWF exemption).`,
					row,
					'statutoryProvenance'
				)
			);
			continue;
		}
		const slipBlockersStart = blockers.length;
		const workState = textOrEmpty(employee.employmentState);
		if (workState === '') {
			blockers.push(
				slipBlocker(
					'lwf_state_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no employment state; the employee's postal address state is never substituted as the LWF work state.`,
					row,
					'employmentState'
				)
			);
		}
		if (employee.lwfExempted === null || employee.lwfExempted === undefined) {
			blockers.push(
				slipBlocker(
					'lwf_exempted_missing',
					`Slip ${row.slip_id} (${row.employee_code}) records no LWF exemption flag.`,
					row,
					'lwfExempted'
				)
			);
		}
		if (blockers.length > slipBlockersStart) continue;
		let registerRow: LwfRegisterRow;
		try {
			registerRow = buildLwfRegisterRow({
				employeeId: row.employee_code!,
				department: row.department,
				designation: row.designation ?? row.position,
				workState,
				lwfExempted: employee.lwfExempted!,
				periodStartDate: ctx.period.startDate,
			});
		} catch (error) {
			blockers.push(
				slipBlocker(
					'evidence_invalid',
					`Slip ${row.slip_id} (${row.employee_code}): ${error instanceof Error ? error.message : 'LWF evidence is invalid.'}`,
					row,
					'employmentState'
				)
			);
			continue;
		}
		const componentNames = parts.componentNames ?? {};
		const lwfLine = deductionLineAmount(payload, componentNames, LWF_COMPONENT);
		if (lwfLine.state === 'duplicate') {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) records more than one ${LWF_COMPONENT} deduction line.`,
					row,
					'lwf'
				)
			);
			continue;
		}
		if (
			lwfLine.state === 'found' &&
			!amountsEqual(registerRow.employeeLwf.toFixed(2), lwfLine.amount)
		) {
			blockers.push(
				slipBlocker(
					'amount_mismatch',
					`Slip ${row.slip_id} (${row.employee_code}) recorded ${LWF_COMPONENT} line (${lwfLine.amount}) does not match the register employee LWF (${registerRow.employeeLwf.toFixed(2)}) for work state ${workState}.`,
					row,
					'lwf'
				)
			);
			continue;
		}
		rows.push(registerRow);
	}

	const noStateCount = rows.filter(
		(r) => r.deductionStatus === 'No LWF State'
	).length;
	if (noStateCount > 0) {
		limits.push({
			code: 'lwf_state_not_in_register_config',
			message: `${noStateCount} row(s) record an employment state outside the pinned LWF register configuration; they export as "No LWF State" with zero amounts.`,
		});
	}

	let textFile: TextFile | undefined;
	if (blockers.length === 0) {
		if (rows.length === 0) {
			blockers.push({
				code: 'no_lwf_rows',
				message: `No in-scope slips for ${ctx.query.company} in ${ctx.query.month} can form LWF register rows.`,
			});
		} else {
			try {
				textFile = formatLwfRegisterCsv(rows, csvFilters(ctx));
			} catch (error) {
				blockers.push({
					code: 'file_build_failed',
					message:
						error instanceof Error
							? error.message
							: 'LWF register build failed.',
					field: 'lwf-register',
				});
			}
		}
	}

	return {
		entry: makeEntry('lwf-register', blockers, limits, {
			filename: textFile?.filename,
			rowCount: textFile?.rowCount,
		}),
		textFile,
	};
}

function salaryAnnexureForQuarter(
	ctx: ExportContext
): readonly SalaryAnnexureEvidence[] {
	const byEmployee = new Map<string, { gross: Decimal; tax: Decimal }>();
	for (const row of ctx.fiscalYearSlips) {
		// Identity-missing slips are excluded at load with a named blocker.
		if (row.employee_code === null) continue;
		const employeeCode = row.employee_code;
		const existing = byEmployee.get(employeeCode) ?? {
			gross: R(0),
			tax: R(0),
		};
		const gross = amountText(row.gross);
		const tax = amountText(row.tds);
		if (gross !== null) existing.gross = existing.gross.add(R(gross));
		if (tax !== null) existing.tax = existing.tax.add(R(tax));
		byEmployee.set(employeeCode, existing);
	}
	return [...byEmployee].map(([payeeKey, sums]) => ({
		payeeKey,
		grossSalary: sums.gross.toFixed(2),
		totalTax: sums.tax.toFixed(2),
	}));
}

type TdsEvaluation = Readonly<{
	blockers: readonly StatutoryExportBlocker[];
	limits: readonly StatutoryExportLimit[];
	review: TaxReturnReviewResult;
}>;

function evaluateTds(
	ctx: ExportContext,
	reviewed?: ReviewedTaxReturnEvidence
): TdsEvaluation {
	const blockers: StatutoryExportBlocker[] = [
		...baseBlockers(ctx),
		...ctx.quarterRunBlockers,
		...ctx.quarterScopeBlockers,
	];
	const limits: StatutoryExportLimit[] = [
		{
			code: 'tds_deduction_date_from_slip_month',
			message:
				'No per-slip deduction date is stored; each deductee row uses the last day of its recorded slip month as the deduction date. Payment dates are the recorded slip payment_date values.',
		},
	];
	if (ctx.query.quarter === 'Q4') {
		limits.push({
			code: 'salary_annexure_from_recorded_fy_slips',
			message:
				'Q4 salary annexure figures are sums of recorded gross and TDS over the finalized, payable slips of the financial year; slips outside that scope contribute nothing.',
		});
	}

	if (!reviewed) {
		limits.push({
			code: 'tds_challans_not_recorded',
			message:
				'Accent stores no TDS challan records, deductor TAN, or responsible-person evidence, and no placeholder is substituted. Submit reviewed evidence by POST to build the offline review; deduction rows still come only from recorded slips.',
		});
		blockers.push({
			code: 'tds_reviewed_evidence_required',
			message:
				'The offline tax review needs reviewed deductor, TAN, responsible-person, challan, and earlier-return utilisation evidence supplied by POST /api/payroll/statutory-export. GET never invents those inputs; deduction rows are read from recorded slips only.',
			field: 'evidence',
		});
		return {
			blockers,
			limits,
			review: { kind: 'blocked', workbookName: null, blockers: [] },
		};
	}

	// Link each recorded slip to its challan by salary month (earliest
	// challan in the month wins; a sole quarter challan is the fallback),
	// mirroring upstream `data_assembly.populate_deductees`. Unlinked
	// rows keep `challan: null` for the builder to block on.
	const challanById = new Map(
		reviewed.challans.map((challan) => [
			`${challan.challanSerialNo}/${challan.bsrCode}`,
			challan,
		])
	);
	const assignedLines = assignChallansToRecordedLines(
		ctx.quarterSlips.map((row) => ({ month: slipMonthKey(row) ?? '', row })),
		reviewed.challans.map((challan) => ({
			id: `${challan.challanSerialNo}/${challan.bsrCode}`,
			challanDate: challan.challanDate,
		}))
	);
	const deductees: RecordedDeductionLine[] = assignedLines.map(
		({ row, challanId }) => {
			const monthKey = slipMonthKey(row);
			const challan = challanId ? challanById.get(challanId) : undefined;
			return {
				employeeId: row.employee_code,
				employeeName: employeeDisplayName(row),
				pan: textOrEmpty(row.pan),
				amountPaid: amountText(row.gross) ?? '',
				taxDeducted: amountText(row.tds) ?? '',
				dateOfPayment: storedDayText(row.payment_date) ?? '',
				dateOfDeduction: monthKey === null ? '' : monthPeriod(monthKey).endDate,
				challan: challan
					? {
							challanSerialNo: challan.challanSerialNo,
							bsrCode: challan.bsrCode,
						}
					: null,
			};
		}
	);

	const review = buildTaxReturnReviewWorkbook({
		financialYear: ctx.fiscalYear,
		quarter: ctx.query.quarter,
		deductor: reviewed.deductor,
		responsiblePerson: reviewed.responsiblePerson,
		deductees,
		challans: reviewed.challans,
		salaryAnnexure:
			ctx.query.quarter === 'Q4' ? salaryAnnexureForQuarter(ctx) : undefined,
	});

	if (review.kind === 'blocked') {
		for (const blocker of review.blockers) {
			blockers.push({
				code: blocker.code,
				message: blocker.message,
				...(blocker.field ? { field: blocker.field } : {}),
			});
		}
	}

	return { blockers, limits, review };
}

function tdsEntry(
	ctx: ExportContext,
	format: StatutoryExportFormat,
	tds: TdsEvaluation
): FormatEvaluation {
	const review = tds.review;
	const ready = review.kind === 'ready' && tds.blockers.length === 0;
	const extra: {
		filename?: string;
		rowCount?: number;
		totals?: ReadyTaxReturnReview['totals'];
	} = {};
	if (review.kind === 'ready') {
		extra.filename =
			format === 'tds-review-json'
				? `${review.fileStem}-sheet.json`
				: `${review.fileStem}.xlsx`;
		extra.rowCount = review.totals.deducteeRows;
		extra.totals = review.totals;
	}
	return {
		entry: {
			...makeEntry(format, tds.blockers, tds.limits, extra),
			status: ready ? 'ready' : 'blocked',
		},
		tdsReview: review.kind === 'ready' ? review : undefined,
	};
}

// ── Report assembly ─────────────────────────────────────────────────────

type AllEvaluations = Readonly<{
	entries: readonly StatutoryExportFormatReport[];
	byFormat: Readonly<Record<StatutoryExportFormat, FormatEvaluation>>;
	globalLimits: readonly StatutoryExportLimit[];
}>;

function evaluateAll(
	ctx: ExportContext,
	reviewed?: ReviewedTaxReturnEvidence
): AllEvaluations {
	const ecr = evaluateEcr(ctx);
	const esic = evaluateEsic(ctx);
	const lwf = evaluateLwf(ctx);
	const tds = evaluateTds(ctx, reviewed);
	const tdsJson = tdsEntry(ctx, 'tds-review-json', tds);
	const tdsXlsx = tdsEntry(ctx, 'tds-review-xlsx', tds);

	const globalLimits: StatutoryExportLimit[] = [];
	if (ctx.inScope.length > 0) {
		globalLimits.push({
			code: 'identity_fields_at_export_time',
			message:
				'UAN, ESIC number, PAN, names, department/designation, and employment dates are read from the current employee record at export time; saved provenance freezes no identity fields except the reviewed companyKey, which is proven per slip. SQL selection admits frozen-key matches (including transferred employees) and legacy no-key rows only when the current employee company matches; known other-company rows are never admitted. The ECR member name is the recorded employee name, not verified against PF/UAN records.',
		});
		globalLimits.push({
			code: 'wage_heads_by_recorded_component_name',
			message:
				'PF/ESI wages sum recorded provenance earning lines whose recorded component name matches Basic, Dearness Allowance, or Retaining Allowance. The additional-salary flag is not stored in provenance, so wage heads match by recorded name only.',
		});
	}
	const unpaidExcluded = ctx.excludedSlips.filter(
		(s) => s.reason === 'payment_status_not_finalized'
	).length;
	if (unpaidExcluded > 0) {
		globalLimits.push({
			code: 'scope_excludes_unpaid_slips',
			message: `${unpaidExcluded} slip(s) for ${ctx.query.company} in ${ctx.query.month} have payment status other than paid/processed and are excluded from every format; they are named in scope.excludedSlips.`,
		});
	}

	return {
		entries: [ecr.entry, esic.entry, lwf.entry, tdsJson.entry, tdsXlsx.entry],
		byFormat: {
			ecr,
			'esic-register': esic,
			'lwf-register': lwf,
			'tds-review-json': tdsJson,
			'tds-review-xlsx': tdsXlsx,
		},
		globalLimits,
	};
}

function reportFrom(
	ctx: ExportContext,
	evaluations: AllEvaluations
): StatutoryExportReport {
	return {
		month: ctx.query.month,
		company: ctx.query.company,
		period: {
			startDate: ctx.period.startDate,
			endDate: ctx.period.endDate,
		},
		run: ctx.runStatus === null ? null : { status: ctx.runStatus },
		scope: {
			inScopeSlipCount: ctx.inScope.length,
			excludedSlips: ctx.excludedSlips,
		},
		formats: evaluations.entries,
		limits: evaluations.globalLimits,
	};
}

/**
 * Loads the operator-review report for one month/company: per-format
 * readiness, named blockers, exact limits, and scope exclusions. Always
 * resolves for a validated query; blocked formats carry their blockers
 * instead of throwing.
 */
export async function loadStatutoryExportReport(
	connection: PoolConnection,
	query: StatutoryExportQuery
): Promise<StatutoryExportReport> {
	const ctx = await loadContext(connection, query);
	return reportFrom(ctx, evaluateAll(ctx));
}

/**
 * Builds one named format's file from saved evidence, or returns the
 * named blockers preventing it. `query.format` must be set.
 */
export async function buildStatutoryExportFile(
	connection: PoolConnection,
	query: StatutoryExportQuery,
	reviewed?: ReviewedTaxReturnEvidence
): Promise<StatutoryExportFileResult> {
	const format = query.format;
	if (format === null) {
		throw new StatutoryExportError(
			400,
			'invalid_format',
			'Query parameter format is required to download a file.'
		);
	}
	const ctx = await loadContext(connection, query);
	const evaluations = evaluateAll(ctx, reviewed);
	const report = reportFrom(ctx, evaluations);
	const evaluation = evaluations.byFormat[format];

	if (evaluation.entry.status !== 'ready') {
		return {
			kind: 'blocked',
			format,
			blockers: evaluation.entry.blockers,
			report,
		};
	}

	if (format === 'tds-review-json' || format === 'tds-review-xlsx') {
		const review = evaluation.tdsReview;
		if (!review) {
			return {
				kind: 'blocked',
				format,
				blockers: [
					{
						code: 'file_build_failed',
						message: 'The tax-return review workbook could not be built.',
						field: format,
					},
				],
				report,
			};
		}
		if (format === 'tds-review-json') {
			const serialized = serializeTaxReturnReviewWorkbookJson(review);
			return {
				kind: 'ready',
				format,
				filename: serialized.filename,
				contentType: STATUTORY_EXPORT_CONTENT_TYPES[format],
				body: serialized.content,
				rowCount: review.totals.deducteeRows,
			};
		}
		const serialized = await serializeTaxReturnReviewWorkbookXlsx(review);
		// Precise BodyInit byte view over the builder's ArrayBuffer-backed
		// bytes when available (no copy); copies only for exotic buffers.
		const content = serialized.content;
		const body =
			content.buffer instanceof ArrayBuffer
				? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
				: new Uint8Array(content);
		return {
			kind: 'ready',
			format,
			filename: serialized.filename,
			contentType: STATUTORY_EXPORT_CONTENT_TYPES[format],
			body,
			rowCount: review.totals.deducteeRows,
		};
	}

	const textFile = evaluation.textFile;
	if (!textFile) {
		return {
			kind: 'blocked',
			format,
			blockers: [
				{
					code: 'file_build_failed',
					message:
						'The statutory file could not be built from the recorded evidence.',
					field: format,
				},
			],
			report,
		};
	}
	return {
		kind: 'ready',
		format,
		filename: textFile.filename,
		contentType: STATUTORY_EXPORT_CONTENT_TYPES[format],
		body: textFile.content,
		rowCount: textFile.rowCount,
	};
}

/**
 * Builds an offline tax-review file from recorded slips plus the
 * operator's reviewed (never persisted) deductor/challan evidence.
 * Applies only to the `tds-review-*` formats; the resulting workbook is
 * a review draft, never an official filing.
 */
export async function buildReviewedTaxReturnExportFile(
	connection: PoolConnection,
	query: StatutoryExportQuery,
	evidence: ReviewedTaxReturnEvidence
): Promise<StatutoryExportFileResult> {
	if (
		query.format !== 'tds-review-json' &&
		query.format !== 'tds-review-xlsx'
	) {
		throw new StatutoryExportError(
			400,
			'invalid_format',
			'Reviewed evidence applies only to the tds-review formats; use GET for the report and register/ECR downloads.'
		);
	}
	return buildStatutoryExportFile(connection, query, evidence);
}
