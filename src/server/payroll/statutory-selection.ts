import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import {
	previousSalaryDay,
	salaryPeriodBounds,
} from '@/lib/salary-profile-timeline';
import {
	PINNED_INDIA_TAX_SLABS,
	type IndiaTaxSlabDefinition,
} from './india-income-tax';
import {
	derivePayrollPeriodFactor,
	type ExplicitCalendarDateEvidence,
	type PayrollPeriodFactorBlockerCode,
	type PayrollPeriodFactorResult,
} from './payroll-period-factor';
import type { StatutoryIncomeTaxEvidenceInput } from './statutory-inputs';

/**
 * Reviewed statutory tax selection (#501, ADR-0040): the stored choice that
 * tells preview/generation which dated tax slab, taxable earning codes, TDS
 * component, precision, payment-days dependence, and component-name mapping
 * apply to a company for a payroll month. Before this seam those values were
 * caller-invented at every call site.
 *
 * Storage is the separate `payroll_statutory_selections` table (empty until a
 * row is recorded; starts empty, no seed). Attribution mirrors the
 * statutory-evidence reviewed-meta pattern (reviewed_by / reviewed_at /
 * version / review_history on the row) rather than the payroll audit log, so
 * recording a selection needs no audit-enum widening and touches no existing
 * table. The legacy `employee_salary_profile` table is never read or written.
 *
 * Payroll Period evidence must be explicit. The company's verified Payroll
 * Period start/end are recorded explicitly on the selection row itself
 * (`payroll_period_start_date` / `payroll_period_end_date`, both required and
 * range-validated at write time): they are the reader's default period
 * evidence when a caller omits `payrollPeriod`. Pinned-bench proof (HRMS
 * 1b2d7e03): the `Payroll Period` doctype declares company, start_date and
 * end_date all `reqd: 1` with no default value, `validate()` only checks the
 * range and per-company overlap, and `get_payroll_period` resolves a slip's
 * period by containment with no fallback record. The onboarding step is
 * literally "Create Payroll Period". So there is no bench default Apr–Mar
 * window to derive from: without explicit period evidence (caller-supplied,
 * or the selected company's persisted period) this resolver blocks
 * (`payroll_period_missing` / `_unavailable`) instead of inventing
 * fiscal-year boundaries. The remaining-sub-periods count itself always
 * comes from `derivePayrollPeriodFactor` (Monthly only).
 */

// ── Stored row and normalized terms ─────────────────────────────────────

export type StoredPayrollStatutorySelectionRow = Readonly<{
	id: number;
	companyKey: string;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	payrollPeriodStartDate: string | null;
	payrollPeriodEndDate: string | null;
	taxSlabName: unknown;
	taxableEarningCodes: unknown;
	tdsComponentCode: unknown;
	tdsPrecision: unknown;
	tdsDependsOnPaymentDays: unknown;
	componentNames: unknown;
	reviewedBy: number | null;
	reviewedAt: string | null;
	version: number;
}>;

export type PayrollStatutorySelectionTerms = Readonly<{
	companyKey: string;
	payrollPeriodStartDate: string;
	payrollPeriodEndDate: string;
	taxSlabName: string;
	taxableEarningCodes: readonly string[];
	tdsComponentCode: string;
	tdsPrecision: number;
	tdsDependsOnPaymentDays: boolean;
	componentNames: Readonly<Record<string, string>>;
}>;

const CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Same reserved calculation context fields the component calculator refuses
// as component codes (payment_days, total_working_days, gross_pay,
// leave_without_pay); the statutory pipeline refuses the first three for the
// TDS code, and this seam refuses all four for every code it stores.
const RESERVED_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
	'leave_without_pay',
]);

function isUsableCode(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		CODE_PATTERN.test(value) &&
		!RESERVED_CODES.has(value)
	);
}

function parseCodeList(value: unknown): readonly string[] | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	if (!value.every(isUsableCode)) return null;
	if (new Set(value).size !== value.length) return null;
	return [...value];
}

function parseComponentNames(
	value: unknown
): Readonly<Record<string, string>> | null {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return null;
	}
	const entries = Object.entries(value as Record<string, unknown>);
	const names: Record<string, string> = {};
	const seenValues = new Set<string>();
	for (const [code, name] of entries) {
		if (!isUsableCode(code)) return null;
		if (typeof name !== 'string' || name.trim() === '' || name.length > 100) {
			return null;
		}
		const trimmed = name.trim();
		if (seenValues.has(trimmed)) return null;
		seenValues.add(trimmed);
		names[code] = trimmed;
	}
	return names;
}

function parseStoredBoolean(value: unknown): boolean | null {
	if (value === true || value === 1 || value === '1') return true;
	if (value === false || value === 0 || value === '0') return false;
	return null;
}

function parsePrecision(value: unknown): number | null {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
				? Number(value.trim())
				: Number.NaN;
	return Number.isInteger(parsed) && parsed >= 0 && parsed <= 6 ? parsed : null;
}

/** Validates one stored row's terms; returns the invalid field names. */
function validateSelectionTerms(row: StoredPayrollStatutorySelectionRow): {
	terms: PayrollStatutorySelectionTerms | null;
	fields: readonly string[];
} {
	const fields: string[] = [];
	const companyKey =
		typeof row.companyKey === 'string' ? row.companyKey.trim() : '';
	if (companyKey === '') fields.push('companyKey');
	if (!isValidDay(row.payrollPeriodStartDate)) {
		fields.push('payrollPeriodStartDate');
	}
	if (!isValidDay(row.payrollPeriodEndDate)) {
		fields.push('payrollPeriodEndDate');
	} else if (
		isValidDay(row.payrollPeriodStartDate) &&
		row.payrollPeriodEndDate < row.payrollPeriodStartDate
	) {
		fields.push('payrollPeriodEndDate');
	}
	const taxSlabName =
		typeof row.taxSlabName === 'string' ? row.taxSlabName.trim() : '';
	if (
		taxSlabName === '' ||
		!Object.prototype.hasOwnProperty.call(PINNED_INDIA_TAX_SLABS, taxSlabName)
	) {
		fields.push('taxSlabName');
	}
	const taxableEarningCodes = parseCodeList(row.taxableEarningCodes);
	if (taxableEarningCodes === null) fields.push('taxableEarningCodes');
	const tdsComponentCode = isUsableCode(row.tdsComponentCode)
		? row.tdsComponentCode
		: null;
	if (tdsComponentCode === null) fields.push('tdsComponentCode');
	if (
		tdsComponentCode !== null &&
		taxableEarningCodes?.includes(tdsComponentCode)
	) {
		fields.push('tdsComponentCode');
	}
	const tdsPrecision = parsePrecision(row.tdsPrecision);
	if (tdsPrecision === null) fields.push('tdsPrecision');
	const tdsDependsOnPaymentDays = parseStoredBoolean(
		row.tdsDependsOnPaymentDays
	);
	if (tdsDependsOnPaymentDays === null) {
		fields.push('tdsDependsOnPaymentDays');
	}
	const componentNames = parseComponentNames(row.componentNames);
	if (componentNames === null) fields.push('componentNames');
	if (fields.length > 0) return { terms: null, fields };
	return {
		terms: {
			companyKey,
			payrollPeriodStartDate: row.payrollPeriodStartDate!,
			payrollPeriodEndDate: row.payrollPeriodEndDate!,
			taxSlabName,
			taxableEarningCodes: taxableEarningCodes!,
			tdsComponentCode: tdsComponentCode!,
			tdsPrecision: tdsPrecision!,
			tdsDependsOnPaymentDays: tdsDependsOnPaymentDays!,
			componentNames: componentNames!,
		},
		fields,
	};
}

// ── Pure resolver ─────────────────────────────────────────────────────────

export type PayrollPeriodEvidence =
	| Readonly<{
			state: 'explicit';
			startDate: string;
			endDate: string;
			/** Recorded upstream frequency; Accent derives Monthly only (default). */
			frequency?: string;
	  }>
	| Readonly<{ state: 'missing' }>
	| Readonly<{ state: 'unavailable' }>;

export type PayrollStatutorySelectionResolverInput = Readonly<{
	/** Payroll month as `YYYY-MM`; the slip period is derived from it. */
	month: string;
	/** Explicit company identity. Omit to resolve only an unambiguous cover. */
	companyKey?: string | null;
	joiningDate: ExplicitCalendarDateEvidence;
	relievingDate: ExplicitCalendarDateEvidence;
	/**
	 * Explicit Payroll Period evidence from the caller. Omit (undefined) to
	 * consume the selected company's persisted period from its covering
	 * selection row; an explicit `missing`/`unavailable` still blocks by
	 * name, and no period is ever derived (no Apr–Mar default).
	 */
	payrollPeriod?: PayrollPeriodEvidence;
}>;

export type PayrollStatutorySelectionEvidence =
	| Readonly<{
			state: 'read';
			rows: readonly StoredPayrollStatutorySelectionRow[];
	  }>
	| Readonly<{ state: 'unavailable' }>;

export type PayrollStatutorySelectionBlockerCode =
	| 'invalid-month'
	| 'company_key_invalid'
	| 'selection_unavailable'
	| 'selection_missing'
	| 'selection_ambiguous'
	| 'selection_unreviewed'
	| 'selection_invalid'
	| 'tax_slab_unknown'
	| 'tax_slab_disabled'
	| 'tax_slab_not_effective'
	| 'payroll_period_missing'
	| 'payroll_period_unavailable'
	| 'period_factor_blocked';

export type PayrollStatutorySelectionBlocker = Readonly<{
	code: PayrollStatutorySelectionBlockerCode;
	message: string;
	field?: string;
	recordId?: number;
	recordIds?: readonly number[];
	periodFactorCode?: PayrollPeriodFactorBlockerCode;
}>;

export type PayrollStatutorySelectionProvenance = Readonly<{
	id: number;
	version: number;
	companyKey: string;
	effectiveFrom: string;
	effectiveTo: string | null;
	payrollPeriodStartDate: string;
	payrollPeriodEndDate: string;
	taxSlabName: string;
	reviewedBy: number;
	reviewedAt: string;
}>;

export type PayrollStatutorySelectionResolution =
	| Readonly<{
			kind: 'ready';
			companyKey: string;
			/** Ready to pass as `incomeTax` to statutory-inputs / preview. */
			incomeTax: Extract<
				StatutoryIncomeTaxEvidenceInput,
				{ kind: 'configured' }
			>;
			componentNames: Readonly<Record<string, string>>;
			selection: PayrollStatutorySelectionProvenance;
			payrollPeriod: Readonly<{
				startDate: string;
				endDate: string;
				frequency: 'Monthly';
			}>;
			periodFactor: Extract<PayrollPeriodFactorResult, { kind: 'calculated' }>;
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly PayrollStatutorySelectionBlocker[];
	  }>;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidDay(value: unknown): value is string {
	if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false;
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	const probe = new Date(Date.UTC(year, month - 1, day));
	return (
		probe.getUTCFullYear() === year &&
		probe.getUTCMonth() === month - 1 &&
		probe.getUTCDate() === day
	);
}

function rowDatesInvalid(
	row: StoredPayrollStatutorySelectionRow
): readonly string[] {
	const fields: string[] = [];
	if (!isValidDay(row.effectiveFrom)) fields.push('effectiveFrom');
	if (row.effectiveTo !== null && !isValidDay(row.effectiveTo)) {
		fields.push('effectiveTo');
	}
	if (
		isValidDay(row.effectiveFrom) &&
		isValidDay(row.effectiveTo) &&
		row.effectiveTo < row.effectiveFrom
	) {
		fields.push('effectiveTo');
	}
	if (!isValidDay(row.payrollPeriodStartDate)) {
		fields.push('payrollPeriodStartDate');
	}
	if (!isValidDay(row.payrollPeriodEndDate)) {
		fields.push('payrollPeriodEndDate');
	} else if (
		isValidDay(row.payrollPeriodStartDate) &&
		row.payrollPeriodEndDate < row.payrollPeriodStartDate
	) {
		fields.push('payrollPeriodEndDate');
	}
	return fields;
}

function covers(
	row: StoredPayrollStatutorySelectionRow,
	asOf: string
): boolean {
	return (
		isValidDay(row.effectiveFrom) &&
		row.effectiveFrom <= asOf &&
		(row.effectiveTo === null ||
			(isValidDay(row.effectiveTo) && asOf <= row.effectiveTo))
	);
}

/**
 * Pure resolution over stored selection rows. Explicit `companyKey` wins;
 * without one the selection is usable only when exactly one row covers the
 * slip start across all keys — never guessed. Remaining sub-periods come
 * from `derivePayrollPeriodFactor` and its blockers propagate verbatim.
 */
export function resolvePayrollStatutorySelection(
	evidence: PayrollStatutorySelectionEvidence,
	input: PayrollStatutorySelectionResolverInput
): PayrollStatutorySelectionResolution {
	const blockers: PayrollStatutorySelectionBlocker[] = [];

	let slipPeriod: Readonly<{ startDate: string; endDate: string }> | null =
		null;
	try {
		const bounds = salaryPeriodBounds(input.month);
		slipPeriod = { startDate: bounds.start, endDate: bounds.end };
	} catch {
		blockers.push({
			code: 'invalid-month',
			field: 'month',
			message: `The payroll month "${String(input.month)}" is not a valid YYYY-MM month.`,
		});
	}

	// Payroll period factor, applied after selection resolution below so an
	// omitted caller period can consume the selected company's persisted
	// period. Both stages still report in one pass; no explicit period
	// evidence (caller or persisted), no derivation.
	let periodFactor: Extract<
		PayrollPeriodFactorResult,
		{ kind: 'calculated' }
	> | null = null;
	const applyPeriodEvidence = (periodEvidence: PayrollPeriodEvidence) => {
		if (!periodEvidence || periodEvidence.state === 'missing') {
			blockers.push({
				code: 'payroll_period_missing',
				field: 'payrollPeriod',
				message:
					'No explicit Payroll Period evidence was supplied. A Payroll Period is a recorded company record with its own start and end dates (no bench default), so supply it explicitly instead of deriving fiscal-year boundaries.',
			});
		} else if (periodEvidence.state === 'unavailable') {
			blockers.push({
				code: 'payroll_period_unavailable',
				field: 'payrollPeriod',
				message:
					'The Payroll Period evidence is unavailable: resolve the failed read before deriving remaining sub-periods.',
			});
		} else if (periodEvidence.state !== 'explicit') {
			blockers.push({
				code: 'payroll_period_missing',
				field: 'payrollPeriod',
				message: 'The Payroll Period evidence state is not recognized.',
			});
		} else if (slipPeriod) {
			const factor = derivePayrollPeriodFactor({
				payrollPeriodStartDate: periodEvidence.startDate,
				payrollPeriodEndDate: periodEvidence.endDate,
				slipPeriodStartDate: slipPeriod.startDate,
				slipPeriodEndDate: slipPeriod.endDate,
				payrollFrequency: periodEvidence.frequency ?? 'Monthly',
				joiningDate: input.joiningDate ?? { state: 'missing' },
				relievingDate: input.relievingDate ?? { state: 'missing' },
			});
			if (factor.kind === 'calculated') {
				return factor;
			}
			for (const blocker of factor.blockers) {
				blockers.push({
					code: 'period_factor_blocked',
					field: blocker.field,
					periodFactorCode: blocker.code,
					message: blocker.message,
				});
			}
		}
		return null;
	};

	// Selection resolution.
	let terms: PayrollStatutorySelectionTerms | null = null;
	let provenance: PayrollStatutorySelectionProvenance | null = null;
	let taxSlab: IndiaTaxSlabDefinition | null = null;

	if (!evidence || evidence.state === 'unavailable') {
		blockers.push({
			code: 'selection_unavailable',
			message: 'Recorded statutory selections could not be read.',
		});
	} else if (slipPeriod) {
		const explicitKey =
			input.companyKey === undefined || input.companyKey === null
				? null
				: input.companyKey.trim();
		if (explicitKey === '') {
			blockers.push({
				code: 'company_key_invalid',
				field: 'companyKey',
				message:
					'The company key is empty: supply the company identity explicitly or omit it.',
			});
		}
		const candidates =
			explicitKey === null || explicitKey === ''
				? evidence.rows
				: evidence.rows.filter(
						(row) =>
							typeof row.companyKey === 'string' &&
							row.companyKey.trim() === explicitKey
					);
		const malformedDateRow = candidates.find(
			(row) => rowDatesInvalid(row).length > 0
		);
		if (malformedDateRow) {
			const fields = rowDatesInvalid(malformedDateRow);
			blockers.push({
				code: 'selection_invalid',
				field: fields[0],
				recordId: malformedDateRow.id,
				message: `Stored statutory selection #${malformedDateRow.id} has invalid effective or Payroll Period dates (${fields.join(', ')}), so coverage cannot be proven.`,
			});
		} else {
			const covering = candidates.filter((row) =>
				covers(row, slipPeriod.startDate)
			);
			if (covering.length === 0) {
				blockers.push({
					code: 'selection_missing',
					message:
						explicitKey !== null && explicitKey !== ''
							? `No statutory selection for company "${explicitKey}" covers ${slipPeriod.startDate}. Record one explicitly before calculating income tax.`
							: `No statutory selection covers ${slipPeriod.startDate}. Record one explicitly before calculating income tax.`,
				});
			} else if (covering.length > 1) {
				const recordIds = covering.map(({ id }) => id).sort((a, b) => a - b);
				blockers.push({
					code: 'selection_ambiguous',
					recordIds,
					message: `Multiple statutory selections cover ${slipPeriod.startDate} (#${recordIds.join(', #')}). Record one effective range per company and date.`,
				});
			} else {
				const row = covering[0]!;
				if (row.reviewedBy === null || row.reviewedAt === null) {
					blockers.push({
						code: 'selection_unreviewed',
						recordId: row.id,
						message: `Statutory selection #${row.id} is not reviewed. Review it before calculating income tax.`,
					});
				} else {
					const validated = validateSelectionTerms(row);
					if (validated.terms === null || validated.fields.length > 0) {
						const fields = validated.fields;
						// A stored name outside the pinned set is its own named blocker.
						const slabName =
							typeof row.taxSlabName === 'string' ? row.taxSlabName.trim() : '';
						if (
							fields.includes('taxSlabName') &&
							slabName !== '' &&
							!Object.prototype.hasOwnProperty.call(
								PINNED_INDIA_TAX_SLABS,
								slabName
							)
						) {
							blockers.push({
								code: 'tax_slab_unknown',
								field: 'taxSlabName',
								recordId: row.id,
								message: `Statutory selection #${row.id} names tax slab "${slabName}", which is not a pinned India Payroll slab.`,
							});
						}
						blockers.push({
							code: 'selection_invalid',
							recordId: row.id,
							message: `Statutory selection #${row.id} is invalid (${fields.join(', ')}).`,
						});
					} else {
						terms = validated.terms!;
						provenance = {
							id: row.id,
							version: row.version,
							companyKey: validated.terms!.companyKey,
							effectiveFrom: row.effectiveFrom!,
							effectiveTo: row.effectiveTo,
							payrollPeriodStartDate: validated.terms.payrollPeriodStartDate,
							payrollPeriodEndDate: validated.terms.payrollPeriodEndDate,
							taxSlabName: validated.terms.taxSlabName,
							reviewedBy: row.reviewedBy,
							reviewedAt: row.reviewedAt,
						};
						const slab = PINNED_INDIA_TAX_SLABS[validated.terms.taxSlabName];
						taxSlab = slab ?? null;
						if (slab?.disabled === true) {
							blockers.push({
								code: 'tax_slab_disabled',
								field: 'taxSlabName',
								recordId: row.id,
								message: `Tax slab ${slab.name} is disabled.`,
							});
							taxSlab = null;
						} else if (slab && slab.effectiveFrom > slipPeriod.startDate) {
							// The pipeline passes the slip period start as the
							// payroll period start to income tax, so this is the
							// operative effectiveness guard (mirrors the
							// statutory-inputs slab check).
							blockers.push({
								code: 'tax_slab_not_effective',
								field: 'taxSlabName',
								recordId: row.id,
								message: `Tax slab ${slab.name} is effective from ${slab.effectiveFrom}, after the ${slipPeriod.startDate} payroll period start.`,
							});
							taxSlab = null;
						}
					}
				}
			}
		}
	}

	// Payroll period: caller-supplied explicit evidence wins verbatim
	// (existing callers/tests); omitted evidence consumes the selected
	// company's persisted period from its covering selection row — never
	// another company's row and never an invented fiscal window.
	const callerPeriod = input.payrollPeriod;
	if (callerPeriod !== undefined) {
		periodFactor = applyPeriodEvidence(callerPeriod);
	} else if (terms) {
		periodFactor = applyPeriodEvidence({
			state: 'explicit',
			startDate: terms.payrollPeriodStartDate,
			endDate: terms.payrollPeriodEndDate,
		});
	} else {
		blockers.push({
			code: 'payroll_period_missing',
			field: 'payrollPeriod',
			message:
				'No explicit Payroll Period evidence was supplied and no covering statutory selection for the company carries a persisted Payroll Period. Record a selection with its verified Payroll Period start and end dates instead of deriving fiscal-year boundaries.',
		});
	}

	if (
		blockers.length > 0 ||
		!terms ||
		!provenance ||
		!taxSlab ||
		!periodFactor
	) {
		return { kind: 'blocked', blockers };
	}

	return {
		kind: 'ready',
		companyKey: terms.companyKey,
		incomeTax: {
			kind: 'configured',
			taxSlab,
			remainingSubPeriods: periodFactor.remainingSubPeriodsEvidence,
			taxableEarningCodes: [...terms.taxableEarningCodes],
			tdsComponentCode: terms.tdsComponentCode,
			tdsPrecision: terms.tdsPrecision,
			dependsOnPaymentDays: terms.tdsDependsOnPaymentDays,
		},
		componentNames: { ...terms.componentNames },
		selection: provenance,
		payrollPeriod: {
			startDate: periodFactor.payrollPeriodStartDate,
			endDate: periodFactor.payrollPeriodEndDate,
			frequency: 'Monthly',
		},
		periodFactor,
	};
}

// ── Writer command ────────────────────────────────────────────────────────

const validDaySchema = z
	.string()
	.refine(isValidDay, 'Enter a valid date as YYYY-MM-DD');

const usableCodeSchema = z
	.string()
	.refine(isUsableCode, 'Enter a valid non-reserved component code');

export const payrollStatutorySelectionCommandSchema = z
	.strictObject({
		companyKey: z
			.string()
			.transform((value) => value.trim())
			.pipe(
				z
					.string()
					.min(1, 'Enter the company identity exactly as resolved')
					.max(100)
			),
		taxSlabName: z
			.string()
			.refine(
				(value) =>
					Object.prototype.hasOwnProperty.call(
						PINNED_INDIA_TAX_SLABS,
						value.trim()
					),
				'Choose a pinned India Payroll tax slab by name'
			)
			.transform((value) => value.trim()),
		effectiveFrom: validDaySchema,
		effectiveTo: validDaySchema.nullable(),
		payrollPeriodStartDate: validDaySchema,
		payrollPeriodEndDate: validDaySchema,
		taxableEarningCodes: z
			.array(usableCodeSchema)
			.min(1, 'Name at least one taxable earning code')
			.max(64),
		tdsComponentCode: usableCodeSchema,
		tdsPrecision: z
			.number()
			.int('Enter a whole-number TDS precision')
			.min(0, 'TDS precision must be between 0 and 6')
			.max(6, 'TDS precision must be between 0 and 6'),
		tdsDependsOnPaymentDays: z.boolean(),
		componentNames: z
			.record(z.string(), z.string())
			.superRefine((value, context) => {
				const seen = new Set<string>();
				for (const [code, name] of Object.entries(value)) {
					if (!isUsableCode(code)) {
						context.addIssue({
							code: 'custom',
							message: `Component-name code "${code}" is not a valid non-reserved code`,
						});
					}
					const trimmed = name.trim();
					if (trimmed === '' || name.length > 100) {
						context.addIssue({
							code: 'custom',
							message: `Component name for "${code}" must be non-empty`,
						});
					}
					if (seen.has(trimmed)) {
						context.addIssue({
							code: 'custom',
							message: `Component name "${trimmed}" is mapped more than once`,
						});
					}
					seen.add(trimmed);
				}
			}),
		target: z
			.strictObject({
				id: z.number().int().positive(),
				version: z.number().int().positive(),
			})
			.nullable(),
	})
	.superRefine((command, context) => {
		if (
			command.effectiveTo !== null &&
			command.effectiveTo < command.effectiveFrom
		) {
			context.addIssue({
				code: 'custom',
				path: ['effectiveTo'],
				message: 'End date must be on or after the start date.',
			});
		}
		if (command.payrollPeriodEndDate < command.payrollPeriodStartDate) {
			context.addIssue({
				code: 'custom',
				path: ['payrollPeriodEndDate'],
				message: 'Payroll Period end date must be on or after the start date.',
			});
		} else if (
			command.effectiveFrom > command.payrollPeriodEndDate ||
			(command.effectiveTo !== null &&
				command.effectiveTo < command.payrollPeriodStartDate)
		) {
			context.addIssue({
				code: 'custom',
				path: ['payrollPeriodStartDate'],
				message:
					'The effective dates must overlap the Payroll Period: no payroll month could use a selection whose effective window lies entirely outside its Payroll Period.',
			});
		}
		if (
			new Set(command.taxableEarningCodes).size !==
			command.taxableEarningCodes.length
		) {
			context.addIssue({
				code: 'custom',
				path: ['taxableEarningCodes'],
				message: 'Taxable earning codes must be unique.',
			});
		}
		if (command.taxableEarningCodes.includes(command.tdsComponentCode)) {
			context.addIssue({
				code: 'custom',
				path: ['tdsComponentCode'],
				message:
					'The TDS component code cannot also be a taxable earning code.',
			});
		}
	});

export type PayrollStatutorySelectionCommand = z.infer<
	typeof payrollStatutorySelectionCommandSchema
>;

export class PayrollStatutorySelectionError extends Error {
	readonly status: 400 | 401 | 409 | 422 | 500;
	readonly code: string;

	constructor(
		status: 400 | 401 | 409 | 422 | 500,
		code: string,
		message: string
	) {
		super(message);
		this.name = 'PayrollStatutorySelectionError';
		this.status = status;
		this.code = code;
	}
}

export type RecordedPayrollStatutorySelection = Readonly<{
	id: number;
	version: number;
	companyKey: string;
	effectiveFrom: string;
	effectiveTo: string | null;
	payrollPeriodStartDate: string;
	payrollPeriodEndDate: string;
	taxSlabName: string;
	taxableEarningCodes: readonly string[];
	tdsComponentCode: string;
	tdsPrecision: number;
	tdsDependsOnPaymentDays: boolean;
	componentNames: Readonly<Record<string, string>>;
	reviewedBy: number;
}>;

function dbFor(connection: PoolConnection) {
	return drizzle({ client: connection });
}
type SelectionDb = ReturnType<typeof dbFor>;

function parsedJson(value: unknown): unknown {
	return typeof value === 'string' ? JSON.parse(value) : value;
}

function withHistory(
	storedHistory: unknown,
	entry: Readonly<Record<string, unknown>>
): string {
	const history = z.array(z.unknown()).parse(parsedJson(storedHistory));
	return JSON.stringify([...history, entry]);
}

function storedText(value: string | Date | null): string | null {
	if (value === null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	const text = value.trim();
	return text === '' ? null : text;
}

type RawStoredSelectionRow = Readonly<{
	id: number;
	company_key: string;
	effective_from: string | Date | null;
	effective_to: string | Date | null;
	payroll_period_start_date: string | Date | null;
	payroll_period_end_date: string | Date | null;
	tax_slab_name: unknown;
	taxable_earning_codes: unknown;
	tds_component_code: unknown;
	tds_precision: unknown;
	tds_depends_on_payment_days: unknown;
	component_names: unknown;
	reviewed_by: number | null;
	reviewed_at: string | Date | null;
	version: number;
	review_history: unknown;
}>;

const rawSelectionRowSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		company_key: z.string(),
		effective_from: z.union([z.string(), z.date()]).nullable(),
		effective_to: z.union([z.string(), z.date()]).nullable(),
		payroll_period_start_date: z.union([z.string(), z.date()]).nullable(),
		payroll_period_end_date: z.union([z.string(), z.date()]).nullable(),
		tax_slab_name: z.unknown(),
		taxable_earning_codes: z.unknown(),
		tds_component_code: z.unknown(),
		tds_precision: z.unknown(),
		tds_depends_on_payment_days: z.unknown(),
		component_names: z.unknown(),
		reviewed_by: z.number().int().positive().nullable(),
		reviewed_at: z.union([z.string(), z.date()]).nullable(),
		version: z.number().int().positive(),
		review_history: z.unknown(),
	})
);

function toStoredRow(
	raw: RawStoredSelectionRow
): StoredPayrollStatutorySelectionRow {
	return {
		id: raw.id,
		companyKey: raw.company_key,
		effectiveFrom: storedText(raw.effective_from),
		effectiveTo: storedText(raw.effective_to),
		payrollPeriodStartDate: storedText(raw.payroll_period_start_date),
		payrollPeriodEndDate: storedText(raw.payroll_period_end_date),
		taxSlabName: raw.tax_slab_name,
		taxableEarningCodes: parsedJsonSafe(raw.taxable_earning_codes),
		tdsComponentCode: raw.tds_component_code,
		tdsPrecision: raw.tds_precision,
		tdsDependsOnPaymentDays: raw.tds_depends_on_payment_days,
		componentNames: parsedJsonSafe(raw.component_names),
		reviewedBy: raw.reviewed_by,
		reviewedAt:
			raw.reviewed_at instanceof Date
				? raw.reviewed_at.toISOString().replace('T', ' ').slice(0, 19)
				: storedText(raw.reviewed_at),
		version: raw.version,
	};
}

function parsedJsonSafe(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

async function storedSelectionRows(
	db: SelectionDb,
	companyKey: string
): Promise<RawStoredSelectionRow[]> {
	const [rows] = await db.execute(sql`
		SELECT id, company_key, effective_from, effective_to,
		       payroll_period_start_date, payroll_period_end_date, tax_slab_name,
		       taxable_earning_codes, tds_component_code, tds_precision,
		       tds_depends_on_payment_days, component_names, reviewed_by,
		       reviewed_at, version, review_history
		FROM payroll_statutory_selections
		WHERE company_key = ${companyKey}
		ORDER BY effective_from ASC, version ASC, id ASC
		FOR UPDATE
	`);
	return rawSelectionRowSchema.parse(rows);
}

function isLockConflictError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 3; depth += 1) {
		if (typeof current !== 'object' || current === null) return false;
		const { code, errno, cause } = current as {
			code?: unknown;
			errno?: unknown;
			cause?: unknown;
		};
		if (
			code === 'ER_LOCK_DEADLOCK' ||
			code === 'ER_LOCK_WAIT_TIMEOUT' ||
			errno === 1213 ||
			errno === 1205
		) {
			return true;
		}
		current = cause;
	}
	return false;
}

function lockConflictSelectionError(): PayrollStatutorySelectionError {
	return new PayrollStatutorySelectionError(
		409,
		'payroll_statutory_selection_conflict',
		'Another statutory selection change for this company is in progress. Reload and retry.'
	);
}

/** Runs one writer statement, mapping lock waits/deadlocks to a 409. */
async function executeSelectionWrite(db: SelectionDb, query: SQL) {
	try {
		return await db.execute(query);
	} catch (error) {
		if (isLockConflictError(error)) throw lockConflictSelectionError();
		throw error;
	}
}

/**
 * Stable committed anchor for writer serialization: locks the company's
 * statutory company-settings rows FOR UPDATE (held until the caller commits,
 * so READ COMMITTED phantoms cannot slip two overlapping first inserts past
 * an empty selections range). No settings row means the company is unknown
 * to statutory payroll configuration — record its settings first.
 */
async function lockCompanySettingsAnchor(
	db: SelectionDb,
	companyKey: string
): Promise<void> {
	try {
		const [rows] = await db.execute(sql`
			SELECT id FROM payroll_statutory_company_settings
			WHERE company_key = ${companyKey}
			ORDER BY id ASC
			FOR UPDATE
		`);
		const anchors = z
			.array(z.object({ id: z.number().int().positive() }))
			.parse(rows);
		if (anchors.length === 0) {
			throw new PayrollStatutorySelectionError(
				422,
				'payroll_statutory_selection_company_unknown',
				`No statutory company settings exist for company "${companyKey}". Record the company settings before recording a statutory selection.`
			);
		}
	} catch (error) {
		if (error instanceof PayrollStatutorySelectionError) throw error;
		if (isLockConflictError(error)) throw lockConflictSelectionError();
		throw error;
	}
}

function rangesOverlap(
	aFrom: string,
	aTo: string | null,
	bFrom: string,
	bTo: string | null
): boolean {
	return (bTo === null || aFrom <= bTo) && (aTo === null || bFrom <= aTo);
}

function historyEntry(raw: RawStoredSelectionRow) {
	return {
		version: raw.version,
		companyKey: raw.company_key,
		effectiveFrom: storedText(raw.effective_from),
		effectiveTo: storedText(raw.effective_to),
		payrollPeriodStartDate: storedText(raw.payroll_period_start_date),
		payrollPeriodEndDate: storedText(raw.payroll_period_end_date),
		taxSlabName: raw.tax_slab_name,
		taxableEarningCodes: parsedJsonSafe(raw.taxable_earning_codes),
		tdsComponentCode: raw.tds_component_code,
		tdsPrecision: raw.tds_precision,
		tdsDependsOnPaymentDays: raw.tds_depends_on_payment_days,
		componentNames: parsedJsonSafe(raw.component_names),
		reviewedAt:
			raw.reviewed_at instanceof Date
				? raw.reviewed_at.toISOString().replace('T', ' ').slice(0, 19)
				: storedText(raw.reviewed_at),
		reviewedBy: raw.reviewed_by,
	};
}

/**
 * Records or revises one reviewed tax selection for a company. The caller
 * owns the transaction (READ COMMITTED, like the statutory-evidence writer)
 * and supplies the session actor; this command never begins/commits/releases
 * and takes no Employee lock — the selection is company-scoped configuration
 * with no Employee row to lock, so serialization locks the company's
 * statutory company-settings rows as the stable anchor (held to the caller's
 * commit) and then its selection rows, both FOR UPDATE inside the caller's
 * transaction; lock waits/deadlocks surface as a 409 conflict.
 *
 * A new (targetless) record that overlaps exactly one open-ended reviewed
 * predecessor closes it the day before the new window starts (version bumped,
 * prior state appended to its review history); any other overlap refuses
 * fail-closed. Revising a reviewed row keeps its effective and Payroll
 * Period dates immutable: record a dated successor instead of moving a
 * reviewed window.
 */
export async function recordPayrollStatutorySelection(
	connection: PoolConnection,
	commandInput: unknown,
	actorId: number
): Promise<RecordedPayrollStatutorySelection> {
	if (!z.number().int().positive().safeParse(actorId).success) {
		throw new PayrollStatutorySelectionError(
			401,
			'unauthorized',
			'Unauthorized'
		);
	}
	const parsed = payrollStatutorySelectionCommandSchema.safeParse(commandInput);
	if (!parsed.success) {
		throw new PayrollStatutorySelectionError(
			400,
			'payroll_statutory_selection_invalid_input',
			parsed.error.issues[0]?.message ??
				'Enter a valid statutory tax selection.'
		);
	}
	const command = parsed.data;
	const db = dbFor(connection);
	await lockCompanySettingsAnchor(db, command.companyKey);
	let rawRows: RawStoredSelectionRow[];
	try {
		rawRows = await storedSelectionRows(db, command.companyKey);
	} catch (error) {
		if (isLockConflictError(error)) throw lockConflictSelectionError();
		throw error;
	}
	for (const raw of rawRows) {
		const fields = rowDatesInvalid(toStoredRow(raw));
		if (fields.length > 0) {
			throw new PayrollStatutorySelectionError(
				422,
				'payroll_statutory_selection_invalid',
				`Stored statutory selection #${raw.id} has invalid effective or Payroll Period dates (${fields.join(', ')}). Fix the stored dates before recording a new selection.`
			);
		}
	}
	const current =
		command.target === null
			? undefined
			: rawRows.find(({ id }) => id === command.target!.id);
	if (
		command.target !== null &&
		(!current || current.version !== command.target.version)
	) {
		throw new PayrollStatutorySelectionError(
			409,
			'payroll_statutory_selection_conflict',
			'This statutory selection is no longer editable at this version. Reload and review the latest terms.'
		);
	}
	const isReviewed =
		current !== undefined &&
		current.reviewed_by !== null &&
		current.reviewed_at !== null;
	if (
		isReviewed &&
		current !== undefined &&
		(storedText(current.effective_from) !== command.effectiveFrom ||
			storedText(current.effective_to) !== command.effectiveTo ||
			storedText(current.payroll_period_start_date) !==
				command.payrollPeriodStartDate ||
			storedText(current.payroll_period_end_date) !==
				command.payrollPeriodEndDate)
	) {
		throw new PayrollStatutorySelectionError(
			422,
			'payroll_statutory_selection_reviewed_dates',
			'Reviewed effective and Payroll Period dates cannot be changed. Record a dated revision instead.'
		);
	}
	const overlaps = rawRows.filter(
		(row) =>
			row.id !== current?.id &&
			rangesOverlap(
				storedText(row.effective_from)!,
				storedText(row.effective_to),
				command.effectiveFrom,
				command.effectiveTo
			)
	);
	const reviewedPredecessor =
		!current &&
		overlaps.length === 1 &&
		overlaps[0]!.reviewed_by !== null &&
		overlaps[0]!.reviewed_at !== null &&
		storedText(overlaps[0]!.effective_to) === null &&
		storedText(overlaps[0]!.effective_from)! < command.effectiveFrom
			? overlaps[0]
			: undefined;
	if (overlaps.length > 0 && !reviewedPredecessor) {
		const ids = overlaps.map(({ id }) => id).sort((a, b) => a - b);
		throw new PayrollStatutorySelectionError(
			409,
			'payroll_statutory_selection_overlap',
			`These dates overlap recorded statutory selections (#${ids.join(', #')}). Choose an unused period.`
		);
	}
	if (reviewedPredecessor) {
		await executeSelectionWrite(
			db,
			sql`
			UPDATE payroll_statutory_selections
			SET effective_to = ${previousSalaryDay(command.effectiveFrom)},
			    version = version + 1,
			    review_history = ${withHistory(reviewedPredecessor.review_history, historyEntry(reviewedPredecessor))}
			WHERE id = ${reviewedPredecessor.id}
		`
		);
	}

	const componentNamesText = JSON.stringify(command.componentNames);
	const taxableCodesText = JSON.stringify(command.taxableEarningCodes);
	if (current) {
		await executeSelectionWrite(
			db,
			sql`
			UPDATE payroll_statutory_selections
			SET payroll_period_start_date = ${command.payrollPeriodStartDate},
			    payroll_period_end_date = ${command.payrollPeriodEndDate},
			    tax_slab_name = ${command.taxSlabName},
			    taxable_earning_codes = ${taxableCodesText},
			    tds_component_code = ${command.tdsComponentCode},
			    tds_precision = ${command.tdsPrecision},
			    tds_depends_on_payment_days = ${command.tdsDependsOnPaymentDays ? 1 : 0},
			    component_names = ${componentNamesText},
			    reviewed_by = ${actorId},
			    reviewed_at = UTC_TIMESTAMP(3),
			    version = ${current.version + 1},
			    review_history = ${withHistory(current.review_history, historyEntry(current))}
			WHERE id = ${current.id}
		`
		);
		return {
			id: current.id,
			version: current.version + 1,
			companyKey: command.companyKey,
			effectiveFrom: command.effectiveFrom,
			effectiveTo: command.effectiveTo,
			payrollPeriodStartDate: command.payrollPeriodStartDate,
			payrollPeriodEndDate: command.payrollPeriodEndDate,
			taxSlabName: command.taxSlabName,
			taxableEarningCodes: [...command.taxableEarningCodes],
			tdsComponentCode: command.tdsComponentCode,
			tdsPrecision: command.tdsPrecision,
			tdsDependsOnPaymentDays: command.tdsDependsOnPaymentDays,
			componentNames: { ...command.componentNames },
			reviewedBy: actorId,
		};
	}
	const [inserted] = await executeSelectionWrite(
		db,
		sql`
		INSERT INTO payroll_statutory_selections
			(company_key, effective_from, effective_to, payroll_period_start_date,
			 payroll_period_end_date, tax_slab_name, taxable_earning_codes,
			 tds_component_code, tds_precision, tds_depends_on_payment_days,
			 component_names, reviewed_by, reviewed_at)
		VALUES
			(${command.companyKey}, ${command.effectiveFrom}, ${command.effectiveTo},
			 ${command.payrollPeriodStartDate}, ${command.payrollPeriodEndDate},
			 ${command.taxSlabName}, ${taxableCodesText}, ${command.tdsComponentCode},
			 ${command.tdsPrecision}, ${command.tdsDependsOnPaymentDays ? 1 : 0},
			 ${componentNamesText}, ${actorId}, UTC_TIMESTAMP(3))
	`
	);
	const id = z
		.object({ insertId: z.number().int().positive() })
		.parse(inserted).insertId;
	return {
		id,
		version: 1,
		companyKey: command.companyKey,
		effectiveFrom: command.effectiveFrom,
		effectiveTo: command.effectiveTo,
		payrollPeriodStartDate: command.payrollPeriodStartDate,
		payrollPeriodEndDate: command.payrollPeriodEndDate,
		taxSlabName: command.taxSlabName,
		taxableEarningCodes: [...command.taxableEarningCodes],
		tdsComponentCode: command.tdsComponentCode,
		tdsPrecision: command.tdsPrecision,
		tdsDependsOnPaymentDays: command.tdsDependsOnPaymentDays,
		componentNames: { ...command.componentNames },
		reviewedBy: actorId,
	};
}

// ── SELECT-only reader ────────────────────────────────────────────────────

const selectionReadRowSchema = z.array(
	z.object({
		id: z.number().int().positive(),
		company_key: z.string(),
		effective_from: z.union([z.string(), z.date()]).nullable(),
		effective_to: z.union([z.string(), z.date()]).nullable(),
		payroll_period_start_date: z.union([z.string(), z.date()]).nullable(),
		payroll_period_end_date: z.union([z.string(), z.date()]).nullable(),
		tax_slab_name: z.unknown(),
		taxable_earning_codes: z.unknown(),
		tds_component_code: z.unknown(),
		tds_precision: z.unknown(),
		tds_depends_on_payment_days: z.unknown(),
		component_names: z.unknown(),
		reviewed_by: z.number().int().positive().nullable(),
		reviewed_at: z.union([z.string(), z.date()]).nullable(),
		version: z.number().int().positive(),
	})
);

/**
 * Reads recorded selections on the caller's connection (SELECT only, no
 * writes, no lock, no release) and resolves them through the pure resolver.
 * Any read failure becomes the resolver's `selection_unavailable` blocker —
 * never a guessed selection. With an explicit `companyKey` only that
 * company's rows are read; without one every row is read so ambiguity across
 * companies can be reported instead of guessed away.
 * When `input.payrollPeriod` is omitted the resolver consumes the covering
 * selection's persisted Payroll Period for that company (see resolver).
 */
export async function readPayrollStatutorySelection(
	connection: PoolConnection,
	input: PayrollStatutorySelectionResolverInput
): Promise<PayrollStatutorySelectionResolution> {
	let evidence: PayrollStatutorySelectionEvidence;
	try {
		const db = dbFor(connection);
		const explicitKey =
			input.companyKey === undefined || input.companyKey === null
				? null
				: input.companyKey.trim();
		const [rows] =
			explicitKey !== null && explicitKey !== ''
				? await db.execute(sql`
						SELECT id, company_key, effective_from, effective_to,
						       payroll_period_start_date, payroll_period_end_date,
						       tax_slab_name, taxable_earning_codes,
						       tds_component_code, tds_precision,
						       tds_depends_on_payment_days, component_names,
						       reviewed_by, reviewed_at, version
						FROM payroll_statutory_selections
						WHERE company_key = ${explicitKey}
						ORDER BY effective_from ASC, version ASC, id ASC
					`)
				: await db.execute(sql`
						SELECT id, company_key, effective_from, effective_to,
						       payroll_period_start_date, payroll_period_end_date,
						       tax_slab_name, taxable_earning_codes,
						       tds_component_code, tds_precision,
						       tds_depends_on_payment_days, component_names,
						       reviewed_by, reviewed_at, version
						FROM payroll_statutory_selections
						ORDER BY effective_from ASC, version ASC, id ASC
					`);
		const rawRows = selectionReadRowSchema.parse(rows);
		evidence = {
			state: 'read',
			rows: rawRows.map((raw) => toStoredRow({ ...raw, review_history: '[]' })),
		};
	} catch (error) {
		console.error(
			'Payroll statutory selection read failed',
			error instanceof Error ? error.name : 'Unknown error'
		);
		evidence = { state: 'unavailable' };
	}
	return resolvePayrollStatutorySelection(evidence, input);
}

/**
 * Lists recorded selections on the caller's connection (SELECT only, no
 * writes, no lock, no release, no access logic of its own) as stored rows:
 * the read projection is decoded (dates to text, JSON columns parsed when
 * parseable) but terms are NOT validated — unknown slab names, invalid
 * codes and unreviewed rows pass through as stored for the operator UI to
 * render defensively. An omitted/null/blank `companyKey` lists every
 * company; a non-empty key lists only that company's rows. Read failures
 * propagate to the caller.
 */
export async function listPayrollStatutorySelections(
	connection: PoolConnection,
	companyKey?: string | null
): Promise<StoredPayrollStatutorySelectionRow[]> {
	const db = dbFor(connection);
	const key = typeof companyKey === 'string' ? companyKey.trim() : '';
	const [rows] =
		key !== ''
			? await db.execute(sql`
					SELECT id, company_key, effective_from, effective_to,
					       payroll_period_start_date, payroll_period_end_date,
					       tax_slab_name, taxable_earning_codes,
					       tds_component_code, tds_precision,
					       tds_depends_on_payment_days, component_names,
					       reviewed_by, reviewed_at, version
					FROM payroll_statutory_selections
					WHERE company_key = ${key}
					ORDER BY company_key ASC, effective_from ASC, version ASC, id ASC
				`)
			: await db.execute(sql`
					SELECT id, company_key, effective_from, effective_to,
					       payroll_period_start_date, payroll_period_end_date,
					       tax_slab_name, taxable_earning_codes,
					       tds_component_code, tds_precision,
					       tds_depends_on_payment_days, component_names,
					       reviewed_by, reviewed_at, version
					FROM payroll_statutory_selections
					ORDER BY company_key ASC, effective_from ASC, version ASC, id ASC
				`);
	const rawRows = selectionReadRowSchema.parse(rows);
	return rawRows.map((raw) => toStoredRow({ ...raw, review_history: '[]' }));
}
