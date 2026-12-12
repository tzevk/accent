import type { PoolConnection } from 'mysql2/promise';
import { payrollAgreementSource } from '@/lib/payroll-agreement';
import { add, R, sub } from '@/lib/money';
import {
	roundPayrollAmount,
	type PayrollCalculationResult,
	type PayrollComponentLine,
} from './component-calculation';
import {
	previewPayrollCalculation,
	type PayrollPreviewBlocker,
	type PayrollPreviewEvidence,
} from './payroll-preview';
import {
	buildPayrollSlipProvenancePayload,
	FRAPPE_PAYROLL_BASELINE_REVISIONS,
	PAYROLL_SLIP_PROVENANCE_VERSION,
	PayrollSlipProvenanceError,
	recordPayrollSlipProvenance,
	type PayrollSlipProvenanceLineInput,
	type RecordPayrollSlipProvenanceInput,
	type StoredPayrollSlipProvenance,
	type SubmittedTimesheetEvidenceInput,
} from './slip-provenance';
import type { StatutoryIncomeTaxEvidenceInput } from './statutory-inputs';
import type { StatutoryPayrollProvenance } from './statutory-pipeline';

/**
 * Draft Payroll Slip generation adapter (#501, ADR-0040, ADR-0009, ADR-0036,
 * ADR-0008). This is the one server adapter that turns a calculated preview
 * into a persisted draft `payroll_slips` row plus its durable provenance.
 *
 * Transaction ownership stays with the caller: `generatePayrollDraft` runs
 * the read-only preview, maps the calculated pipeline result onto the legacy
 * fixed slip columns, inserts exactly one new slip, and records provenance
 * through `recordPayrollSlipProvenance` — all on the caller's connection. It
 * never begins, commits, rolls back, or releases. Any failure after the
 * insert (duplicate slip month, provenance rejection, timeline/use failure)
 * throws so the caller's transaction rolls the slip, the provenance row, and
 * the durable payroll-use row back together. The Payroll Run lock is the
 * caller's (ADR-0008); this module acquires none and checks run status never.
 *
 * Fail-closed mapping. Earnings and deductions map by normalized code onto
 * the existing slip columns (see the tables below); an unknown earning code
 * is summed into `other_allowances` and an unknown deduction code into
 * `other_deductions`, deterministically, only when every mapped column sum
 * still reconciles exactly with the pipeline totals — the true lines survive
 * unchanged in provenance. An unknown employer-contribution code blocks
 * (`draft_mapping_employer_code_unmapped`) because no column can represent
 * it without inventing one. A non-zero total-excluded earning or deduction
 * likewise blocks: a payable column cannot hold it without breaking the
 * column-sum reconciliation. Amounts that do not fit their DECIMAL column
 * exactly (scale or range) block instead of being rounded by the database.
 * Blocked previews and blocked mappings write nothing: no slip is inserted.
 *
 * Salary identity columns follow the source-qualified legacy insert shape:
 * `salary_profile_id` carries the `payroll_agreements` agreement id,
 * `salary_profile_source` is `payroll_agreements`, and `salary_type` is
 * `contract` for a contract-stream agreement or the pay basis otherwise.
 * Existing readers recognise that source and deliberately never resolve the
 * id against `employee_salary_profile` or `salary_structures`, so no legacy
 * identity is invented and historical slips keep their stored figures
 * (ADR-0009). Columns the new calculation does not derive keep the legacy
 * `payrollToParams` defaults; provenance remains the source of truth for how
 * the slip was priced. For hourly slips, `hourly_rate` is the Agreed Hourly
 * Wage and `logged_hours` holds the submitted Payable Hours actually priced
 * (only when exactly representable in the column), never live Logged Hours.
 */

type Amount = ReturnType<typeof R>;
type SlipValue = string | number | null;

/**
 * The `payroll_slips` columns a draft is written with, in legacy
 * `payrollToParams` order (`src/utils/payroll-calculator.js`). The single-row
 * insert and the parameter list both build from this one list.
 */
export const DRAFT_SLIP_INSERT_COLUMNS = [
	'month',
	'employee_id',
	'gross',
	'ctc_used',
	'basis_hours',
	'hourly_rate',
	'logged_hours',
	'da_used',
	'da',
	'basic',
	'hra',
	'conveyance',
	'call_allowance',
	'other_allowances',
	'bonus',
	'incentive',
	'ot_rate',
	'total_earnings',
	'pf_employee',
	'esic_employee',
	'pt',
	'mlwf',
	'retention',
	'lwf',
	'tds',
	'other_deductions',
	'total_deductions',
	'net_pay',
	'pf_employer',
	'esic_employer',
	'mlwf_employer',
	'insurance',
	'gratuity',
	'pf_admin',
	'edli',
	'total_employer_contributions',
	'employer_cost',
	'standard_working_days',
	'days_present',
	'days_absent',
	'days_leave',
	'payable_days',
	'lop_days',
	'lop_deduction',
	'overtime_hours',
	'full_month_gross',
	'pl_total',
	'pl_used',
	'pl_balance',
	'payment_status',
	'remarks',
	'salary_profile_id',
	'salary_profile_source',
	'salary_type',
	'timesheet_submission_id',
] as const;

export type DraftSlipColumn = (typeof DRAFT_SLIP_INSERT_COLUMNS)[number];
export type DraftSlipValues = Record<DraftSlipColumn, SlipValue>;

export type DraftMappingBlockerCode =
	| 'draft_mapping_duplicate_code'
	| 'draft_mapping_employer_code_unmapped'
	| 'draft_mapping_excluded_component_unrepresentable'
	| 'draft_mapping_amount_precision'
	| 'draft_mapping_amount_out_of_range'
	| 'draft_mapping_totals_mismatch'
	| 'draft_mapping_evidence_missing'
	| 'draft_mapping_provenance_invalid';

export type DraftMappingBlocker = Readonly<{
	stage: 'draft-mapping';
	code: DraftMappingBlockerCode;
	message: string;
	componentCode?: string;
	column?: string;
	field?: string;
}>;

export type PayrollDraftBlocker = PayrollPreviewBlocker | DraftMappingBlocker;

export type PayrollDraftResult =
	| Readonly<{
			kind: 'created';
			slipId: number;
			provenance: StoredPayrollSlipProvenance;
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly PayrollDraftBlocker[];
	  }>;

export type PayrollDraftGenerationErrorCode =
	| 'duplicate_payroll_slip'
	| 'slip_insert_failed';

/**
 * A draft-generation failure the caller must roll back. The duplicate case
 * is the `payroll_slips` unique `(month, employee_id)` key firing: the
 * existing/historical slip is never overwritten or repriced.
 */
export class PayrollDraftGenerationError extends Error {
	readonly code: PayrollDraftGenerationErrorCode;
	readonly cause: unknown;

	constructor(
		code: PayrollDraftGenerationErrorCode,
		message: string,
		options?: Readonly<{ cause?: unknown }>
	) {
		super(message);
		this.name = 'PayrollDraftGenerationError';
		this.code = code;
		this.cause = options?.cause;
	}
}

export type PayrollDraftPlan = Readonly<{
	slipValues: DraftSlipValues;
	/** Insert parameters aligned with `DRAFT_SLIP_INSERT_COLUMNS`. */
	slipParams: readonly SlipValue[];
	/** Provenance input minus the slip id, known only after the insert. */
	provenanceInput: Omit<RecordPayrollSlipProvenanceInput, 'slipId'>;
}>;

export type BuildPayrollDraftPlanInput = Readonly<{
	employeeId: number;
	month: string;
	/** Exact reviewed company key from the preview selection; frozen into provenance. */
	companyKey: string;
	recordedBy?: number | null;
	slip: PayrollCalculationResult;
	evidence: Readonly<{
		calculationInput: PayrollPreviewEvidence['calculationInput'];
	}>;
	statutoryProvenance?: StatutoryPayrollProvenance;
}>;

export type BuildPayrollDraftPlanResult =
	| Readonly<{ kind: 'ready'; plan: PayrollDraftPlan }>
	| Readonly<{ kind: 'blocked'; blockers: readonly DraftMappingBlocker[] }>;

// ── code → column mapping tables ──────────────────────────────────────
// Keys are normalized codes (trimmed, lowercased, non-alphanumerics folded
// to `_`), so agreement codes (`pf`), legacy column-style codes
// (`pf_employee`) and India Payroll slug codes (`Provident_Fund`) all land
// on the same column. Distinct codes mapping to one column sum into it;
// provenance keeps each true line. Anything absent from the earnings or
// deductions table buckets; anything absent from the employer table blocks.

type EarningColumn =
	| 'basic'
	| 'da'
	| 'hra'
	| 'conveyance'
	| 'call_allowance'
	| 'other_allowances'
	| 'bonus'
	| 'incentive';
type DeductionColumn =
	| 'pf_employee'
	| 'esic_employee'
	| 'pt'
	| 'mlwf'
	| 'retention'
	| 'lwf'
	| 'tds'
	| 'other_deductions';
type EmployerColumn =
	| 'pf_employer'
	| 'esic_employer'
	| 'mlwf_employer'
	| 'insurance'
	| 'gratuity'
	| 'pf_admin'
	| 'edli';

const EARNING_COLUMNS: readonly EarningColumn[] = [
	'basic',
	'da',
	'hra',
	'conveyance',
	'call_allowance',
	'other_allowances',
	'bonus',
	'incentive',
];
const DEDUCTION_COLUMNS: readonly DeductionColumn[] = [
	'pf_employee',
	'esic_employee',
	'pt',
	'mlwf',
	'retention',
	'lwf',
	'tds',
	'other_deductions',
];
const EMPLOYER_COLUMNS: readonly EmployerColumn[] = [
	'pf_employer',
	'esic_employer',
	'mlwf_employer',
	'insurance',
	'gratuity',
	'pf_admin',
	'edli',
];

const EARNING_CODE_COLUMNS: Readonly<
	Record<string, EarningColumn | undefined>
> = {
	basic: 'basic',
	basic_salary: 'basic',
	da: 'da',
	dearness_allowance: 'da',
	hra: 'hra',
	house_rent_allowance: 'hra',
	conveyance: 'conveyance',
	conveyance_allowance: 'conveyance',
	call_allowance: 'call_allowance',
	other_allowance: 'other_allowances',
	other_allowances: 'other_allowances',
	bonus: 'bonus',
	incentive: 'incentive',
};

const DEDUCTION_CODE_COLUMNS: Readonly<
	Record<string, DeductionColumn | undefined>
> = {
	pf: 'pf_employee',
	pf_employee: 'pf_employee',
	epf: 'pf_employee',
	provident_fund: 'pf_employee',
	employee_provident_fund: 'pf_employee',
	vpf: 'pf_employee',
	voluntary_provident_fund: 'pf_employee',
	esic: 'esic_employee',
	esi: 'esic_employee',
	esic_employee: 'esic_employee',
	esi_employee: 'esic_employee',
	employee_state_insurance: 'esic_employee',
	pt: 'pt',
	professional_tax: 'pt',
	mlwf: 'mlwf',
	mlwf_employee: 'mlwf',
	lwf: 'lwf',
	labour_welfare_fund: 'lwf',
	labor_welfare_fund: 'lwf',
	retention: 'retention',
	retention_amount: 'retention',
	tds: 'tds',
	income_tax: 'tds',
	tax_deducted_at_source: 'tds',
	other_deduction: 'other_deductions',
	other_deductions: 'other_deductions',
};

// `pf_employer` follows legacy semantics: the column holds employer EPF plus
// EPS combined (`calculatePF().employerTotal`), with EDLI and PF admin in
// their own columns.
const EMPLOYER_CODE_COLUMNS: Readonly<
	Record<string, EmployerColumn | undefined>
> = {
	pf: 'pf_employer',
	pf_employer: 'pf_employer',
	epf_employer: 'pf_employer',
	employer_provident_fund: 'pf_employer',
	eps: 'pf_employer',
	employer_pension_scheme: 'pf_employer',
	esic: 'esic_employer',
	esi: 'esic_employer',
	esic_employer: 'esic_employer',
	esi_employer: 'esic_employer',
	employer_state_insurance: 'esic_employer',
	mlwf: 'mlwf_employer',
	mlwf_employer: 'mlwf_employer',
	insurance: 'insurance',
	gratuity: 'gratuity',
	pf_admin: 'pf_admin',
	epf_admin_charges: 'pf_admin',
	pf_admin_charges: 'pf_admin',
	admin_charges: 'pf_admin',
	edli: 'edli',
	employees_deposit_linked_insurance: 'edli',
	deposit_linked_insurance: 'edli',
};

/** Integer digits of each mapped DECIMAL(_,2) money column. */
const MONEY_COLUMN_DIGITS: Readonly<Record<string, number>> = {
	basic: 10,
	da: 10,
	hra: 10,
	conveyance: 10,
	call_allowance: 10,
	other_allowances: 8,
	bonus: 10,
	incentive: 10,
	pf_employee: 8,
	esic_employee: 8,
	pt: 8,
	mlwf: 8,
	retention: 8,
	lwf: 8,
	tds: 8,
	other_deductions: 8,
	pf_employer: 8,
	esic_employer: 8,
	mlwf_employer: 8,
	insurance: 8,
	gratuity: 8,
	pf_admin: 8,
	edli: 8,
};

const MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;

function normalizedCodeKey(code: string): string {
	return code
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
}

function decimalPlaces(text: string): number {
	const point = text.indexOf('.');
	return point === -1 ? 0 : text.length - point - 1;
}

/**
 * Provenance precision for one line: at least the slip scale (2), widened to
 * the precision the amount/default actually carry, never beyond 6.
 */
function linePrecision(amount: Amount, defaultAmount: Amount): number {
	return Math.min(
		6,
		Math.max(
			2,
			decimalPlaces(amount.toFixed()),
			decimalPlaces(defaultAmount.toFixed())
		)
	);
}

function fitsMoneyColumn(value: Amount, digits: number): boolean {
	return (
		value.eq(value.toDecimalPlaces(2)) && value.abs().lt(R(10).pow(digits))
	);
}

function parseDecimalOrNull(text: string): Amount | null {
	try {
		const value = R(text);
		return value.isFinite() ? value : null;
	} catch {
		return null;
	}
}

/** A day count exactly representable in a DECIMAL(5,1) slip column, else null. */
function dayValue(text: string | null): string | null {
	if (text === null) return null;
	let value: Amount;
	try {
		value = R(text);
	} catch {
		return null;
	}
	if (!value.eq(value.toDecimalPlaces(1)) || value.abs().gte(10_000)) {
		return null;
	}
	return value.toFixed(1);
}

function submittedTimesheetEvidence(
	state: string,
	submissionId: string | null,
	revision: string | null,
	payableHours: string | null
): SubmittedTimesheetEvidenceInput | null {
	if (state === 'missing' || state === 'unavailable') {
		return { state };
	}
	if (state !== 'submitted') return null;
	if (submissionId === null || revision === null || payableHours === null) {
		return null;
	}
	return { state: 'submitted', submissionId, revision, payableHours };
}

/**
 * Pure draft plan: maps one calculated pipeline result plus its preview
 * calculation-input evidence onto legacy slip columns and a provenance
 * input, or returns named `draft-mapping` blockers. Writes nothing and
 * holds no slip id — the service inserts first, then records provenance
 * with the inserted id in the same caller transaction.
 */
export function buildPayrollDraftPlan(
	input: BuildPayrollDraftPlanInput
): BuildPayrollDraftPlanResult {
	const blockers: DraftMappingBlocker[] = [];
	const fail = (blocker: DraftMappingBlocker): void => {
		blockers.push(blocker);
	};
	const evidence = input.evidence.calculationInput;
	const agreement = evidence.agreement;
	const timesheet = evidence.submittedTimesheet;

	if (
		typeof input.employeeId !== 'number' ||
		!Number.isInteger(input.employeeId) ||
		input.employeeId <= 0
	) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'employeeId',
			message:
				'A positive Employee id is required to generate a draft Payroll Slip.',
		});
	}
	if (typeof input.month !== 'string' || !MONTH_PATTERN.test(input.month)) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'month',
			message: `Payroll month "${String(input.month)}" must be YYYY-MM.`,
		});
	}
	const settings = evidence.settings;
	if (settings === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'settings',
			message:
				'The Frappe payroll settings evidence behind the calculation is missing, so its provenance cannot be recorded.',
		});
	}
	const agreementId = agreement.agreementId;
	const agreementVersion = agreement.version;
	if (
		agreement.kind !== 'reviewed' ||
		agreementId === null ||
		agreementVersion === null
	) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'agreement',
			message:
				'The calculation was not priced from one reviewed Payroll Agreement, so no agreement identity can be recorded with the draft.',
		});
	}
	const payBasis =
		agreement.payBasis === 'monthly' || agreement.payBasis === 'hourly'
			? agreement.payBasis
			: null;
	if (payBasis === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'agreement.payBasis',
			message:
				'The reviewed agreement pay basis (monthly or hourly) is missing from the calculation evidence.',
		});
	}
	const payStream =
		agreement.payStream === 'payroll' || agreement.payStream === 'contract'
			? agreement.payStream
			: null;
	if (payStream === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'agreement.payStream',
			message:
				'The reviewed agreement pay stream (payroll or contract) is missing from the calculation evidence.',
		});
	}
	const paymentDays = evidence.paymentDays;
	if (paymentDays === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'paymentDays',
			message:
				'Payment days were not derived for this calculation, so the draft cannot record them.',
		});
	}
	const totalWorkingDays = evidence.totalWorkingDays;
	if (totalWorkingDays === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'totalWorkingDays',
			message:
				'Total working days were not derived for this calculation, so the draft cannot record them.',
		});
	}
	const hourlyWage = agreement.hourlyWage;
	const parsedHourlyWage =
		hourlyWage === null ? null : parseDecimalOrNull(hourlyWage);
	if (payBasis === 'hourly') {
		if (hourlyWage === null) {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_evidence_missing',
				field: 'agreement.hourlyWage',
				message:
					'The Agreed Hourly Wage is missing from the calculation evidence.',
			});
		} else if (
			parsedHourlyWage === null ||
			!parsedHourlyWage.eq(parsedHourlyWage.toDecimalPlaces(2))
		) {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_amount_precision',
				field: 'agreement.hourlyWage',
				componentCode: agreement.hourlyWageComponentCode ?? undefined,
				message:
					'The Agreed Hourly Wage cannot be stored exactly in the slip hourly_rate column.',
			});
		}
		if (timesheet.state === 'missing') {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_evidence_missing',
				field: 'submittedTimesheet',
				message:
					'Hourly pay needs a submitted Timesheet: no submission exists for this period. An explicit submitted zero is valid; a missing submission never becomes zero wages.',
			});
		} else if (timesheet.state === 'unavailable') {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_evidence_missing',
				field: 'submittedTimesheet',
				message:
					'Hourly pay needs a submitted Timesheet: the submitted Payable Hours read failed or did not verify.',
			});
		}
	}
	const submittedTimesheet = submittedTimesheetEvidence(
		timesheet.state,
		timesheet.submissionId,
		timesheet.revision,
		timesheet.payableHours
	);
	if (submittedTimesheet === null) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_evidence_missing',
			field: 'submittedTimesheet',
			message:
				'The submitted Timesheet evidence is incomplete (submission id, revision, or Payable Hours missing), so it cannot be recorded with the draft.',
		});
	}
	if (
		blockers.length > 0 ||
		settings === null ||
		agreementId === null ||
		agreementVersion === null ||
		payBasis === null ||
		payStream === null ||
		paymentDays === null ||
		totalWorkingDays === null ||
		submittedTimesheet === null
	) {
		return { kind: 'blocked', blockers };
	}

	const slip = input.slip;
	const columnSums = new Map<string, Amount>();
	const addToColumn = (column: string, amount: Amount): void => {
		columnSums.set(column, add(columnSums.get(column) ?? R(0), amount));
	};
	const seenCodes = new Set<string>();

	const processLines = (
		lines: readonly PayrollComponentLine[],
		section: 'earnings' | 'deductions' | 'employerContributions'
	): void => {
		for (const line of lines) {
			const { code } = line;
			if (seenCodes.has(code)) {
				fail({
					stage: 'draft-mapping',
					code: 'draft_mapping_duplicate_code',
					componentCode: code,
					message: `Component code ${code} appears more than once in the calculated slip; it cannot be mapped without double-counting or dropping a line.`,
				});
				continue;
			}
			seenCodes.add(code);
			const amount = line.amount;
			const defaultAmount = line.defaultAmount;
			if (!amount.isFinite() || !defaultAmount.isFinite()) {
				fail({
					stage: 'draft-mapping',
					code: 'draft_mapping_amount_precision',
					componentCode: code,
					message: `Component ${code} amount is not a finite amount.`,
				});
				continue;
			}
			if (!amount.eq(amount.toDecimalPlaces(2))) {
				fail({
					stage: 'draft-mapping',
					code: 'draft_mapping_amount_precision',
					componentCode: code,
					message: `Component ${code} amount ${amount.toFixed()} cannot be stored exactly in its two-decimal Payroll Slip column.`,
				});
				continue;
			}
			if (
				decimalPlaces(defaultAmount.toFixed()) > 6 ||
				decimalPlaces(amount.toFixed()) > 6
			) {
				fail({
					stage: 'draft-mapping',
					code: 'draft_mapping_amount_precision',
					componentCode: code,
					message: `Component ${code} amounts carry more precision than provenance version ${PAYROLL_SLIP_PROVENANCE_VERSION} can record.`,
				});
				continue;
			}
			if (
				section !== 'employerContributions' &&
				line.excludeFromTotal &&
				!amount.isZero()
			) {
				fail({
					stage: 'draft-mapping',
					code: 'draft_mapping_excluded_component_unrepresentable',
					componentCode: code,
					message: `Component ${code} is excluded from the ${section} total but carries a non-zero amount; no Payroll Slip column can hold it without breaking the column reconciliation.`,
				});
				continue;
			}
			const key = normalizedCodeKey(code);
			if (section === 'earnings') {
				addToColumn(EARNING_CODE_COLUMNS[key] ?? 'other_allowances', amount);
			} else if (section === 'deductions') {
				addToColumn(DEDUCTION_CODE_COLUMNS[key] ?? 'other_deductions', amount);
			} else {
				const column = EMPLOYER_CODE_COLUMNS[key];
				if (column === undefined) {
					fail({
						stage: 'draft-mapping',
						code: 'draft_mapping_employer_code_unmapped',
						componentCode: code,
						message: `Employer contribution component ${code} has no Payroll Slip column; refusing to drop it silently. Record it under a known employer code.`,
					});
					continue;
				}
				addToColumn(column, amount);
			}
		}
	};

	processLines(slip.earnings, 'earnings');
	processLines(slip.deductions, 'deductions');
	processLines(slip.employerContributions, 'employerContributions');
	for (const line of slip.statisticalComponents) {
		if (seenCodes.has(line.code)) {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_duplicate_code',
				componentCode: line.code,
				message: `Statistical component code ${line.code} duplicates a payable component code in the calculated slip.`,
			});
			continue;
		}
		seenCodes.add(line.code);
	}
	if (blockers.length > 0) return { kind: 'blocked', blockers };

	const sumColumns = (columns: readonly string[]): Amount =>
		add(...columns.map((column) => columnSums.get(column) ?? R(0)));
	const earningsTotal = sumColumns(EARNING_COLUMNS);
	const deductionsTotal = sumColumns(DEDUCTION_COLUMNS);
	const employerTotal = sumColumns(EMPLOYER_COLUMNS);

	const totalsMismatch = (field: string, message: string): void => {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_totals_mismatch',
			field,
			message,
		});
	};
	if (!earningsTotal.eq(slip.grossPay)) {
		totalsMismatch(
			'grossPay',
			`Mapped earning columns total ${earningsTotal.toFixed()}, not the calculated gross pay ${slip.grossPay.toFixed()}.`
		);
	}
	if (!deductionsTotal.eq(slip.totalDeductions)) {
		totalsMismatch(
			'totalDeductions',
			`Mapped deduction columns total ${deductionsTotal.toFixed()}, not the calculated total deductions ${slip.totalDeductions.toFixed()}.`
		);
	}
	if (!employerTotal.eq(slip.employerContributionTotal)) {
		totalsMismatch(
			'employerContributionTotal',
			`Mapped employer columns total ${employerTotal.toFixed()}, not the calculated employer contribution total ${slip.employerContributionTotal.toFixed()}.`
		);
	}
	if (!sub(slip.grossPay, slip.totalDeductions).eq(slip.netPay)) {
		totalsMismatch(
			'netPay',
			`Gross pay minus total deductions is ${sub(slip.grossPay, slip.totalDeductions).toFixed()}, not the calculated net pay ${slip.netPay.toFixed()}.`
		);
	}
	if (!add(slip.grossPay, slip.employerContributionTotal).eq(slip.periodCtc)) {
		totalsMismatch(
			'periodCtc',
			`Gross pay plus employer contributions is ${add(slip.grossPay, slip.employerContributionTotal).toFixed()}, not the calculated period CTC ${slip.periodCtc.toFixed()}.`
		);
	}
	if (
		!roundPayrollAmount(slip.netPay, 0, settings.rounding).eq(
			slip.roundedNetPay
		)
	) {
		totalsMismatch(
			'roundedNetPay',
			`Rounded net pay ${slip.roundedNetPay.toFixed()} does not follow the recorded rounding for net pay ${slip.netPay.toFixed()}.`
		);
	}
	if (blockers.length > 0) return { kind: 'blocked', blockers };

	for (const [column, digits] of Object.entries(MONEY_COLUMN_DIGITS)) {
		const value = columnSums.get(column) ?? R(0);
		// `da_used` mirrors `da` in a narrower DECIMAL(10,2) column.
		const limit = column === 'da' ? Math.min(digits, 8) : digits;
		if (!fitsMoneyColumn(value, limit)) {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_amount_out_of_range',
				column,
				message: `Mapped column ${column} total ${value.toFixed()} does not fit its Payroll Slip DECIMAL column exactly.`,
			});
		}
	}
	for (const [field, value] of [
		['total_earnings', slip.grossPay],
		['total_deductions', slip.totalDeductions],
		['net_pay', slip.netPay],
		['employer_cost', slip.periodCtc],
	] as const) {
		if (!fitsMoneyColumn(value, 10)) {
			fail({
				stage: 'draft-mapping',
				code: 'draft_mapping_amount_out_of_range',
				column: field,
				message: `Calculated total ${field} ${value.toFixed()} does not fit its Payroll Slip DECIMAL column exactly.`,
			});
		}
	}
	if (blockers.length > 0) return { kind: 'blocked', blockers };

	const money2 = (value: Amount): string => value.toFixed(2);
	const columnValue = (column: string): string =>
		money2(columnSums.get(column) ?? R(0));

	const fullMonthGross = add(
		...slip.earnings
			.filter((line) => !line.excludeFromTotal)
			.map((line) => line.defaultAmount)
	);
	const hourlyRate = payBasis === 'hourly' ? (parsedHourlyWage ?? R(0)) : R(0);
	let loggedHours: string | null = '0.00';
	if (payBasis === 'hourly' && submittedTimesheet.state === 'submitted') {
		const hours = parseDecimalOrNull(submittedTimesheet.payableHours);
		loggedHours =
			hours !== null &&
			hours.eq(hours.toDecimalPlaces(2)) &&
			fitsMoneyColumn(hours, 8)
				? money2(hours)
				: null;
	}

	const slipValues: DraftSlipValues = {
		month: `${input.month}-01`,
		employee_id: input.employeeId,
		gross: money2(slip.grossPay),
		ctc_used: '0.00',
		basis_hours: '0.00',
		hourly_rate: money2(hourlyRate),
		logged_hours: loggedHours,
		da_used: columnValue('da'),
		da: columnValue('da'),
		basic: columnValue('basic'),
		hra: columnValue('hra'),
		conveyance: columnValue('conveyance'),
		call_allowance: columnValue('call_allowance'),
		other_allowances: columnValue('other_allowances'),
		bonus: columnValue('bonus'),
		incentive: columnValue('incentive'),
		ot_rate: '0.00',
		total_earnings: money2(slip.grossPay),
		pf_employee: columnValue('pf_employee'),
		esic_employee: columnValue('esic_employee'),
		pt: columnValue('pt'),
		mlwf: columnValue('mlwf'),
		retention: columnValue('retention'),
		lwf: columnValue('lwf'),
		tds: columnValue('tds'),
		other_deductions: columnValue('other_deductions'),
		total_deductions: money2(slip.totalDeductions),
		net_pay: money2(slip.netPay),
		pf_employer: columnValue('pf_employer'),
		esic_employer: columnValue('esic_employer'),
		mlwf_employer: columnValue('mlwf_employer'),
		insurance: columnValue('insurance'),
		gratuity: columnValue('gratuity'),
		pf_admin: columnValue('pf_admin'),
		edli: columnValue('edli'),
		total_employer_contributions: money2(slip.employerContributionTotal),
		employer_cost: money2(slip.periodCtc),
		standard_working_days: Number(
			(parseDecimalOrNull(totalWorkingDays) ?? R(0)).trunc().toFixed(0)
		),
		days_present: 0,
		days_absent: dayValue(evidence.absentDays ?? evidence.leaveWithoutPayDays),
		days_leave: 0,
		payable_days: dayValue(paymentDays),
		lop_days: dayValue(evidence.leaveWithoutPayDays),
		lop_deduction: '0.00',
		overtime_hours: '0.00',
		full_month_gross: fitsMoneyColumn(fullMonthGross, 10)
			? money2(fullMonthGross)
			: null,
		pl_total: 21,
		pl_used: 0,
		pl_balance: 21,
		payment_status: 'pending',
		remarks: null,
		salary_profile_id: agreementId,
		salary_profile_source: payrollAgreementSource,
		salary_type: payStream === 'contract' ? 'contract' : payBasis,
		// The stored version that priced an hourly slip, so the lifecycle
		// readers (draft review, submission consumption) link the same row
		// the provenance records. Monthly slips price no Timesheet: null.
		timesheet_submission_id:
			submittedTimesheet.state === 'submitted' &&
			submittedTimesheet.submissionId !== null &&
			/^\d+$/.test(submittedTimesheet.submissionId)
				? Number(submittedTimesheet.submissionId)
				: null,
	};

	const provenanceLine = (
		line: PayrollComponentLine
	): PayrollSlipProvenanceLineInput => ({
		code: line.code,
		amount: line.amount.toFixed(),
		defaultAmount: line.defaultAmount.toFixed(),
		excludeFromTotal: line.excludeFromTotal,
		precision: linePrecision(line.amount, line.defaultAmount),
	});

	const provenanceInput: Omit<RecordPayrollSlipProvenanceInput, 'slipId'> = {
		employeeId: input.employeeId,
		month: input.month,
		companyKey: input.companyKey,
		...(input.recordedBy === undefined ? {} : { recordedBy: input.recordedBy }),
		calculator: {
			calculatorId: 'statutory-pipeline',
			calculatorVersion: PAYROLL_SLIP_PROVENANCE_VERSION,
			baseline: { ...FRAPPE_PAYROLL_BASELINE_REVISIONS },
		},
		settings,
		paymentDays,
		totalWorkingDays,
		payBasis,
		agreement: { agreementId, agreementVersion },
		submittedTimesheet,
		components: {
			earnings: slip.earnings.map(provenanceLine),
			deductions: slip.deductions.map(provenanceLine),
			employerContributions: slip.employerContributions.map(provenanceLine),
			statistical: slip.statisticalComponents.map((line) => ({
				code: line.code,
				amount: line.amount.toFixed(),
			})),
		},
		totals: {
			grossPay: slip.grossPay.toFixed(),
			totalDeductions: slip.totalDeductions.toFixed(),
			netPay: slip.netPay.toFixed(),
			roundedNetPay: slip.roundedNetPay.toFixed(),
			employerContributionTotal: slip.employerContributionTotal.toFixed(),
			periodCtc: slip.periodCtc.toFixed(),
		},
		...(input.statutoryProvenance === undefined
			? {}
			: { statutoryProvenance: input.statutoryProvenance }),
	};

	// Fail before any insert when the provenance version itself would reject
	// the payload (a placeholder slip id validates the pure payload only;
	// recording re-validates with the real id inside the transaction).
	try {
		buildPayrollSlipProvenancePayload({ ...provenanceInput, slipId: 1 });
	} catch (error) {
		fail({
			stage: 'draft-mapping',
			code: 'draft_mapping_provenance_invalid',
			message:
				error instanceof PayrollSlipProvenanceError
					? `Provenance payload rejected (${error.code}): ${error.message}`
					: error instanceof Error
						? `Provenance payload rejected: ${error.message}`
						: 'Provenance payload rejected.',
		});
		return { kind: 'blocked', blockers };
	}

	return {
		kind: 'ready',
		plan: {
			slipValues,
			slipParams: DRAFT_SLIP_INSERT_COLUMNS.map((column) => slipValues[column]),
			provenanceInput,
		},
	};
}

const INSERT_DRAFT_SLIP_SQL = `INSERT INTO payroll_slips (
	${DRAFT_SLIP_INSERT_COLUMNS.join(', ')}
) VALUES (${DRAFT_SLIP_INSERT_COLUMNS.map(() => '?').join(', ')})`;

function errorCode(error: unknown): unknown {
	if (!error || typeof error !== 'object') return undefined;
	return (error as Record<string, unknown>).code;
}

function errorErrno(error: unknown): unknown {
	if (!error || typeof error !== 'object') return undefined;
	return (error as Record<string, unknown>).errno;
}

function insertedSlipId(header: unknown): number | null {
	if (!header || typeof header !== 'object') return null;
	const insertId = (header as Record<string, unknown>).insertId;
	return typeof insertId === 'number' &&
		Number.isInteger(insertId) &&
		insertId > 0
		? insertId
		: null;
}

export type GeneratePayrollDraftInput = Readonly<{
	employeeId: number;
	/** Payroll month as `YYYY-MM`; the slip row stores `YYYY-MM-01`. */
	month: string;
	companyKey: string;
	incomeTax: StatutoryIncomeTaxEvidenceInput;
	componentNames?: Readonly<Record<string, string>>;
	/** Actor recorded on the provenance and durable-use evidence. */
	recordedBy?: number | null;
}>;

/**
 * Generates one draft Payroll Slip for an Employee and month inside the
 * caller's transaction. A blocked preview or a blocked mapping returns the
 * blockers and writes nothing. A calculated draft inserts the slip and
 * records provenance plus durable payroll use on this connection; any
 * failure throws (`PayrollDraftGenerationError` for a duplicate month or an
 * unreadable insert result) so the caller rolls the whole transaction back.
 * This adapter never commits, releases, or overwrites an existing slip.
 */
export async function generatePayrollDraft(
	connection: PoolConnection,
	input: GeneratePayrollDraftInput
): Promise<PayrollDraftResult> {
	const preview = await previewPayrollCalculation(connection, {
		employeeId: input.employeeId,
		month: input.month,
		companyKey: input.companyKey,
		incomeTax: input.incomeTax,
		componentNames: input.componentNames,
	});
	if (preview.kind === 'blocked') {
		return { kind: 'blocked', blockers: preview.blockers };
	}

	const built = buildPayrollDraftPlan({
		employeeId: input.employeeId,
		month: input.month,
		companyKey: input.companyKey,
		recordedBy: input.recordedBy,
		slip: preview.pipeline.slip,
		evidence: preview.evidence,
		statutoryProvenance: preview.pipeline.provenance,
	});
	if (built.kind === 'blocked') {
		return { kind: 'blocked', blockers: built.blockers };
	}

	let header: unknown;
	try {
		[header] = await connection.execute(INSERT_DRAFT_SLIP_SQL, [
			...built.plan.slipParams,
		]);
	} catch (error) {
		if (errorCode(error) === 'ER_DUP_ENTRY' || errorErrno(error) === 1062) {
			throw new PayrollDraftGenerationError(
				'duplicate_payroll_slip',
				`Payroll slip already exists for employee ${input.employeeId} for month ${input.month}; refusing to overwrite it.`,
				{ cause: error }
			);
		}
		throw error;
	}
	const slipId = insertedSlipId(header);
	if (slipId === null) {
		throw new PayrollDraftGenerationError(
			'slip_insert_failed',
			`Payroll slip insert for employee ${input.employeeId} for month ${input.month} returned no slip id.`
		);
	}

	const provenance = await recordPayrollSlipProvenance(connection, {
		...built.plan.provenanceInput,
		slipId,
	});
	return { kind: 'created', slipId, provenance };
}
