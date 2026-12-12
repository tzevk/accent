import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import { payrollAgreementSource } from '@/lib/payroll-agreement';
import { add, R, sub } from '@/lib/money';
import { recordSalaryAgreementUse } from '@/lib/salary-profile-store';
import type { PayrollSettingsEvidence } from './calculation-inputs';
import { roundPayrollAmount } from './component-calculation';
import type { StatutoryPayrollProvenance } from './statutory-pipeline';

/**
 * Durable provenance for newly calculated Payroll Slips (#501, ADR-0040,
 * ADR-0009, ADR-0036).
 *
 * One versioned row per new slip records the Frappe component amounts, the
 * calculator/baseline/settings evidence that priced them, the Payroll
 * Agreement id and version, and the submitted Timesheet id and revision
 * behind hourly pay. The row is append-only evidence: recording the same
 * slip twice rejects instead of overwriting, and no historical slip is
 * backfilled. Historical Payroll Slips without a row read back as `null`;
 * their stored legacy columns stay the snapshot (ADR-0009) and no reader
 * here re-prices them.
 *
 * The caller owns the transaction. `recordPayrollSlipProvenance` never begins,
 * commits, releases, or writes `payroll_slips`: the app adapter inserts the
 * slip and calls this on the same connection, so a failure rolls the slip,
 * this row, and the durable-use row back together. The adapter must write
 * the slip's `total_earnings`, `total_deductions`, `net_pay`, and
 * `total_employer_contributions` columns from the same calculated totals;
 * a mismatch rejects here rather than silently overwriting legacy columns.
 *
 * Durability: `payroll_slip_provenance` deliberately has no foreign key to
 * `payroll_slips`, so hard-deleting a draft slip cannot erase this evidence
 * (the same retention rule as deleted-entry payloads). Recording also writes
 * the existing `employee_salary_payroll_use` ledger identity
 * (`payroll_agreements` source, `payroll_generation` evidence) when absent,
 * so reviewing that agreement range stays blocked after generation. The
 * ledger write goes through `recordSalaryAgreementUse` on this same
 * connection: the Employee row lock above is already held, and a newly
 * created use row advances the legacy salary timeline version exactly once
 * in the caller's transaction (a duplicate use row advances nothing), so a
 * stale legacy editor can never write over a month payroll already used.
 *
 * No route calls this yet. Preview/draft wiring is a later slice.
 */

export const PAYROLL_SLIP_PROVENANCE_VERSION = 1;

/** Pinned Frappe reference revisions from scripts/payroll/reference/README.md. */
export const FRAPPE_PAYROLL_BASELINE_REVISIONS = {
	frappe: '8b19f8c8e334b48e14ecee7231a1a98774c2ebd5',
	erpnext: 'd770a3a62e21113b61c0c9fb932ad5ee236b74ef',
	hrms: '1b2d7e034e0de8e30a9e513541d7741710587ad5',
	indiaPayroll: 'a9918501260e01e35138ae2d9af873b136ddc62e',
} as const;

export type FrappePayrollBaselineRevisions =
	typeof FRAPPE_PAYROLL_BASELINE_REVISIONS;

export type PayrollSlipProvenanceErrorCode =
	| 'invalid_input'
	| 'unsupported_amount'
	| 'amounts_mismatch'
	| 'unsupported_baseline'
	| 'unsupported_version'
	| 'employee_not_found'
	| 'slip_not_found'
	| 'slip_mismatch'
	| 'duplicate_provenance'
	| 'stored_provenance_invalid';

export class PayrollSlipProvenanceError extends Error {
	readonly code: PayrollSlipProvenanceErrorCode;

	constructor(code: PayrollSlipProvenanceErrorCode, message: string) {
		super(message);
		this.name = 'PayrollSlipProvenanceError';
		this.code = code;
	}
}

export type PayrollSlipProvenanceLineInput = Readonly<{
	code: string;
	amount: string;
	defaultAmount: string;
	excludeFromTotal: boolean;
	precision: number;
}>;

export type PayrollSlipProvenanceStatisticalLineInput = Readonly<{
	code: string;
	amount: string;
}>;

export type SubmittedTimesheetEvidenceInput =
	| Readonly<{
			state: 'submitted';
			submissionId: string;
			revision: string;
			payableHours: string;
	  }>
	| Readonly<{ state: 'missing' | 'unavailable' }>;

export type RecordPayrollSlipProvenanceInput = Readonly<{
	/** `payroll_slips.id` of the slip already inserted in this transaction. */
	slipId: number;
	employeeId: number;
	/** Payroll month as `YYYY-MM`; the slip row stores `YYYY-MM-01`. */
	month: string;
	/**
	 * Exact reviewed company key from the true preview selection. Frozen
	 * into every new payload so later reconciliation and statutory exports
	 * compare this identity instead of the Employee's current company.
	 */
	companyKey: string;
	recordedBy?: number | null;
	calculator: Readonly<{
		calculatorId: string;
		calculatorVersion: number;
		baseline: FrappePayrollBaselineRevisions;
	}>;
	settings: PayrollSettingsEvidence;
	paymentDays: string;
	totalWorkingDays: string;
	payBasis: 'monthly' | 'hourly';
	agreement: Readonly<{ agreementId: number; agreementVersion: number }>;
	submittedTimesheet: SubmittedTimesheetEvidenceInput;
	components: Readonly<{
		earnings: readonly PayrollSlipProvenanceLineInput[];
		deductions: readonly PayrollSlipProvenanceLineInput[];
		employerContributions: readonly PayrollSlipProvenanceLineInput[];
		statistical?: readonly PayrollSlipProvenanceStatisticalLineInput[];
	}>;
	totals: Readonly<{
		grossPay: string;
		totalDeductions: string;
		netPay: string;
		roundedNetPay: string;
		employerContributionTotal: string;
		periodCtc: string;
	}>;
	/**
	 * Optional frozen provenance from `calculatePayrollWithIndiaStatutory`.
	 * Stored as plain JSON evidence; omitted for a structure-only calculation.
	 */
	statutoryProvenance?: StatutoryPayrollProvenance;
}>;

type StoredLine = Readonly<{
	code: string;
	amount: string;
	defaultAmount: string;
	excludeFromTotal: boolean;
	precision: number;
}>;

type StoredTimesheet = Readonly<{
	state: 'submitted' | 'missing' | 'unavailable';
	submissionId: string | null;
	revision: string | null;
	payableHours: string | null;
}>;

export type PayrollSlipProvenancePayload = Readonly<{
	schemaVersion: typeof PAYROLL_SLIP_PROVENANCE_VERSION;
	month: string;
	/** Frozen at recording; absent only on pre-field version 1 payloads. */
	companyKey?: string;
	calculator: Readonly<{
		calculatorId: string;
		calculatorVersion: number;
		baseline: Readonly<{
			frappe: string;
			erpnext: string;
			hrms: string;
			indiaPayroll: string;
		}>;
	}>;
	settings: PayrollSettingsEvidence;
	paymentDays: string;
	totalWorkingDays: string;
	payBasis: 'monthly' | 'hourly';
	agreement: Readonly<{ agreementId: number; agreementVersion: number }>;
	submittedTimesheet: StoredTimesheet;
	components: Readonly<{
		earnings: readonly StoredLine[];
		deductions: readonly StoredLine[];
		employerContributions: readonly StoredLine[];
		statistical: readonly Readonly<{ code: string; amount: string }>[];
	}>;
	totals: Readonly<{
		grossPay: string;
		totalDeductions: string;
		netPay: string;
		roundedNetPay: string;
		employerContributionTotal: string;
		periodCtc: string;
	}>;
	/** Slip legacy totals validated at recording time; set by the recorder. */
	legacyTotals?: Readonly<{
		totalEarnings: string;
		totalDeductions: string;
		netPay: string;
		totalEmployerContributions: string;
	}>;
	statutoryProvenance?: Readonly<Record<string, unknown>>;
}>;

export type StoredPayrollSlipProvenance = Readonly<{
	id: number;
	slipId: number;
	employeeId: number;
	/** Slip month date, `YYYY-MM-01`. */
	month: string;
	provenanceVersion: number;
	calculator: PayrollSlipProvenancePayload['calculator'];
	agreement: PayrollSlipProvenancePayload['agreement'];
	submittedTimesheet: StoredTimesheet;
	recordedBy: number | null;
	createdAt: string | null;
	payload: PayrollSlipProvenancePayload;
}>;

const CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
]);
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const MONTH_PATTERN = /^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/;
const CALCULATOR_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BASELINE_REVISION_PATTERN = /^[a-f0-9]{40}$/;
// Submission ids are the stored Timesheet submission row ids (decimal
// strings on the combined #486+#501 table); UUIDs from pre-combination
// provenance rows stay readable.
const UUID_PATTERN =
	/^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const PAYABLE_HOURS_PATTERN = /^\d{1,7}\.\d{9}$/;

function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}

function fail(code: PayrollSlipProvenanceErrorCode, message: string): never {
	throw new PayrollSlipProvenanceError(code, message);
}

function positiveInteger(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value > 0
		? value
		: null;
}

function parseDecimal(
	value: unknown,
	label: string,
	code: PayrollSlipProvenanceErrorCode
) {
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
		fail(code, `${label} must be a decimal string.`);
	}
	try {
		return R(value);
	} catch {
		return fail(code, `${label} must be a decimal string.`);
	}
}

function normalizeLine(
	line: PayrollSlipProvenanceLineInput,
	seen: Set<string>
): StoredLine {
	if (typeof line?.code !== 'string' || !CODE_PATTERN.test(line.code)) {
		fail(
			'unsupported_amount',
			`Component code "${String(line?.code)}" is not a valid component code.`
		);
	}
	if (RESERVED_CODES.has(line.code)) {
		fail(
			'unsupported_amount',
			`Component code ${line.code} is reserved and cannot be stored.`
		);
	}
	if (seen.has(line.code)) {
		fail(
			'unsupported_amount',
			`Component code ${line.code} appears more than once.`
		);
	}
	seen.add(line.code);
	if (
		!Number.isInteger(line.precision) ||
		line.precision < 0 ||
		line.precision > 6
	) {
		fail(
			'unsupported_amount',
			`Component ${line.code} precision must be an integer between 0 and 6.`
		);
	}
	if (typeof line.excludeFromTotal !== 'boolean') {
		fail(
			'unsupported_amount',
			`Component ${line.code} must record excludeFromTotal explicitly.`
		);
	}
	const amount = parseDecimal(
		line.amount,
		`Component ${line.code} amount`,
		'unsupported_amount'
	);
	const defaultAmount = parseDecimal(
		line.defaultAmount,
		`Component ${line.code} default amount`,
		'unsupported_amount'
	);
	const roundedAmount = amount.toDecimalPlaces(line.precision);
	const roundedDefault = defaultAmount.toDecimalPlaces(line.precision);
	if (!amount.eq(roundedAmount) || !defaultAmount.eq(roundedDefault)) {
		fail(
			'unsupported_amount',
			`Component ${line.code} amounts carry more precision than precision ${line.precision} allows.`
		);
	}
	return {
		code: line.code,
		amount: amount.toFixed(line.precision),
		defaultAmount: defaultAmount.toFixed(line.precision),
		excludeFromTotal: line.excludeFromTotal,
		precision: line.precision,
	};
}

function validateSettings(
	settings: PayrollSettingsEvidence
): PayrollSettingsEvidence {
	if (!settings || typeof settings !== 'object') {
		fail('invalid_input', 'Payroll settings evidence is required.');
	}
	if (
		settings.payrollBasedOn !== 'Leave' &&
		settings.payrollBasedOn !== 'Attendance'
	) {
		fail('invalid_input', 'Payroll settings payrollBasedOn is invalid.');
	}
	for (const field of [
		'includeHolidaysInTotalWorkingDays',
		'considerMarkedAttendanceOnHolidays',
	] as const) {
		if (typeof settings[field] !== 'boolean') {
			fail('invalid_input', `Payroll settings ${field} must be recorded.`);
		}
	}
	if (
		settings.considerUnmarkedAttendanceAs !== 'Present' &&
		settings.considerUnmarkedAttendanceAs !== 'Absent'
	) {
		fail(
			'invalid_input',
			'Payroll settings considerUnmarkedAttendanceAs is invalid.'
		);
	}
	const fraction = parseDecimal(
		settings.dailyWagesFractionForHalfDay,
		'Payroll settings dailyWagesFractionForHalfDay',
		'invalid_input'
	);
	if (fraction.lt(0) || fraction.gt(1)) {
		fail(
			'invalid_input',
			'Payroll settings dailyWagesFractionForHalfDay must be between 0 and 1.'
		);
	}
	if (
		settings.rounding !== 'bankers-legacy' &&
		settings.rounding !== 'bankers' &&
		settings.rounding !== 'commercial'
	) {
		fail('invalid_input', 'Payroll settings rounding is invalid.');
	}
	return { ...settings };
}

function normalizeTimesheet(
	input: SubmittedTimesheetEvidenceInput,
	payBasis: 'monthly' | 'hourly'
): StoredTimesheet {
	if (!input || typeof input !== 'object') {
		fail('invalid_input', 'Submitted Timesheet evidence is required.');
	}
	if (input.state === 'missing' || input.state === 'unavailable') {
		if (payBasis === 'hourly') {
			fail(
				'invalid_input',
				'Hourly pay provenance requires a submitted Timesheet; missing or unavailable evidence cannot be stored as submitted.'
			);
		}
		return {
			state: input.state,
			submissionId: null,
			revision: null,
			payableHours: null,
		};
	}
	if (input.state !== 'submitted') {
		fail('invalid_input', 'Submitted Timesheet state is invalid.');
	}
	if (
		typeof input.submissionId !== 'string' ||
		!UUID_PATTERN.test(input.submissionId)
	) {
		fail('invalid_input', 'Submitted Timesheet id is invalid.');
	}
	if (
		typeof input.revision !== 'string' ||
		!REVISION_PATTERN.test(input.revision)
	) {
		fail('invalid_input', 'Submitted Timesheet revision is invalid.');
	}
	if (
		typeof input.payableHours !== 'string' ||
		!PAYABLE_HOURS_PATTERN.test(input.payableHours)
	) {
		fail(
			'invalid_input',
			'Submitted Payable Hours must be recorded at 9 decimal places.'
		);
	}
	return {
		state: 'submitted',
		submissionId: input.submissionId,
		revision: input.revision,
		payableHours: input.payableHours,
	};
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
	let text: string | undefined;
	try {
		text = JSON.stringify(value);
	} catch {
		text = undefined;
	}
	if (text === undefined) {
		fail('invalid_input', `${label} must be plain JSON evidence.`);
	}
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		fail('invalid_input', `${label} must be a plain JSON object.`);
	}
	return parsed as Record<string, unknown>;
}

/**
 * Pure validation and normalization into the stored version 1 payload. Throws
 * a named `PayrollSlipProvenanceError` instead of storing mismatched or
 * unsupported amounts. Totals are recomputed from the component lines; the
 * rounded net is recomputed with the recorded rounding method.
 */
export function buildPayrollSlipProvenancePayload(
	input: RecordPayrollSlipProvenanceInput
): PayrollSlipProvenancePayload {
	if (!input || typeof input !== 'object') {
		fail('invalid_input', 'Payroll Slip provenance input is required.');
	}
	if (positiveInteger(input.slipId) === null) {
		fail('invalid_input', 'Slip id must be a positive integer.');
	}
	if (positiveInteger(input.employeeId) === null) {
		fail('invalid_input', 'Employee id must be a positive integer.');
	}
	if (
		input.recordedBy !== undefined &&
		input.recordedBy !== null &&
		positiveInteger(input.recordedBy) === null
	) {
		fail('invalid_input', 'Recorded-by id must be a positive integer.');
	}
	if (typeof input.month !== 'string' || !MONTH_PATTERN.test(input.month)) {
		fail('invalid_input', 'Payroll month must be YYYY-MM.');
	}
	if (typeof input.companyKey !== 'string' || input.companyKey.trim() === '') {
		fail(
			'invalid_input',
			'Company key from the preview selection is required and must not be blank.'
		);
	}
	if (input.payBasis !== 'monthly' && input.payBasis !== 'hourly') {
		fail('invalid_input', 'Pay basis must be monthly or hourly.');
	}

	const calculator = input.calculator;
	if (!calculator || typeof calculator !== 'object') {
		fail('invalid_input', 'Calculator evidence is required.');
	}
	if (
		typeof calculator.calculatorId !== 'string' ||
		!CALCULATOR_ID_PATTERN.test(calculator.calculatorId)
	) {
		fail('invalid_input', 'Calculator id is invalid.');
	}
	if (calculator.calculatorVersion !== PAYROLL_SLIP_PROVENANCE_VERSION) {
		fail(
			'unsupported_version',
			`Calculator version ${String(calculator.calculatorVersion)} is not supported by provenance version ${PAYROLL_SLIP_PROVENANCE_VERSION}.`
		);
	}
	const baseline = calculator.baseline;
	if (!baseline || typeof baseline !== 'object') {
		fail('unsupported_baseline', 'Calculator baseline revisions are required.');
	}
	for (const key of ['frappe', 'erpnext', 'hrms', 'indiaPayroll'] as const) {
		const revision = baseline[key];
		if (
			typeof revision !== 'string' ||
			!BASELINE_REVISION_PATTERN.test(revision) ||
			revision !== FRAPPE_PAYROLL_BASELINE_REVISIONS[key]
		) {
			fail(
				'unsupported_baseline',
				`Calculator baseline ${key} revision is not the pinned #501 baseline.`
			);
		}
	}

	const settings = validateSettings(input.settings);

	const paymentDays = parseDecimal(
		input.paymentDays,
		'Payment days',
		'invalid_input'
	);
	const totalWorkingDays = parseDecimal(
		input.totalWorkingDays,
		'Total working days',
		'invalid_input'
	);
	if (
		paymentDays.lt(0) ||
		totalWorkingDays.lt(0) ||
		paymentDays.gt(totalWorkingDays)
	) {
		fail(
			'invalid_input',
			'Payment days must be between zero and total working days.'
		);
	}

	const agreementId = positiveInteger(input.agreement?.agreementId);
	const agreementVersion = positiveInteger(input.agreement?.agreementVersion);
	if (agreementId === null || agreementVersion === null) {
		fail(
			'invalid_input',
			'Payroll Agreement id and version must be positive integers.'
		);
	}

	const submittedTimesheet = normalizeTimesheet(
		input.submittedTimesheet,
		input.payBasis
	);

	const components = input.components;
	if (!components || typeof components !== 'object') {
		fail('invalid_input', 'Component amounts are required.');
	}
	for (const section of [
		'earnings',
		'deductions',
		'employerContributions',
	] as const) {
		if (!Array.isArray(components[section])) {
			fail('invalid_input', `Component section ${section} must be an array.`);
		}
	}
	const seen = new Set<string>();
	const earnings = components.earnings.map((line) => normalizeLine(line, seen));
	const deductions = components.deductions.map((line) =>
		normalizeLine(line, seen)
	);
	const employerContributions = components.employerContributions.map((line) =>
		normalizeLine(line, seen)
	);
	const statistical = (components.statistical ?? []).map((line) => {
		if (typeof line?.code !== 'string' || !CODE_PATTERN.test(line.code)) {
			fail(
				'unsupported_amount',
				`Statistical component code "${String(line?.code)}" is invalid.`
			);
		}
		if (RESERVED_CODES.has(line.code) || seen.has(line.code)) {
			fail(
				'unsupported_amount',
				`Statistical component code ${line.code} is reserved or duplicated.`
			);
		}
		seen.add(line.code);
		return {
			code: line.code,
			amount: parseDecimal(
				line.amount,
				`Statistical component ${line.code} amount`,
				'unsupported_amount'
			).toFixed(),
		};
	});

	const totalsInput = input.totals;
	if (!totalsInput || typeof totalsInput !== 'object') {
		fail('invalid_input', 'Calculated totals are required.');
	}
	const grossPay = parseDecimal(
		totalsInput.grossPay,
		'Gross pay',
		'invalid_input'
	);
	const totalDeductions = parseDecimal(
		totalsInput.totalDeductions,
		'Total deductions',
		'invalid_input'
	);
	const netPay = parseDecimal(totalsInput.netPay, 'Net pay', 'invalid_input');
	const roundedNetPay = parseDecimal(
		totalsInput.roundedNetPay,
		'Rounded net pay',
		'invalid_input'
	);
	const employerContributionTotal = parseDecimal(
		totalsInput.employerContributionTotal,
		'Employer contribution total',
		'invalid_input'
	);
	const periodCtc = parseDecimal(
		totalsInput.periodCtc,
		'Period CTC',
		'invalid_input'
	);

	const expectedGross = add(
		...earnings
			.filter((line) => !line.excludeFromTotal)
			.map((line) => R(line.amount))
	);
	const expectedDeductions = add(
		...deductions
			.filter((line) => !line.excludeFromTotal)
			.map((line) => R(line.amount))
	);
	const expectedNet = sub(expectedGross, expectedDeductions);
	const expectedEmployerTotal = add(
		...employerContributions.map((line) => R(line.amount))
	);
	const expectedPeriodCtc = add(
		...earnings.map((line) => R(line.amount)),
		expectedEmployerTotal
	);
	const expectedRoundedNet = roundPayrollAmount(netPay, 0, settings.rounding);
	if (
		!grossPay.eq(expectedGross) ||
		!totalDeductions.eq(expectedDeductions) ||
		!netPay.eq(expectedNet) ||
		!employerContributionTotal.eq(expectedEmployerTotal) ||
		!periodCtc.eq(expectedPeriodCtc) ||
		!roundedNetPay.eq(expectedRoundedNet)
	) {
		fail(
			'amounts_mismatch',
			'Calculated totals do not add up from the component amounts under the recorded rounding.'
		);
	}

	const payload: PayrollSlipProvenancePayload = {
		schemaVersion: PAYROLL_SLIP_PROVENANCE_VERSION,
		month: input.month,
		companyKey: input.companyKey,
		calculator: {
			calculatorId: calculator.calculatorId,
			calculatorVersion: calculator.calculatorVersion,
			baseline: { ...baseline },
		},
		settings,
		paymentDays: paymentDays.toFixed(),
		totalWorkingDays: totalWorkingDays.toFixed(),
		payBasis: input.payBasis,
		agreement: { agreementId, agreementVersion },
		submittedTimesheet,
		components: { earnings, deductions, employerContributions, statistical },
		totals: {
			grossPay: grossPay.toFixed(),
			totalDeductions: totalDeductions.toFixed(),
			netPay: netPay.toFixed(),
			roundedNetPay: roundedNetPay.toFixed(),
			employerContributionTotal: employerContributionTotal.toFixed(),
			periodCtc: periodCtc.toFixed(),
		},
		...(input.statutoryProvenance === undefined
			? {}
			: {
					statutoryProvenance: plainRecord(
						input.statutoryProvenance,
						'Statutory provenance'
					),
				}),
	};
	return payload;
}

// ── Stored row decoding ───────────────────────────────────────────────

const storedDate = z.union([z.string(), z.date()]);
const decimalCell = z.union([z.string(), z.number()]);
const idRowsSchema = z.array(z.object({ id: z.number().int().positive() }));
const slipRowSchema = z.object({
	id: z.number().int().positive(),
	employee_id: z.number().int().positive(),
	month: storedDate,
	total_earnings: decimalCell,
	total_deductions: decimalCell,
	net_pay: decimalCell,
	total_employer_contributions: decimalCell,
});
const storedRowSchema = z.object({
	id: z.number().int().positive(),
	slip_id: z.number().int().positive(),
	employee_id: z.number().int().positive(),
	month: storedDate,
	provenance_version: z.number().int().positive(),
	calculator_id: z.string(),
	calculator_version: z.number().int().positive(),
	agreement_id: z.number().int().positive(),
	agreement_version: z.number().int().positive(),
	timesheet_submission_id: z.string().nullable(),
	timesheet_revision: z.string().nullable(),
	payload: z.unknown(),
	recorded_by: z.number().int().positive().nullable(),
	created_at: storedDate.nullable(),
});
type StoredRow = z.infer<typeof storedRowSchema>;

const lineSchema = z.object({
	code: z.string(),
	amount: z.string(),
	defaultAmount: z.string(),
	excludeFromTotal: z.boolean(),
	precision: z.number().int(),
});
const payloadSchema = z.object({
	schemaVersion: z.literal(PAYROLL_SLIP_PROVENANCE_VERSION),
	month: z.string(),
	companyKey: z.string().optional(),
	calculator: z.object({
		calculatorId: z.string(),
		calculatorVersion: z.number().int(),
		baseline: z.object({
			frappe: z.string(),
			erpnext: z.string(),
			hrms: z.string(),
			indiaPayroll: z.string(),
		}),
	}),
	settings: z.object({
		payrollBasedOn: z.enum(['Leave', 'Attendance']),
		includeHolidaysInTotalWorkingDays: z.boolean(),
		considerMarkedAttendanceOnHolidays: z.boolean(),
		considerUnmarkedAttendanceAs: z.enum(['Present', 'Absent']),
		dailyWagesFractionForHalfDay: z.string(),
		rounding: z.enum(['bankers-legacy', 'bankers', 'commercial']),
	}),
	paymentDays: z.string(),
	totalWorkingDays: z.string(),
	payBasis: z.enum(['monthly', 'hourly']),
	agreement: z.object({
		agreementId: z.number().int().positive(),
		agreementVersion: z.number().int().positive(),
	}),
	submittedTimesheet: z.object({
		state: z.enum(['submitted', 'missing', 'unavailable']),
		submissionId: z.string().nullable(),
		revision: z.string().nullable(),
		payableHours: z.string().nullable(),
	}),
	components: z.object({
		earnings: z.array(lineSchema),
		deductions: z.array(lineSchema),
		employerContributions: z.array(lineSchema),
		statistical: z.array(z.object({ code: z.string(), amount: z.string() })),
	}),
	totals: z.object({
		grossPay: z.string(),
		totalDeductions: z.string(),
		netPay: z.string(),
		roundedNetPay: z.string(),
		employerContributionTotal: z.string(),
		periodCtc: z.string(),
	}),
	legacyTotals: z
		.object({
			totalEarnings: z.string(),
			totalDeductions: z.string(),
			netPay: z.string(),
			totalEmployerContributions: z.string(),
		})
		.optional(),
	statutoryProvenance: z.record(z.string(), z.unknown()).optional(),
});

function parsedJson(value: unknown): unknown {
	return typeof value === 'string' ? JSON.parse(value) : value;
}

function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

// mysql2 returns DATE/DATETIME columns as local-midnight Date objects, so
// local components (not ISO/UTC) reproduce the stored calendar values.
function dateText(value: string | Date): string {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? ''
			: `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
	}
	return value.trim().slice(0, 10);
}

function dateTimeText(value: string | Date | null): string | null {
	if (value === null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: `${dateText(value)} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(value.getSeconds())}.${String(value.getMilliseconds()).padStart(3, '0')}`;
	}
	return value;
}

function decodeStoredRow(row: StoredRow): StoredPayrollSlipProvenance {
	let rawPayload: unknown;
	try {
		rawPayload = parsedJson(row.payload);
	} catch {
		fail(
			'stored_provenance_invalid',
			'Stored provenance payload is not valid JSON.'
		);
	}
	if (
		rawPayload === null ||
		typeof rawPayload !== 'object' ||
		Array.isArray(rawPayload)
	) {
		fail('stored_provenance_invalid', 'Stored provenance payload is invalid.');
	}
	const version = (rawPayload as Record<string, unknown>).schemaVersion;
	if (version !== PAYROLL_SLIP_PROVENANCE_VERSION) {
		fail(
			'unsupported_version',
			`Stored provenance version ${String(version)} is not supported.`
		);
	}
	const parsed = payloadSchema.safeParse(rawPayload);
	if (!parsed.success) {
		fail(
			'stored_provenance_invalid',
			`Stored provenance payload does not match version ${PAYROLL_SLIP_PROVENANCE_VERSION}: ${parsed.error.message}`
		);
	}
	const typedPayload: PayrollSlipProvenancePayload = parsed.data;
	if (
		row.provenance_version !== typedPayload.schemaVersion ||
		row.calculator_id !== typedPayload.calculator.calculatorId ||
		row.calculator_version !== typedPayload.calculator.calculatorVersion ||
		row.agreement_id !== typedPayload.agreement.agreementId ||
		row.agreement_version !== typedPayload.agreement.agreementVersion ||
		row.timesheet_submission_id !==
			typedPayload.submittedTimesheet.submissionId ||
		row.timesheet_revision !== typedPayload.submittedTimesheet.revision
	) {
		fail(
			'stored_provenance_invalid',
			'Stored provenance columns disagree with the stored payload.'
		);
	}
	return {
		id: row.id,
		slipId: row.slip_id,
		employeeId: row.employee_id,
		month: dateText(row.month),
		provenanceVersion: row.provenance_version,
		calculator: typedPayload.calculator,
		agreement: typedPayload.agreement,
		submittedTimesheet: typedPayload.submittedTimesheet,
		recordedBy: row.recorded_by,
		createdAt: dateTimeText(row.created_at),
		payload: typedPayload,
	};
}

const STORED_COLUMNS = `id, slip_id, employee_id, month, provenance_version,
	calculator_id, calculator_version, agreement_id, agreement_version,
	timesheet_submission_id, timesheet_revision, payload, recorded_by, created_at`;

/**
 * Records provenance for one already-inserted slip on the caller's
 * connection. The caller owns the transaction and must pass a transactional
 * connection: this function locks the Employee, reads and validates the slip
 * row, inserts the provenance row, and records durable payroll use, all on
 * that connection. It never writes `payroll_slips` itself.
 */
export async function recordPayrollSlipProvenance(
	connection: PoolConnection,
	input: RecordPayrollSlipProvenanceInput
): Promise<StoredPayrollSlipProvenance> {
	const basePayload = buildPayrollSlipProvenancePayload(input);
	const db = dbFor(connection);

	const [employeeRows] = await db.execute(sql`
		SELECT id FROM employees
		WHERE id = ${input.employeeId} AND isDelete = 0
		FOR UPDATE
	`);
	if (idRowsSchema.parse(employeeRows).length === 0) {
		fail(
			'employee_not_found',
			`Employee ${input.employeeId} was not found for Payroll Slip provenance.`
		);
	}

	const [slipRows] = await db.execute(sql`
		SELECT id, employee_id, month, total_earnings, total_deductions,
		       net_pay, total_employer_contributions
		FROM payroll_slips
		WHERE id = ${input.slipId}
		LIMIT 1
		FOR UPDATE
	`);
	const [slip] = z.array(slipRowSchema).parse(slipRows);
	if (!slip) {
		fail(
			'slip_not_found',
			`Payroll Slip ${input.slipId} was not found in this transaction.`
		);
	}
	const monthDate = `${basePayload.month}-01`;
	if (
		slip.employee_id !== input.employeeId ||
		dateText(slip.month) !== monthDate ||
		!R(slip.total_earnings).eq(R(basePayload.totals.grossPay)) ||
		!R(slip.total_deductions).eq(R(basePayload.totals.totalDeductions)) ||
		!R(slip.net_pay).eq(R(basePayload.totals.netPay)) ||
		!R(slip.total_employer_contributions).eq(
			R(basePayload.totals.employerContributionTotal)
		)
	) {
		fail(
			'slip_mismatch',
			`Payroll Slip ${input.slipId} employee, month, or legacy totals disagree with the calculated provenance.`
		);
	}

	const [existingRows] = await db.execute(sql`
		SELECT id FROM payroll_slip_provenance
		WHERE slip_id = ${input.slipId}
		LIMIT 1
		FOR UPDATE
	`);
	if (idRowsSchema.parse(existingRows).length > 0) {
		fail(
			'duplicate_provenance',
			`Payroll Slip ${input.slipId} already has recorded provenance.`
		);
	}

	const payload: PayrollSlipProvenancePayload = {
		...basePayload,
		legacyTotals: {
			totalEarnings: R(slip.total_earnings).toFixed(),
			totalDeductions: R(slip.total_deductions).toFixed(),
			netPay: R(slip.net_pay).toFixed(),
			totalEmployerContributions: R(
				slip.total_employer_contributions
			).toFixed(),
		},
	};

	await db.execute(sql`
		INSERT INTO payroll_slip_provenance
			(slip_id, employee_id, month, provenance_version, calculator_id,
			 calculator_version, agreement_id, agreement_version,
			 timesheet_submission_id, timesheet_revision, payload, recorded_by)
		VALUES (${input.slipId}, ${input.employeeId}, ${monthDate},
			${PAYROLL_SLIP_PROVENANCE_VERSION}, ${payload.calculator.calculatorId},
			${payload.calculator.calculatorVersion}, ${payload.agreement.agreementId},
			${payload.agreement.agreementVersion},
			${payload.submittedTimesheet.submissionId},
			${payload.submittedTimesheet.revision}, ${JSON.stringify(payload)},
			${input.recordedBy ?? null})
	`);

	// Durable payroll use through the shared ledger writer. This connection
	// already holds the Employee lock, so the writer's identity check and the
	// timeline version advance (only when it creates a new row) run under
	// that same lock in the caller's transaction.
	await recordSalaryAgreementUse(connection, {
		employeeId: input.employeeId,
		agreementId: payload.agreement.agreementId,
		agreementSource: payrollAgreementSource,
		month: basePayload.month,
		evidence: 'payroll_generation',
		evidenceContext: {
			slip_id: input.slipId,
			provenance_version: PAYROLL_SLIP_PROVENANCE_VERSION,
			agreement_version: payload.agreement.agreementVersion,
			calculator_id: payload.calculator.calculatorId,
			calculator_version: payload.calculator.calculatorVersion,
			timesheet_submission_id: payload.submittedTimesheet.submissionId,
			timesheet_revision: payload.submittedTimesheet.revision,
		},
		actorId: input.recordedBy ?? null,
	});

	const stored = await readPayrollSlipProvenanceBySlipId(
		connection,
		input.slipId
	);
	if (stored === null) {
		fail(
			'stored_provenance_invalid',
			`Payroll Slip ${input.slipId} provenance was not readable after recording.`
		);
	}
	return stored;
}

/**
 * Reads provenance for one slip. Returns `null` when the slip has no
 * provenance row (every historical slip), and throws for a stored row this
 * version cannot verify. Rows survive deletion of the slip itself.
 */
export async function readPayrollSlipProvenanceBySlipId(
	connection: PoolConnection,
	slipId: number
): Promise<StoredPayrollSlipProvenance | null> {
	if (positiveInteger(slipId) === null) {
		fail('invalid_input', 'Slip id must be a positive integer.');
	}
	const [rows] = await dbFor(connection).execute(sql`
		SELECT ${sql.raw(STORED_COLUMNS)}
		FROM payroll_slip_provenance
		WHERE slip_id = ${slipId}
		LIMIT 1
	`);
	const [row] = z.array(storedRowSchema).parse(rows);
	return row ? decodeStoredRow(row) : null;
}

/**
 * Reads provenance rows for one Employee and month (`YYYY-MM`), newest
 * first. Includes rows whose draft slip was later deleted.
 */
export async function readPayrollSlipProvenanceForEmployeeMonth(
	connection: PoolConnection,
	input: Readonly<{ employeeId: number; month: string }>
): Promise<StoredPayrollSlipProvenance[]> {
	if (positiveInteger(input.employeeId) === null) {
		fail('invalid_input', 'Employee id must be a positive integer.');
	}
	if (typeof input.month !== 'string' || !MONTH_PATTERN.test(input.month)) {
		fail('invalid_input', 'Payroll month must be YYYY-MM.');
	}
	const [rows] = await dbFor(connection).execute(sql`
		SELECT ${sql.raw(STORED_COLUMNS)}
		FROM payroll_slip_provenance
		WHERE employee_id = ${input.employeeId} AND month = ${`${input.month}-01`}
		ORDER BY id DESC
	`);
	return z.array(storedRowSchema).parse(rows).map(decodeStoredRow);
}
