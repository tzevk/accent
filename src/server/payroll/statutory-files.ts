import Decimal from 'decimal.js';
import { add, div, mul, R, sub } from '@/lib/money';

/**
 * Pure statutory report/file formatting for Accent data (#501).
 *
 * Ports the pinned India Payroll (a9918501260e01e35138ae2d9af873b136ddc62e)
 * register row derivation and file exporters:
 * - EPF: `report/employee_provident_fund_register/...py` `get_data` +
 *   `get_ecr_file` (eleven `#~#` fields, no header), with the EPF wage
 *   ceilings from `epf.py` (`get_epf_wage_ceilings`, `cap_pf_wage`,
 *   `get_eps_wage`, `_epfo_round`).
 * - ESIC: `report/esic_register/...py` row split (`esi.get_esi_split`
 *   ceilings/rates) plus the paired JS CSV export.
 * - LWF: `report/lwf_register/...py` row derivation (pinned state table
 *   from `lwf.py`) plus the paired JS CSV export.
 *
 * ECR bytes are captured in `scripts/payroll/reference/expected.json`.
 * No ESIC/LWF CSV bytes were captured there; those formats are ported
 * from the pinned sources above and tested against hand-derived literals.
 *
 * Callers pass already-recorded slip/contribution evidence. This module
 * never queries, invents a UAN/name/wage, submits, or remits. Company/date
 * scope filtering and submitted-slip selection stay with the caller.
 */

export type StatutoryDecimalInput = string | number;
type Amount = ReturnType<typeof R>;

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function decimalRequired(value: unknown, label: string): Amount {
	if (value instanceof Decimal) return value;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			throw new Error(`Missing or invalid ${label}`);
		}
		return R(value);
	}
	if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
		throw new Error(`Missing or invalid ${label}`);
	}
	return R(value);
}

function nonNegativeDecimal(value: unknown, label: string): Amount {
	const amount = decimalRequired(value, label);
	if (amount.lt(0)) {
		throw new Error(`Invalid ${label}: must not be negative`);
	}
	return amount;
}

function booleanRequired(value: unknown, label: string): boolean {
	if (typeof value !== 'boolean') {
		throw new Error(`Missing or invalid ${label}`);
	}
	return value;
}

function stringIdRequired(value: unknown, label: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(`Missing or invalid ${label}`);
	}
	return value;
}

function optionalText(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** Frappe `flt(x, 2)` under the captured Commercial Rounding setting. */
function flt2(amount: Amount): Amount {
	return amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** EPFO half-up integer rounding (`epf._epfo_round`). */
function epfoRound(amount: Amount): Amount {
	const half = R('0.5');
	if (amount.gte(0)) return add(amount, half).floor();
	return sub(amount, half).ceil();
}

type CalendarDate = Readonly<{ ordinal: number; month: number }>;

function parseCalendarDate(value: unknown, label: string): CalendarDate {
	const match =
		typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
	if (!match) throw new Error(`Missing or invalid ${label}`);
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const millis = Date.UTC(year, month - 1, day);
	const date = new Date(millis);
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		throw new Error(`Missing or invalid ${label}`);
	}
	return { ordinal: millis / 86_400_000, month };
}

function optionalCalendarDate(
	value: unknown,
	label: string
): CalendarDate | null {
	if (value === null || value === undefined) return null;
	return parseCalendarDate(value, label);
}

// ── EPF register row + ECR file ───────────────────────────────────────

const EPF_PREVIOUS_CEILING = 15_000;
const EPF_REVISED_CEILING = 25_000;
const EPF_REVISED_ON_ORDINAL = Date.UTC(2026, 8, 17) / 86_400_000;
const EPS_RATE = R('0.0833');
const EMPLOYER_EPF_RATE = R('0.12');

export type EpfEcrEvidence = Readonly<{
	employeeId: string;
	/** String UAN (leading zeros are significant); missing blocks the ECR. */
	uan: string | null | undefined;
	/** Member name as per UAN; missing blocks the ECR. */
	pfName: string | null | undefined;
	grossWages: StatutoryDecimalInput;
	/** Sum of PF-wage earnings on the slip (Basic/DA/Retaining Allowance). */
	pfWage: StatutoryDecimalInput;
	employeeEpf: StatutoryDecimalInput;
	voluntaryPf: StatutoryDecimalInput;
	epfApplicable: boolean;
	contributeOnActualPfWage: boolean;
	periodStartDate: string;
	periodEndDate: string;
	dateOfJoining?: string | null;
	dateOfRelieving?: string | null;
	leaveWithoutPayDays: StatutoryDecimalInput;
	absentDays: StatutoryDecimalInput;
	paymentDays: StatutoryDecimalInput;
	totalWorkingDays: StatutoryDecimalInput;
	refundOfAdvances: StatutoryDecimalInput;
}>;

export type EpfRegisterRow = Readonly<{
	employeeId: string;
	uanNumber: string;
	pfName: string;
	grossWages: Amount;
	epfWages: Amount;
	epsWages: Amount;
	edliWages: Amount;
	employeeEpf: Amount;
	vpf: Amount;
	epsContribution: Amount;
	employerEpfDiff: Amount;
	ncpDays: Amount;
	refundOfAdvances: Amount;
}>;

type CeilingShare = Readonly<{ ceiling: number; share: Amount }>;

function ceilingShares(start: number, end: number): CeilingShare[] {
	if (start >= EPF_REVISED_ON_ORDINAL) {
		return [{ ceiling: EPF_REVISED_CEILING, share: R(1) }];
	}
	if (end < EPF_REVISED_ON_ORDINAL) {
		return [{ ceiling: EPF_PREVIOUS_CEILING, share: R(1) }];
	}
	const totalDays = end - start + 1;
	const revisedDays = end - EPF_REVISED_ON_ORDINAL + 1;
	return [
		{
			ceiling: EPF_PREVIOUS_CEILING,
			share: div(R(totalDays - revisedDays), R(totalDays)),
		},
		{
			ceiling: EPF_REVISED_CEILING,
			share: div(R(revisedDays), R(totalDays)),
		},
	];
}

function revisedShare(ceilings: readonly CeilingShare[]): Amount {
	return ceilings
		.filter(({ ceiling }) => ceiling === EPF_REVISED_CEILING)
		.reduce((sum, { share }) => add(sum, share), R(0));
}

/** Port of `get_epf_wage_ceilings`: service-window shares, capped at period. */
function epfWageCeilings(
	start: number,
	end: number,
	joining: CalendarDate | null,
	relieving: CalendarDate | null
): CeilingShare[] {
	const period = ceilingShares(start, end);
	let serviceStart = start;
	let serviceEnd = end;
	if (joining && start < joining.ordinal && joining.ordinal <= end) {
		serviceStart = joining.ordinal;
	}
	if (relieving && start <= relieving.ordinal && relieving.ordinal < end) {
		serviceEnd = relieving.ordinal;
	}
	const service = ceilingShares(serviceStart, serviceEnd);
	return revisedShare(service).gt(revisedShare(period)) ? period : service;
}

function capPfWage(pfWage: Amount, ceilings: readonly CeilingShare[]): Amount {
	return flt2(
		ceilings.reduce(
			(sum, { ceiling, share }) =>
				add(sum, mul(Decimal.min(pfWage, R(ceiling)), share)),
			R(0)
		)
	);
}

function epsWage(pfWage: Amount, ceilings: readonly CeilingShare[]): Amount {
	return flt2(
		ceilings
			.filter(({ ceiling }) => pfWage.lte(ceiling))
			.reduce((sum, { share }) => add(sum, mul(pfWage, share)), R(0))
	);
}

export function buildEpfRegisterRow(
	evidence: EpfEcrEvidence
): EpfRegisterRow | null {
	if (!evidence || typeof evidence !== 'object') {
		throw new Error('Missing or invalid EPF evidence');
	}
	const employeeId = stringIdRequired(evidence.employeeId, 'employee id');
	const epfApplicable = booleanRequired(
		evidence.epfApplicable,
		'EPF applicable flag'
	);
	const contributeOnActual = booleanRequired(
		evidence.contributeOnActualPfWage,
		'contribute on actual PF wage flag'
	);
	// The register drops slips whose assignment is not EPF-applicable.
	if (!epfApplicable) return null;

	const grossWages = nonNegativeDecimal(evidence.grossWages, 'gross wages');
	const pfWage = nonNegativeDecimal(evidence.pfWage, 'pf wage');
	const employeeEpf = nonNegativeDecimal(
		evidence.employeeEpf,
		'employee EPF contribution'
	);
	const vpf = nonNegativeDecimal(
		evidence.voluntaryPf,
		'voluntary PF contribution'
	);
	const refundOfAdvances = nonNegativeDecimal(
		evidence.refundOfAdvances,
		'refund of advances'
	);
	const start = parseCalendarDate(
		evidence.periodStartDate,
		'period start date'
	);
	const end = parseCalendarDate(evidence.periodEndDate, 'period end date');
	if (end.ordinal < start.ordinal) {
		throw new Error('Missing or invalid period end date: before period start');
	}
	const joining = optionalCalendarDate(
		evidence.dateOfJoining,
		'date of joining'
	);
	const relieving = optionalCalendarDate(
		evidence.dateOfRelieving,
		'date of relieving'
	);
	const leaveWithoutPayDays = nonNegativeDecimal(
		evidence.leaveWithoutPayDays,
		'leave without pay days'
	);
	const absentDays = nonNegativeDecimal(evidence.absentDays, 'absent days');
	const paymentDays = nonNegativeDecimal(evidence.paymentDays, 'payment days');
	const totalWorkingDays = nonNegativeDecimal(
		evidence.totalWorkingDays,
		'total working days'
	);

	const ceilings = epfWageCeilings(
		start.ordinal,
		end.ordinal,
		joining,
		relieving
	);
	const pfWageCapped = capPfWage(pfWage, ceilings);
	const epfBase = contributeOnActual ? pfWage : pfWageCapped;
	const epsWages = epsWage(pfWage, ceilings);
	const epsContribution = epfoRound(mul(epsWages, EPS_RATE));
	const employerTotal = epfoRound(mul(epfBase, EMPLOYER_EPF_RATE));
	const employerEpfDiff = sub(employerTotal, epsContribution).gt(0)
		? sub(employerTotal, epsContribution)
		: R(0);

	let ncpDays = add(leaveWithoutPayDays, absentDays);
	if (ncpDays.isZero()) {
		const derived = sub(totalWorkingDays, paymentDays);
		ncpDays = derived.gt(0) ? derived : R(0);
	}

	return {
		employeeId,
		uanNumber: optionalText(evidence.uan),
		pfName: optionalText(evidence.pfName),
		grossWages,
		epfWages: epfBase,
		epsWages,
		edliWages: pfWageCapped,
		employeeEpf,
		vpf,
		epsContribution,
		employerEpfDiff,
		ncpDays,
		refundOfAdvances,
	};
}

export type EcrFilters = Readonly<{
	company?: string | null;
	month?: string | null;
	year?: string | null;
	contributionPeriod?: string | null;
	multiCompanyEnabled?: boolean;
}>;

export type EcrFile = Readonly<{
	filename: string;
	content: string;
	rowCount: number;
}>;

/** Upstream `_fmt_int`: Python `round()` to whole rupees (half-even). */
function fmtInt(amount: Amount): string {
	return amount.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toFixed(0);
}

function ecrFilename(filters: EcrFilters): string {
	const parts = ['ECR'];
	const company = optionalText(filters.company);
	if (company) parts.push(company.replace(/ /g, '_'));
	const contributionPeriod = optionalText(filters.contributionPeriod);
	const month = optionalText(filters.month);
	const year = optionalText(filters.year);
	if (contributionPeriod) {
		parts.push(contributionPeriod.replace(/ /g, '_'));
	} else if (month) {
		parts.push(month);
	}
	if (year) parts.push(year);
	return `${parts.join('_')}.txt`;
}

export function buildEcrFile(
	evidenceRows: readonly EpfEcrEvidence[],
	filters: EcrFilters
): EcrFile {
	if (!Array.isArray(evidenceRows)) {
		throw new Error('Missing or invalid EPF evidence rows');
	}
	const activeFilters: EcrFilters = filters ?? {};
	if (activeFilters.multiCompanyEnabled === true && !activeFilters.company) {
		throw new Error(
			'Select a Company before generating the ECR file: multi-company payroll is enabled'
		);
	}
	const rows = evidenceRows
		.map((evidence) => buildEpfRegisterRow(evidence))
		.filter((row): row is EpfRegisterRow => row !== null);

	const missingUan = rows.filter((row) => row.uanNumber.trim() === '');
	if (missingUan.length > 0) {
		throw new Error(
			`Universal Account Number is missing for ${missingUan.length} employee(s): ${missingUan.map((row) => row.employeeId).join(', ')}`
		);
	}
	const missingName = rows.filter((row) => row.pfName.trim() === '');
	if (missingName.length > 0) {
		throw new Error(
			`Missing member name for employee(s): ${missingName.map((row) => row.employeeId).join(', ')}`
		);
	}

	const lines = rows.map((row) =>
		[
			row.uanNumber,
			row.pfName.toUpperCase(),
			fmtInt(row.grossWages),
			fmtInt(row.epfWages),
			fmtInt(row.epsWages),
			fmtInt(row.edliWages),
			fmtInt(add(row.employeeEpf, row.vpf)),
			fmtInt(row.epsContribution),
			fmtInt(row.employerEpfDiff),
			fmtInt(row.ncpDays),
			fmtInt(row.refundOfAdvances),
		].join('#~#')
	);

	return {
		filename: ecrFilename(activeFilters),
		content: lines.join('\n'),
		rowCount: lines.length,
	};
}

// ── ESIC register row + CSV ───────────────────────────────────────────

const ESI_EMPLOYEE_RATE = R('0.0075');
const ESI_EMPLOYER_RATE = R('0.0325');
const ESI_WAGE_CEILING = 21_000;
const ESI_WAGE_CEILING_DISABILITY = 25_000;

export type EsicRegisterEvidence = Readonly<{
	employeeId: string;
	esicCardNo?: string | null;
	department?: string | null;
	designation?: string | null;
	/** ESI wages actually paid (Basic/DA/Retaining Allowance sum). */
	esiWages: StatutoryDecimalInput;
	/** Full-cycle ESI wages; coverage is judged on this figure. */
	fullCycleEsiWages: StatutoryDecimalInput;
	isPersonWithDisability: boolean;
}>;

export type EsicCoverageStatus = 'Covered' | 'PwD' | 'Exempt';

export type EsicRegisterRow = Readonly<{
	employeeId: string;
	esicCardNo: string;
	department: string;
	designation: string;
	grossWages: Amount;
	employeeContribution: Amount;
	employerContribution: Amount;
	totalContribution: Amount;
	coverageStatus: EsicCoverageStatus;
}>;

export function buildEsicRegisterRow(
	evidence: EsicRegisterEvidence
): EsicRegisterRow {
	if (!evidence || typeof evidence !== 'object') {
		throw new Error('Missing or invalid ESIC evidence');
	}
	const employeeId = stringIdRequired(evidence.employeeId, 'employee id');
	const esiWages = nonNegativeDecimal(evidence.esiWages, 'ESI wages');
	const fullCycleEsiWages = nonNegativeDecimal(
		evidence.fullCycleEsiWages,
		'full-cycle ESI wages'
	);
	const isPersonWithDisability = booleanRequired(
		evidence.isPersonWithDisability,
		'person with disability flag'
	);

	const ceiling = isPersonWithDisability
		? ESI_WAGE_CEILING_DISABILITY
		: ESI_WAGE_CEILING;
	const covered = fullCycleEsiWages.lte(ceiling) && esiWages.gt(0);
	const employeeContribution = covered
		? flt2(mul(esiWages, ESI_EMPLOYEE_RATE))
		: R(0);
	const employerContribution = covered
		? flt2(mul(esiWages, ESI_EMPLOYER_RATE))
		: R(0);
	const coverageStatus: EsicCoverageStatus = fullCycleEsiWages.gt(ceiling)
		? 'Exempt'
		: isPersonWithDisability
			? 'PwD'
			: 'Covered';

	return {
		employeeId,
		esicCardNo: optionalText(evidence.esicCardNo),
		department: optionalText(evidence.department),
		designation: optionalText(evidence.designation),
		grossWages: esiWages,
		employeeContribution,
		employerContribution,
		totalContribution: flt2(add(employeeContribution, employerContribution)),
		coverageStatus,
	};
}

// ── LWF register row + CSV ────────────────────────────────────────────

type LwfFrequency = 'monthly' | 'half-yearly' | 'annual';
type LwfStateConfig = Readonly<{
	employee: string;
	employer: string;
	frequency: LwfFrequency;
}>;

/** Pinned `lwf.py` LWF_STATE_CONFIG (May 2026), amounts in rupees. */
const LWF_STATE_CONFIG = new Map<string, LwfStateConfig>([
	['Haryana', { employee: '34', employer: '68', frequency: 'monthly' }],
	['Kerala', { employee: '50', employer: '50', frequency: 'monthly' }],
	['Punjab', { employee: '5', employer: '20', frequency: 'monthly' }],
	['Chandigarh', { employee: '5', employer: '20', frequency: 'monthly' }],
	[
		'Chhattisgarh',
		{ employee: '15', employer: '45', frequency: 'half-yearly' },
	],
	['Delhi', { employee: '0.75', employer: '2.25', frequency: 'half-yearly' }],
	['Goa', { employee: '60', employer: '180', frequency: 'half-yearly' }],
	['Gujarat', { employee: '6', employer: '12', frequency: 'half-yearly' }],
	[
		'Madhya Pradesh',
		{ employee: '10', employer: '30', frequency: 'half-yearly' },
	],
	['Maharashtra', { employee: '25', employer: '75', frequency: 'half-yearly' }],
	['Odisha', { employee: '20', employer: '40', frequency: 'half-yearly' }],
	['West Bengal', { employee: '3', employer: '30', frequency: 'half-yearly' }],
	['Andhra Pradesh', { employee: '30', employer: '70', frequency: 'annual' }],
	['Karnataka', { employee: '50', employer: '100', frequency: 'annual' }],
	['Tamil Nadu', { employee: '20', employer: '40', frequency: 'annual' }],
	['Telangana', { employee: '2', employer: '5', frequency: 'annual' }],
]);

export type LwfRegisterEvidence = Readonly<{
	employeeId: string;
	department?: string | null;
	designation?: string | null;
	workState?: string | null;
	lwfExempted: boolean;
	periodStartDate: string;
}>;

export type LwfDeductionStatus =
	| 'Deducted'
	| 'Non-Deduction Month'
	| 'Exempted'
	| 'No LWF State';

export type LwfRegisterRow = Readonly<{
	employeeId: string;
	department: string;
	designation: string;
	workState: string;
	frequency: string;
	employeeLwf: Amount;
	employerLwf: Amount;
	totalLwf: Amount;
	deductionStatus: LwfDeductionStatus;
}>;

function titleFrequency(frequency: LwfFrequency): string {
	return frequency
		.split('-')
		.map(
			(part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`
		)
		.join('-');
}

function isDeductionMonth(frequency: LwfFrequency, month: number): boolean {
	if (frequency === 'monthly') return true;
	if (frequency === 'half-yearly') return month === 6 || month === 12;
	if (frequency === 'annual') return month === 12;
	return false;
}

export function buildLwfRegisterRow(
	evidence: LwfRegisterEvidence
): LwfRegisterRow {
	if (!evidence || typeof evidence !== 'object') {
		throw new Error('Missing or invalid LWF evidence');
	}
	const employeeId = stringIdRequired(evidence.employeeId, 'employee id');
	const lwfExempted = booleanRequired(
		evidence.lwfExempted,
		'LWF exempted flag'
	);
	const periodStart = parseCalendarDate(
		evidence.periodStartDate,
		'period start date'
	);
	const workState = optionalText(evidence.workState);
	const base = {
		employeeId,
		department: optionalText(evidence.department),
		designation: optionalText(evidence.designation),
		workState,
		employeeLwf: R(0),
		employerLwf: R(0),
		totalLwf: R(0),
	};
	const stateConfig = workState ? LWF_STATE_CONFIG.get(workState) : undefined;
	if (!stateConfig) {
		return {
			...base,
			frequency: '',
			deductionStatus: 'No LWF State',
		};
	}
	const frequency = titleFrequency(stateConfig.frequency);
	if (lwfExempted) {
		return { ...base, frequency, deductionStatus: 'Exempted' };
	}
	if (!isDeductionMonth(stateConfig.frequency, periodStart.month)) {
		return { ...base, frequency, deductionStatus: 'Non-Deduction Month' };
	}
	const employeeLwf = flt2(R(stateConfig.employee));
	const employerLwf = flt2(R(stateConfig.employer));
	return {
		...base,
		frequency,
		employeeLwf,
		employerLwf,
		totalLwf: flt2(add(employeeLwf, employerLwf)),
		deductionStatus: 'Deducted',
	};
}

// ── CSV exporters (pinned register JS) ────────────────────────────────

export type StatutoryCsvOptions = Readonly<{
	company?: string | null;
	month?: string | null;
	year?: string | null;
}>;

export type StatutoryCsvFile = Readonly<{
	filename: string;
	content: string;
	rowCount: number;
}>;

function registerCsvFilename(
	prefix: string,
	defaultCompany: string,
	options: StatutoryCsvOptions
): string {
	const company = optionalText(options.company) || defaultCompany;
	const month = optionalText(options.month);
	const year = optionalText(options.year);
	return `${prefix}_${company}_${month}_${year}.csv`.replace(/\s+/g, '_');
}

/** JS `flt(x, 2)` rendered by join: 2dp half-up, insignificant zeros dropped. */
function csvAmount(value: unknown, label: string): string {
	const rounded = flt2(decimalRequired(value, label));
	if (rounded.isZero()) return '0';
	return rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function quotedCsvField(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

export function formatEsicRegisterCsv(
	rows: readonly EsicRegisterRow[],
	options: StatutoryCsvOptions = {}
): StatutoryCsvFile {
	if (!Array.isArray(rows) || rows.length === 0) {
		throw new Error('No ESIC data to export');
	}
	const activeOptions: StatutoryCsvOptions = options ?? {};
	const headers = [
		'Employee',
		'ESIC IP Number',
		'Gross Wages',
		'Employee Contribution (0.75%)',
		'Employer Contribution (3.25%)',
		'Total Contribution (4%)',
		'Coverage Status',
	];
	const lines = rows.map((row) => {
		if (!row || typeof row !== 'object') {
			throw new Error('Missing or invalid ESIC register row');
		}
		return [
			stringIdRequired(row.employeeId, 'employee id'),
			optionalText(row.esicCardNo),
			csvAmount(row.grossWages, 'ESI gross wages'),
			csvAmount(row.employeeContribution, 'employee ESI contribution'),
			csvAmount(row.employerContribution, 'employer ESI contribution'),
			csvAmount(row.totalContribution, 'total ESI contribution'),
			optionalText(row.coverageStatus),
		].join(',');
	});
	return {
		filename: registerCsvFilename('ESIC_Register', 'ESIC', activeOptions),
		content: [headers.join(','), ...lines].join('\n'),
		rowCount: lines.length,
	};
}

export function formatLwfRegisterCsv(
	rows: readonly LwfRegisterRow[],
	options: StatutoryCsvOptions = {}
): StatutoryCsvFile {
	if (!Array.isArray(rows) || rows.length === 0) {
		throw new Error('No LWF data to export');
	}
	const activeOptions: StatutoryCsvOptions = options ?? {};
	const headers = [
		'Employee',
		'Department',
		'Designation',
		'Work State',
		'LWF Frequency',
		'Employee LWF (₹)',
		'Employer LWF (₹)',
		'Total LWF (₹)',
		'Deduction Status',
	];
	const lines = rows.map((row) => {
		if (!row || typeof row !== 'object') {
			throw new Error('Missing or invalid LWF register row');
		}
		return [
			stringIdRequired(row.employeeId, 'employee id'),
			quotedCsvField(optionalText(row.department)),
			quotedCsvField(optionalText(row.designation)),
			quotedCsvField(optionalText(row.workState)),
			optionalText(row.frequency),
			csvAmount(row.employeeLwf, 'employee LWF'),
			csvAmount(row.employerLwf, 'employer LWF'),
			csvAmount(row.totalLwf, 'total LWF'),
			optionalText(row.deductionStatus),
		].join(',');
	});
	return {
		filename: registerCsvFilename('LWF_Register', 'LWF', activeOptions),
		content: [headers.join(','), ...lines].join('\n'),
		rowCount: lines.length,
	};
}
