import { R, roundR } from '@/lib/money';
import type Decimal from 'decimal.js';
import {
	EMPLOYEE_STATE_INSURANCE_COMPONENT,
	EMPLOYER_PENSION_SCHEME_COMPONENT,
	EMPLOYER_PROVIDENT_FUND_COMPONENT,
	EMPLOYER_STATE_INSURANCE_COMPONENT,
	PROVIDENT_FUND_COMPONENT,
	VOLUNTARY_PROVIDENT_FUND_COMPONENT,
} from '@/lib/payroll-frappe-india';

/**
 * Filing-ready local files (EPF register, EPFO ECR text, ESIC register and
 * LWF register) formatted purely from finalized Frappe-priced Payroll Slip
 * snapshots (`payroll_slips.frappe_snapshot`).
 *
 * This module never reads live salary amounts, Salary Profiles or any other
 * table: every amount comes from the snapshot's stored earnings/deduction/
 * employer rows and its stored `statutoryEvidence`. Employee identifiers
 * (UAN, ESIC number, department, designation, name) are supplied by the
 * caller from the Employee master, mirroring the sibling India Payroll
 * reports, which read those fields from the Employee record at export time.
 *
 * Column order, ECR field order and register semantics follow the sibling
 * India Payroll (6af2054) reports:
 * - report/employee_provident_fund_register (register + get_ecr_file)
 * - report/esic_register
 * - report/lwf_register
 *
 * Deliberate deviations, kept explicit:
 * - A missing/unparsable/version-1-mismatched snapshot, missing evidence or
 *   missing reviewed scalar is an error naming the employee, never a silent
 *   zero. The sibling reports recompute wages from live Salary Details and
 *   assignments; Accent freezes them in the snapshot instead (ADR-0009).
 * - An empty in-scope row set is a 404-style refusal here, where the sibling
 *   returns an empty ECR/register.
 * - Accent has no separate PF-name master field, so `pfName` from the
 *   snapshot is preferred and the employee display name is the fallback.
 * - Refund of Advances is always 0, exactly as the sibling ECR hardcodes it;
 *   Accent records no such advance-refund concept.
 *
 * This module produces local files only. It does not submit to any portal
 * (no Sandbox/EPFO/ESIC submission), and it is not Form 16, a TDS return or
 * any other tax filing.
 */

export type StatutoryFormat = 'epf' | 'ecr' | 'esi' | 'lwf';

export const STATUTORY_FORMATS: readonly StatutoryFormat[] = [
	'epf',
	'ecr',
	'esi',
	'lwf',
];

/** Employee-master identity fields the caller supplies per slip. */
export interface StatutoryEmployeeIdentity {
	/** employees.employee_id, the human-readable employee code. */
	employeeCode: string;
	firstName?: string | null;
	middleName?: string | null;
	lastName?: string | null;
	department?: string | null;
	designation?: string | null;
	position?: string | null;
	uan?: string | null;
	esiNo?: string | null;
}

/** One slip to format: master identity plus the raw stored snapshot value. */
export interface StatutorySlipInput {
	identity: StatutoryEmployeeIdentity;
	/** payroll_slips.frappe_snapshot as returned by the driver (object or JSON string). */
	snapshot: unknown;
}

export interface StatutoryEmployeeRef {
	employeeCode: string;
	employeeName: string;
}

export interface StatutoryFile {
	filename: string;
	contentType: string;
	body: string;
	rowCount: number;
}

/**
 * A refusal to produce a filing file. `code` is stable for API mapping;
 * `employees` names every affected employee for the codes that collect them
 * (missing UAN), otherwise the first offending employee.
 */
export class StatutoryExportError extends Error {
	readonly status: number;
	readonly code: string;
	readonly employees: StatutoryEmployeeRef[];
	readonly missing?: string[];

	constructor(
		status: number,
		code: string,
		message: string,
		employees: StatutoryEmployeeRef[],
		missing?: string[]
	) {
		super(message);
		this.name = 'StatutoryExportError';
		this.status = status;
		this.code = code;
		this.employees = employees;
		if (missing !== undefined) this.missing = missing;
	}
}

const FORMAT_ALIASES: Record<string, StatutoryFormat> = {
	epf: 'epf',
	'epf-register': 'epf',
	epf_register: 'epf',
	pf: 'epf',
	ecr: 'ecr',
	esi: 'esi',
	esic: 'esi',
	'esic-register': 'esi',
	esic_register: 'esi',
	lwf: 'lwf',
	'lwf-register': 'lwf',
	lwf_register: 'lwf',
};

/** Map a query value to a supported format, or null when unsupported. */
export function parseStatutoryFormat(
	value: string | null | undefined
): StatutoryFormat | null {
	if (!value) return null;
	return FORMAT_ALIASES[value.trim().toLowerCase()] ?? null;
}

/** Evidence keys calculateFrappeIndia always emits (0 when a statute is off). */
const EVIDENCE_KEYS = [
	'pfWagePaid',
	'pfWageFullCycle',
	'pfWageCapped',
	'pfWageCeiling',
	'epfBase',
	'employerPfWage',
	'employerPfWageCapped',
	'employerEpfBase',
	'epsWage',
	'edliWage',
	'esiWagePaid',
	'esiWageFullCycle',
	'esiCeiling',
	'esiCovered',
	'professionalTaxPeriodGross',
	'lwfEmployeeAmount',
	'lwfEmployerAmount',
] as const;

type EvidenceKey = (typeof EVIDENCE_KEYS)[number];
type Evidence = Record<EvidenceKey, number>;

/** Snapshot scalar names, camelCase first (the wired shape), snake_case tolerated. */
const FIELD = {
	grossPay: ['grossPay', 'gross_pay', 'gross'],
	paymentDays: ['paymentDays', 'payment_days', 'payableDays', 'payable_days'],
	totalWorkingDays: [
		'totalWorkingDays',
		'total_working_days',
		'workingDays',
		'working_days',
	],
	employmentState: [
		'employmentState',
		'employment_state',
		'workState',
		'work_state',
	],
	isPersonWithDisability: [
		'isPersonWithDisability',
		'is_person_with_disability',
		'isPwD',
		'pwd',
	],
	lwfExempted: ['lwfExempted', 'lwf_exempted'],
	epfApplicable: ['epfApplicable', 'epf_applicable'],
	uan: ['uan', 'uan_number', 'uanNumber'],
	pfName: ['pfName', 'pf_name'],
	esiNumber: ['esiNumber', 'esi_number', 'esiNo', 'esi_no', 'esic_card_no'],
	deductions: ['deductions'],
	employerContributions: ['employerContributions', 'employer_contributions'],
	earnings: ['earnings'],
	statutoryEvidence: ['statutoryEvidence', 'statutory_evidence'],
} as const;

/** Per-format explicit-disable flags: false means the reviewed config turned the statute off. */
const ENABLED_FIELD: Record<StatutoryFormat, readonly string[]> = {
	epf: ['epfEnabled', 'epf_enabled'],
	ecr: ['epfEnabled', 'epf_enabled'],
	esi: ['esiEnabled', 'esi_enabled'],
	lwf: ['lwfEnabled', 'lwf_enabled'],
};

interface LwfStateConfig {
	employee: number;
	employer: number;
	frequency: 'monthly' | 'half-yearly' | 'annual';
}

/** State-wise LWF amounts/frequencies, mirroring sibling lwf.LWF_STATE_CONFIG. */
const LWF_STATE_CONFIG: Record<string, LwfStateConfig> = {
	Haryana: { employee: 34, employer: 68, frequency: 'monthly' },
	Kerala: { employee: 50, employer: 50, frequency: 'monthly' },
	Punjab: { employee: 5, employer: 20, frequency: 'monthly' },
	Chandigarh: { employee: 5, employer: 20, frequency: 'monthly' },
	Chhattisgarh: { employee: 15, employer: 45, frequency: 'half-yearly' },
	Delhi: { employee: 0.75, employer: 2.25, frequency: 'half-yearly' },
	Goa: { employee: 60, employer: 180, frequency: 'half-yearly' },
	Gujarat: { employee: 6, employer: 12, frequency: 'half-yearly' },
	'Madhya Pradesh': { employee: 10, employer: 30, frequency: 'half-yearly' },
	Maharashtra: { employee: 25, employer: 75, frequency: 'half-yearly' },
	Odisha: { employee: 20, employer: 40, frequency: 'half-yearly' },
	'West Bengal': { employee: 3, employer: 30, frequency: 'half-yearly' },
	'Andhra Pradesh': { employee: 30, employer: 70, frequency: 'annual' },
	Karnataka: { employee: 50, employer: 100, frequency: 'annual' },
	'Tamil Nadu': { employee: 20, employer: 40, frequency: 'annual' },
	Telangana: { employee: 2, employer: 5, frequency: 'annual' },
};

/** Accent payroll is single-currency (INR, the sibling reports' default). */
const CURRENCY = 'INR';

// --- Small value helpers -----------------------------------------------------

type JsonRecord = Record<string, unknown>;

/** Boundary parser for stored JSON objects: a record, or null for anything else. */
function toRecord(value: unknown): JsonRecord | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as JsonRecord)
		: null;
}

/** First present (own-property) value among `names`, searching records in order. */
function findField(
	records: readonly JsonRecord[],
	names: readonly string[]
): { present: boolean; value: unknown } {
	for (const record of records) {
		for (const name of names) {
			if (Object.prototype.hasOwnProperty.call(record, name)) {
				return { present: true, value: record[name] };
			}
		}
	}
	return { present: false, value: undefined };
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
	records: readonly JsonRecord[],
	names: readonly string[]
): number | undefined {
	const found = findField(records, names);
	return found.present ? toFiniteNumber(found.value) : undefined;
}

function boolField(
	records: readonly JsonRecord[],
	names: readonly string[]
): boolean | undefined {
	const found = findField(records, names);
	if (!found.present) return undefined;
	if (found.value === true || found.value === 1 || found.value === '1')
		return true;
	if (found.value === false || found.value === 0 || found.value === '0')
		return false;
	return undefined;
}

function stringField(
	records: readonly JsonRecord[],
	names: readonly string[]
): string | undefined {
	const found = findField(records, names);
	if (!found.present) return undefined;
	if (typeof found.value === 'string') return found.value;
	if (typeof found.value === 'number' && Number.isFinite(found.value)) {
		return String(found.value);
	}
	return undefined;
}

function employeeRef(
	identity: StatutoryEmployeeIdentity
): StatutoryEmployeeRef {
	return {
		employeeCode: identity.employeeCode,
		employeeName: displayName(identity),
	};
}

function displayName(identity: StatutoryEmployeeIdentity): string {
	return [identity.firstName, identity.middleName, identity.lastName]
		.map((part) => (part ?? '').trim())
		.filter(Boolean)
		.join(' ');
}

function snapshotMissing(
	employee: StatutoryEmployeeRef,
	detail: string
): StatutoryExportError {
	return new StatutoryExportError(
		409,
		'statutory_snapshot_missing',
		`Payroll Slip for ${employee.employeeCode} (${employee.employeeName}) has no usable Frappe snapshot (${detail}); only finalized Frappe-priced slips can be filed from this export.`,
		[employee]
	);
}

function dataMissing(
	employee: StatutoryEmployeeRef,
	missing: string[]
): StatutoryExportError {
	return new StatutoryExportError(
		409,
		'statutory_data_missing',
		`Payroll Slip for ${employee.employeeCode} (${employee.employeeName}) is missing reviewed snapshot data: ${missing.join(', ')}. Regenerate the finalized slip before filing.`,
		[employee],
		missing
	);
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
	if (!record) return null;
	if (record.version !== 1) return null;
	return record;
}

interface PreparedSlip {
	identity: StatutoryEmployeeIdentity;
	ref: StatutoryEmployeeRef;
	snapshot: JsonRecord;
	evidence: Evidence;
	deductions: Map<string, Decimal>;
	employerContributions: Map<string, Decimal>;
}

/** Sum snapshot amount rows by component name. Malformed rows refuse the export. */
function amountRows(
	snapshot: JsonRecord,
	names: readonly string[],
	ref: StatutoryEmployeeRef
): Map<string, Decimal> {
	const found = findField([snapshot], names);
	if (!found.present || !Array.isArray(found.value)) {
		throw snapshotMissing(ref, `${names[0]} rows are missing`);
	}
	const totals = new Map<string, Decimal>();
	for (const row of found.value) {
		const rowRecord = toRecord(row);
		const name = rowRecord ? stringField([rowRecord], ['name']) : undefined;
		const amount = rowRecord ? numberField([rowRecord], ['amount']) : undefined;
		if (!name || amount === undefined) {
			throw snapshotMissing(ref, `a ${names[0]} row has no name/amount`);
		}
		totals.set(name, R(totals.get(name) ?? 0).plus(amount));
	}
	return totals;
}

/**
 * Validate one slip's snapshot for this format.
 *
 * Returns null only when the statute is explicitly disabled for the format
 * (`epfEnabled`/`esiEnabled`/`lwfEnabled === false`, with evidence null per
 * the reviewed-null-config rule); that slip is then skipped, exactly as a
 * statute the company has not configured contributes no rows. A missing
 * snapshot is never a skip.
 */
function prepareSlip(
	slip: StatutorySlipInput,
	format: StatutoryFormat
): PreparedSlip | null {
	const ref = employeeRef(slip.identity);
	const snapshot = parseSnapshot(slip.snapshot);
	if (!snapshot) {
		throw snapshotMissing(ref, 'missing, unparsable or not version 1');
	}

	if (boolField([snapshot], ENABLED_FIELD[format]) === false) {
		return null;
	}

	const evidenceRaw = findField([snapshot], FIELD.statutoryEvidence);
	const evidenceValue = toRecord(evidenceRaw.value);
	if (!evidenceRaw.present || !evidenceValue) {
		throw new StatutoryExportError(
			409,
			'statutory_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) has no statutory evidence; an explicit null-config disable must carry the matching *Enabled=false flag. Regenerate the finalized slip before filing.`,
			[ref],
			['statutoryEvidence']
		);
	}
	const missingKeys: string[] = [];
	const evidence = {} as Evidence;
	for (const key of EVIDENCE_KEYS) {
		const value = numberField([evidenceValue], [key]);
		if (value === undefined) missingKeys.push(key);
		else evidence[key] = value;
	}
	if (missingKeys.length > 0) {
		throw new StatutoryExportError(
			409,
			'statutory_evidence_missing',
			`Payroll Slip for ${ref.employeeCode} (${ref.employeeName}) has incomplete statutory evidence: ${missingKeys.join(', ')}. Regenerate the finalized slip before filing.`,
			[ref],
			missingKeys
		);
	}

	return {
		identity: slip.identity,
		ref,
		snapshot,
		evidence,
		deductions: amountRows(snapshot, FIELD.deductions, ref),
		employerContributions: amountRows(
			snapshot,
			FIELD.employerContributions,
			ref
		),
	};
}

function rowAmount(rows: Map<string, Decimal>, name: string): Decimal {
	return rows.get(name) ?? R(0);
}

/** Gross wages: stored grossPay scalar, else the sum of stored earnings rows. */
function grossPayFor(prepared: PreparedSlip): number | undefined {
	const scalar = numberField([prepared.snapshot], FIELD.grossPay);
	if (scalar !== undefined) return scalar;
	const found = findField([prepared.snapshot], FIELD.earnings);
	if (!found.present || !Array.isArray(found.value)) return undefined;
	let total = R(0);
	for (const row of found.value) {
		const rowRecord = toRecord(row);
		if (!rowRecord)
			throw snapshotMissing(prepared.ref, 'an earnings row is malformed');
		const amount = numberField([rowRecord], ['amount']);
		if (amount === undefined) {
			throw snapshotMissing(prepared.ref, 'an earnings row has no amount');
		}
		total = total.plus(amount);
	}
	return total.toNumber();
}

/** Payment/working days from the snapshot top level, else its calendar detail. */
function daysFor(prepared: PreparedSlip): {
	paymentDays: number;
	totalWorkingDays: number;
} {
	const calendar = toRecord(prepared.snapshot.calendar);
	const records = calendar
		? [prepared.snapshot, calendar]
		: [prepared.snapshot];
	const paymentDays = numberField(records, FIELD.paymentDays);
	const totalWorkingDays = numberField(records, FIELD.totalWorkingDays);
	const missing: string[] = [];
	if (paymentDays === undefined) missing.push('paymentDays');
	if (totalWorkingDays === undefined) missing.push('totalWorkingDays');
	if (missing.length > 0) throw dataMissing(prepared.ref, missing);
	return {
		paymentDays: paymentDays as number,
		totalWorkingDays: totalWorkingDays as number,
	};
}

function uanFor(prepared: PreparedSlip): string {
	const fromSnapshot = stringField([prepared.snapshot], FIELD.uan);
	if (fromSnapshot !== undefined && fromSnapshot.trim() !== '')
		return fromSnapshot.trim();
	return (prepared.identity.uan ?? '').trim();
}

function pfNameFor(prepared: PreparedSlip): string {
	const fromSnapshot = stringField([prepared.snapshot], FIELD.pfName);
	if (fromSnapshot !== undefined && fromSnapshot.trim() !== '')
		return fromSnapshot.trim();
	return prepared.ref.employeeName;
}

function esiNumberFor(prepared: PreparedSlip): string {
	const fromSnapshot = stringField([prepared.snapshot], FIELD.esiNumber);
	if (fromSnapshot !== undefined && fromSnapshot.trim() !== '')
		return fromSnapshot.trim();
	return (prepared.identity.esiNo ?? '').trim();
}

// --- Formatting helpers ----------------------------------------------------------

function money(value: Decimal.Value): string {
	const amount = R(value);
	if (amount.isZero()) return '0.00';
	return amount.toDecimalPlaces(2).toFixed(2);
}

function plainNumber(value: Decimal.Value): string {
	const amount = R(value).toDecimalPlaces(2);
	if (amount.isZero()) return '0';
	return amount.toFixed(2).replace(/\.?0+$/, '');
}

/** Whole-rupee EPFO half-up formatting, as the sibling _fmt_int/_epfo_round. */
function wholeRupee(value: Decimal.Value): string {
	const rounded = roundR(value);
	if (rounded.isZero()) return '0';
	return rounded.toFixed(0);
}

function csvEscape(cell: string): string {
	return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

function toCsv(
	headers: readonly string[],
	rows: readonly (readonly string[])[]
): string {
	const lines = [headers, ...rows].map((cells) =>
		cells.map(csvEscape).join(',')
	);
	return `${lines.join('\n')}\n`;
}

function noRows(format: StatutoryFormat): StatutoryExportError {
	const label =
		format === 'epf' || format === 'ecr'
			? 'EPF'
			: format === 'esi'
				? 'ESIC'
				: 'LWF';
	return new StatutoryExportError(
		404,
		'statutory_no_rows',
		`No finalized Frappe-priced Payroll Slips with ${label} enabled/recorded contributions exist for this month.`,
		[]
	);
}

// --- Register builders -------------------------------------------------------------

interface EpFRowData {
	prepared: PreparedSlip;
	grossPay: number;
	ncpDays: number;
}

function epfRowData(prepared: PreparedSlip): EpFRowData {
	const missing: string[] = [];
	const grossPay = grossPayFor(prepared);
	if (grossPay === undefined) missing.push('grossPay');
	if (missing.length > 0) throw dataMissing(prepared.ref, missing);
	const { paymentDays, totalWorkingDays } = daysFor(prepared);
	return {
		prepared,
		grossPay: grossPay as number,
		ncpDays: Math.max(0, totalWorkingDays - paymentDays),
	};
}

/** Sibling scope: opted-in slips, plus any slip that recorded PF/VPF. */
function isEpfInScope(prepared: PreparedSlip): boolean {
	if (boolField([prepared.snapshot], FIELD.epfApplicable) === true) return true;
	return (
		rowAmount(prepared.deductions, PROVIDENT_FUND_COMPONENT).gt(0) ||
		rowAmount(prepared.deductions, VOLUNTARY_PROVIDENT_FUND_COMPONENT).gt(0)
	);
}

const EPF_HEADERS = [
	'Employee',
	'Universal Account Number',
	'Name as per Universal Account Number',
	'Gross Wages',
	'Provident Fund Wages',
	'Pension Scheme Wages',
	'Deposit Linked Insurance Wages',
	'Employee Provident Fund Contribution',
	'Voluntary Provident Fund Contribution',
	'Employer Pension Scheme Contribution',
	'Employer Provident Fund Contribution',
	'Non-Contributing Period Days',
	'Refund of Advances',
	'Currency',
] as const;

function buildEpfCsv(rows: EpFRowData[]): string {
	return toCsv(
		EPF_HEADERS,
		rows.map(({ prepared, grossPay, ncpDays }) => {
			const { evidence } = prepared;
			return [
				prepared.identity.employeeCode,
				uanFor(prepared),
				pfNameFor(prepared),
				money(grossPay),
				money(evidence.epfBase),
				money(evidence.epsWage),
				money(evidence.edliWage),
				money(rowAmount(prepared.deductions, PROVIDENT_FUND_COMPONENT)),
				money(
					rowAmount(prepared.deductions, VOLUNTARY_PROVIDENT_FUND_COMPONENT)
				),
				money(
					rowAmount(
						prepared.employerContributions,
						EMPLOYER_PENSION_SCHEME_COMPONENT
					)
				),
				money(
					rowAmount(
						prepared.employerContributions,
						EMPLOYER_PROVIDENT_FUND_COMPONENT
					)
				),
				plainNumber(ncpDays),
				money(0),
				CURRENCY,
			];
		})
	);
}

function buildEcrText(rows: EpFRowData[]): string {
	const lines = rows.map(({ prepared, grossPay, ncpDays }) => {
		const { evidence } = prepared;
		const employeePf = rowAmount(
			prepared.deductions,
			PROVIDENT_FUND_COMPONENT
		).plus(rowAmount(prepared.deductions, VOLUNTARY_PROVIDENT_FUND_COMPONENT));
		return [
			uanFor(prepared),
			pfNameFor(prepared).toUpperCase(),
			wholeRupee(grossPay),
			wholeRupee(evidence.epfBase),
			wholeRupee(evidence.epsWage),
			wholeRupee(evidence.edliWage),
			wholeRupee(employeePf),
			wholeRupee(
				rowAmount(
					prepared.employerContributions,
					EMPLOYER_PENSION_SCHEME_COMPONENT
				)
			),
			wholeRupee(
				rowAmount(
					prepared.employerContributions,
					EMPLOYER_PROVIDENT_FUND_COMPONENT
				)
			),
			wholeRupee(ncpDays),
			'0',
		].join('#~#');
	});
	// Sibling parity: no header, no trailing newline.
	return lines.join('\n');
}

const ESI_HEADERS = [
	'Employee',
	'ESIC IP Number',
	'Department',
	'Designation',
	'ESI Wages',
	'Employee Contribution (0.75%)',
	'Employer Contribution (3.25%)',
	'Total Contribution (4%)',
	'Coverage Status',
	'Currency',
] as const;

function buildEsiCsv(preparedSlips: PreparedSlip[]): string {
	return toCsv(
		ESI_HEADERS,
		preparedSlips.map((prepared) => {
			const { evidence } = prepared;
			// Sibling coverage: full-cycle wage over the ceiling is Exempt;
			// the PwD flag only decides PwD vs Covered underneath it.
			const exempt = R(evidence.esiWageFullCycle).gt(evidence.esiCeiling);
			const isPwD = boolField(
				[prepared.snapshot],
				FIELD.isPersonWithDisability
			);
			if (!exempt && isPwD === undefined) {
				throw dataMissing(prepared.ref, ['isPersonWithDisability']);
			}
			const status = exempt ? 'Exempt' : isPwD ? 'PwD' : 'Covered';
			const employee = rowAmount(
				prepared.deductions,
				EMPLOYEE_STATE_INSURANCE_COMPONENT
			);
			const employer = rowAmount(
				prepared.employerContributions,
				EMPLOYER_STATE_INSURANCE_COMPONENT
			);
			return [
				prepared.identity.employeeCode,
				esiNumberFor(prepared),
				(prepared.identity.department ?? '').trim(),
				(
					prepared.identity.designation ??
					prepared.identity.position ??
					''
				).trim(),
				money(evidence.esiWagePaid),
				money(employee),
				money(employer),
				money(employee.plus(employer)),
				status,
				CURRENCY,
			];
		})
	);
}

const LWF_HEADERS = [
	'Employee',
	'Department',
	'Designation',
	'Work State',
	'LWF Frequency',
	'Employee LWF (₹)',
	'Employer LWF (₹)',
	'Total LWF (₹)',
	'Deduction Status',
	'Currency',
] as const;

function isLwfDeductionMonth(
	frequency: LwfStateConfig['frequency'],
	month: number
): boolean {
	if (frequency === 'monthly') return true;
	if (frequency === 'half-yearly') return month === 6 || month === 12;
	return month === 12;
}

function titleFrequency(frequency: LwfStateConfig['frequency']): string {
	return frequency
		.split('-')
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('-');
}

function buildLwfCsv(
	preparedSlips: PreparedSlip[],
	monthNumber: number
): string {
	return toCsv(
		LWF_HEADERS,
		preparedSlips.map((prepared) => {
			const stateFieldFound = findField(
				[prepared.snapshot],
				FIELD.employmentState
			);
			const workState =
				stateFieldFound.present && stateFieldFound.value != null
					? (
							stringField([prepared.snapshot], FIELD.employmentState) ?? ''
						).trim()
					: undefined;
			if (workState === undefined) {
				throw dataMissing(prepared.ref, ['employmentState']);
			}
			const config = LWF_STATE_CONFIG[workState];
			const lwfExempted =
				boolField([prepared.snapshot], FIELD.lwfExempted) === true;

			let frequency = '';
			let status: string;
			let employee = R(0);
			let employer = R(0);
			if (!config) {
				status = 'No LWF State';
			} else {
				frequency = titleFrequency(config.frequency);
				if (lwfExempted) {
					status = 'Exempted';
				} else if (isLwfDeductionMonth(config.frequency, monthNumber)) {
					status = 'Deducted';
					employee = R(prepared.evidence.lwfEmployeeAmount);
					employer = R(prepared.evidence.lwfEmployerAmount);
				} else {
					status = 'Non-Deduction Month';
				}
			}

			return [
				prepared.identity.employeeCode,
				(prepared.identity.department ?? '').trim(),
				(
					prepared.identity.designation ??
					prepared.identity.position ??
					''
				).trim(),
				workState,
				frequency,
				money(employee),
				money(employer),
				money(employee.plus(employer)),
				status,
				CURRENCY,
			];
		})
	);
}

// --- Entry point -------------------------------------------------------------------

/**
 * Format one statutory file for a month from finalized snapshot slips.
 *
 * `monthLabel` is YYYY-MM (used in filenames); `monthNumber` is 1-12 (used
 * only for LWF deduction-month status). Throws StatutoryExportError for any
 * missing/unreviewed snapshot data or an empty in-scope row set.
 */
export function formatStatutoryFile(
	format: StatutoryFormat,
	slips: readonly StatutorySlipInput[],
	monthLabel: string,
	monthNumber: number
): StatutoryFile {
	const prepared: PreparedSlip[] = [];
	for (const slip of slips) {
		const ready = prepareSlip(slip, format);
		if (ready) prepared.push(ready);
	}

	if (format === 'epf' || format === 'ecr') {
		const inScope = prepared.filter(isEpfInScope);
		if (inScope.length === 0) throw noRows(format);
		const rows = inScope.map(epfRowData);
		if (format === 'ecr') {
			const missingUan = rows
				.filter(({ prepared: slip }) => uanFor(slip) === '')
				.map(({ prepared: slip }) => slip.ref);
			if (missingUan.length > 0) {
				throw new StatutoryExportError(
					409,
					'statutory_uan_missing',
					`Universal Account Number is missing for ${missingUan.length} employee(s). Update the UAN on each Employee record (or the slip snapshot) before generating the ECR file: ${missingUan
						.map(
							(employee) =>
								`${employee.employeeCode} (${employee.employeeName})`
						)
						.join(', ')}.`,
					missingUan
				);
			}
			return {
				filename: `ECR_${monthLabel}.txt`,
				contentType: 'text/plain; charset=utf-8',
				body: buildEcrText(rows),
				rowCount: rows.length,
			};
		}
		return {
			filename: `EPF_Register_${monthLabel}.csv`,
			contentType: 'text/csv; charset=utf-8',
			body: buildEpfCsv(rows),
			rowCount: rows.length,
		};
	}

	if (prepared.length === 0) throw noRows(format);

	if (format === 'esi') {
		return {
			filename: `ESIC_Register_${monthLabel}.csv`,
			contentType: 'text/csv; charset=utf-8',
			body: buildEsiCsv(prepared),
			rowCount: prepared.length,
		};
	}

	return {
		filename: `LWF_Register_${monthLabel}.csv`,
		contentType: 'text/csv; charset=utf-8',
		body: buildLwfCsv(prepared, monthNumber),
		rowCount: prepared.length,
	};
}
