import Decimal from 'decimal.js';
import { add, div, R } from '@/lib/money';
import {
	calculatePayrollComponents,
	type PayrollCalculationInput,
	type PayrollCalculationResult,
	type PayrollComponent,
	type PayrollRoundingMode,
} from './component-calculation';
import {
	calculateIndiaPayrollContributions,
	EPF_COMPONENTS_LEFT_OUT_OF_OFFER,
	type CompanyStatutorySettings,
	type IndiaPayrollContributionsResult,
	type IndiaPayrollEmployeeConfig,
	type StatutoryEarning,
	type VpfElection,
} from './india-statutory-contributions';
import {
	calculateIndiaIncomeTax,
	INDIA_INCOME_TAX_UNPORTED_RULES,
	type ExplicitTaxAmount,
	type IndiaIncomeTaxResult,
	type IndiaTaxSlabDefinition,
} from './india-income-tax';

/**
 * One pure pipeline composing the Frappe-style component calculation, the
 * India Payroll contributions, and India income tax/TDS for Accent data
 * (#501, ADR-0040). It returns a calculated slip with immutable provenance,
 * or named blockers; it never defaults a missing statutory input to zero and
 * its provenance never claims filing readiness in this slice.
 *
 * Source-backed order (pinned bench, see the phase module headers):
 * 1. Structure earnings and gross (`calculatePayrollComponents`), then
 *    structure deductions and structure employer contributions.
 * 2. Regional deductions in bench hook order — Professional Tax, ESI, LWF,
 *    EPF/VPF — followed by the income-tax/TDS line when configured. The TDS
 *    row therefore sits after EPF in this pipeline, not at its variable-tax
 *    structure position; totals are order-independent and deductions are
 *    compared by component name upstream.
 * 3. Regional employer contributions after structure employer rows: ESI
 *    employer first, then EPF/EPS/EDLI/Admin (bench registry order).
 *
 * Amounts the upstream slip derives are derived here from the phase-1
 * result, never requested from the caller: PF/ESI wages and the PT base
 * come from calculated earning amounts and default amounts (and gross),
 * Amount-mode VPF proration and the TDS payment-days share come from the
 * structure payment days, and current/full-cycle taxable earnings are sums
 * of the calculated lines named by `taxableEarningCodes`. The caller
 * supplies only normalized evidence: structure components, the payroll
 * period, company toggles, employee assignment flags, component names for
 * Frappe wage-head matching, the dated tax slab, reviewed opening figures,
 * and remaining sub-periods.
 *
 * Deliberate divergences from the bench hooks, per issue #501:
 * - A statutory line that collides with a structure line (by code or by
 *   mapped Frappe component name) blocks instead of the bench
 *   remove-and-re-append behaviour, so one component is never priced by two
 *   sources. The same applies to an ESI employer row the bench would clear
 *   (not-covered or company-disabled): the pipeline blocks rather than
 *   keeping it payable or silently dropping it. EPF company-disabled and
 *   not-applicable keep structure rows, exactly as the bench does.
 * - The assignment annual CTC and ECR/filing outputs are not produced here;
 *   other slices own them.
 * - Statistical earnings carry their paid amount as the statutory
 *   defaultAmount because the component phase exposes no statistical
 *   full-cycle amount. On the slip path this field is unused: PF reads paid
 *   amounts and ESI excludes statistical rows.
 *
 * Pure server code: no database, route, filing, or Payroll Run wiring.
 */

export type StatutoryPayrollBlockerCode =
	| 'statutory_input_missing'
	| 'income_tax_stage_invalid'
	| 'structure_statutory_seam_in_use'
	| 'structure_calculation_failed'
	| 'statutory_contributions_failed'
	| 'income_tax_taxable_components_missing'
	| 'income_tax_taxable_component_unknown'
	| 'income_tax_taxable_component_duplicate'
	| 'income_tax_taxable_component_statistical'
	| 'income_tax_payment_days_share_unavailable'
	| 'income_tax_component_code_invalid'
	| 'income_tax_calculation_failed'
	| 'duplicate_statutory_line'
	| 'statutory_employer_conflict'
	| 'final_calculation_failed'
	| `income_tax_${string}`;

export type StatutoryPayrollBlocker = Readonly<{
	code: StatutoryPayrollBlockerCode;
	message: string;
	field?: string;
	component?: string;
}>;

/** Income-tax stage choice: an explicit `none`, or the configured evidence. */
export type IndiaIncomeTaxStageInput =
	| Readonly<{ kind: 'none' }>
	| Readonly<{
			kind: 'configured';
			/** Dated slab definition; effectiveFrom must be on or before period start. */
			taxSlab: IndiaTaxSlabDefinition;
			/** Reviewed opening taxable earnings (submitted slips plus reviewed openings, de-duplicated). */
			openingTaxableEarnings: ExplicitTaxAmount;
			/** Reviewed opening tax deducted on the same basis. */
			openingTaxDeducted: ExplicitTaxAmount;
			/** Remaining sub-periods including the current one; never derived here. */
			remainingSubPeriods: ExplicitTaxAmount;
			/** Other-source income; omit only to assert the upstream zero default. */
			otherIncomes?: ExplicitTaxAmount;
			/**
			 * Earning codes whose calculated amounts are taxable earnings
			 * (the upstream `is_tax_applicable` heads). Amounts are derived
			 * from the calculated lines; only the codes are caller evidence.
			 */
			taxableEarningCodes: readonly string[];
			/** Slip code for the TDS deduction line, e.g. `INCOME_TAX`. */
			tdsComponentCode: string;
			/** Decimal places for the TDS line. */
			tdsPrecision: number;
			/**
			 * When true the pipeline derives the payment-days share
			 * (`paymentDays / trunc(totalWorkingDays)`); otherwise the share
			 * is one, as for a tax row that does not depend on payment days.
			 */
			dependsOnPaymentDays?: boolean;
	  }>;

export type StatutoryPayrollInput = Readonly<{
	/** Structure-only calculation input; its `statutory` seam must stay empty. */
	structure: PayrollCalculationInput;
	/** Payroll period; the contributions candles and TDS slab check read it. */
	period: Readonly<{ startDate: string; endDate: string }>;
	/** Resolved Payroll Settings toggles, supplied explicitly. */
	company: CompanyStatutorySettings;
	/**
	 * Effective assignment values. Payment-day fields are derived from the
	 * structure input by this pipeline and any caller-supplied values are
	 * overridden, so they are omitted from this type.
	 */
	employee: Omit<
		IndiaPayrollEmployeeConfig,
		'paymentDays' | 'totalWorkingDays'
	>;
	/**
	 * Structure code to Frappe salary component name, used for PF/ESI wage
	 * matching and duplicate detection. Codes without an entry keep their code.
	 */
	componentNames?: Readonly<Record<string, string>>;
	incomeTax: IndiaIncomeTaxStageInput;
}>;

export type StatutoryPayrollLine = Readonly<{
	/** Frappe component name (the TDS code itself for the income-tax line). */
	component: string;
	/** Slip code carried through the component seam. */
	code: string;
	amount: ReturnType<typeof R>;
}>;

export type StatutoryStageResult = Readonly<{
	deductions: readonly StatutoryPayrollLine[];
	employerContributions: readonly StatutoryPayrollLine[];
	contributions: IndiaPayrollContributionsResult;
	/** Calculated income tax when configured; null when kind is `none`. */
	incomeTax: Extract<IndiaIncomeTaxResult, { kind: 'calculated' }> | null;
}>;

export type IncomeTaxProvenance =
	| Readonly<{ status: 'not-configured' }>
	| Readonly<{ status: 'blocked' }>
	| Readonly<{
			status: 'calculated';
			taxSlabName: string;
			taxSlabEffectiveFrom: string;
			taxableEarningCodes: readonly string[];
			currentTaxableEarnings: string;
			fullCycleTaxableEarnings: string;
			paymentDaysShare: string;
			remainingSubPeriods: string;
			openingTaxableEarnings: string;
			openingTaxDeducted: string;
			otherIncomes: string;
			annualTaxableAmount: string;
			annualTaxTotal: string;
			payPeriodTds: string;
			unportedRules: readonly string[];
	  }>;

export type StatutoryPayrollProvenance = Readonly<{
	period: Readonly<{ startDate: string; endDate: string }>;
	rounding: PayrollRoundingMode;
	paymentDays: string;
	totalWorkingDays: string;
	company: CompanyStatutorySettings;
	employee: Readonly<{
		epfApplicable: boolean | null;
		contributeOnActualPfWage: boolean | null;
		isPersonWithDisability: boolean | null;
		lwfExempted: boolean | null;
		employmentState: string | null;
		gender: string | null;
		joiningDate: string | null;
		relievingDate: string | null;
		vpf: VpfElection | null;
	}>;
	componentNames: Readonly<Record<string, string>>;
	derivedEarnings: readonly Readonly<{
		code: string;
		name: string;
		amount: string;
		defaultAmount: string;
		statistical: boolean;
		excludeFromTotal: boolean;
	}>[];
	grossPay: string | null;
	dispositions: Readonly<{
		epfEmployer: string | null;
		esiEmployer: string | null;
	}>;
	incomeTax: IncomeTaxProvenance;
	/**
	 * This slice never asserts filing readiness: a configured income tax
	 * carries unported upstream rules, and an unconfigured one proves no TDS
	 * evidence was evaluated. Reasons name what a caller must still confirm.
	 */
	filingReadiness: Readonly<{ ready: false; reasons: readonly string[] }>;
}>;

export type StatutoryPayrollResult =
	| Readonly<{
			kind: 'calculated';
			slip: PayrollCalculationResult;
			statutory: StatutoryStageResult;
			provenance: StatutoryPayrollProvenance;
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly StatutoryPayrollBlocker[];
			provenance: StatutoryPayrollProvenance;
	  }>;

const CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
]);
const STATUTORY_PRECISION = 2;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const SHARED_FROZEN_EXEMPTIONS: ReadonlySet<object> = new Set([
	EPF_COMPONENTS_LEFT_OUT_OF_OFFER,
	INDIA_INCOME_TAX_UNPORTED_RULES,
]);

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
	if (!value || typeof value !== 'object') return value;
	// Decimal amounts are immutable value objects; shared module constants
	// must never be frozen as a side effect of returning a result.
	if (Decimal.isDecimal(value) || SHARED_FROZEN_EXEMPTIONS.has(value)) {
		return value;
	}
	if (seen.has(value)) return value;
	seen.add(value);
	for (const child of Object.values(value)) deepFreeze(child, seen);
	Object.freeze(value);
	return value;
}

function slugify(component: string): string {
	return component.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function normalizedName(name: string): string {
	return name.trim().toLowerCase();
}

function decimalText(value: unknown): string {
	if (typeof value === 'string' || typeof value === 'number') {
		try {
			return R(value).toFixed();
		} catch {
			return String(value);
		}
	}
	if (Decimal.isDecimal(value)) return value.toFixed();
	return '';
}

function isRoundingMode(value: unknown): value is PayrollRoundingMode {
	return (
		value === 'bankers-legacy' || value === 'bankers' || value === 'commercial'
	);
}

function filingReadiness(
	incomeTax: IncomeTaxProvenance
): StatutoryPayrollProvenance['filingReadiness'] {
	if (incomeTax.status === 'calculated') {
		return {
			ready: false,
			reasons: incomeTax.unportedRules.map(
				(rule) => `unported-income-tax-rule:${rule}`
			),
		};
	}
	if (incomeTax.status === 'blocked') {
		return {
			ready: false,
			reasons: [
				'income-tax-stage-blocked: resolve the income tax blockers before treating statutory amounts as filing-ready.',
			],
		};
	}
	return {
		ready: false,
		reasons: [
			'income-tax-stage-not-configured: no TDS was calculated; confirm no income-tax component applies before treating statutory amounts as filing-ready.',
		],
	};
}

function fixedStatutoryComponent(
	line: StatutoryPayrollLine,
	precision: number
): PayrollComponent {
	return {
		code: line.code,
		amount: { kind: 'fixed', value: line.amount.toFixed() },
		dependsOnPaymentDays: false,
		excludeFromTotal: false,
		statistical: false,
		removeIfZero: false,
		roundToInteger: false,
		precision,
	};
}

export function calculatePayrollWithIndiaStatutory(
	input: StatutoryPayrollInput
): StatutoryPayrollResult {
	const blockers: StatutoryPayrollBlocker[] = [];

	const structure = input?.structure;
	const period = input?.period;
	const company = input?.company;
	const employee = input?.employee;
	const incomeTaxStage = input?.incomeTax;

	if (!structure || typeof structure !== 'object') {
		blockers.push({
			code: 'statutory_input_missing',
			field: 'structure',
			message: 'The structure calculation input is required.',
		});
	}
	if (!company || typeof company !== 'object') {
		blockers.push({
			code: 'statutory_input_missing',
			field: 'company',
			message:
				'Company statutory settings are required: supply the resolved Payroll Settings toggles explicitly.',
		});
	}
	if (!employee || typeof employee !== 'object') {
		blockers.push({
			code: 'statutory_input_missing',
			field: 'employee',
			message:
				'The employee statutory configuration is required: supply the effective assignment values explicitly.',
		});
	}
	if (
		!period ||
		typeof period.startDate !== 'string' ||
		period.startDate.trim() === '' ||
		typeof period.endDate !== 'string' ||
		period.endDate.trim() === ''
	) {
		blockers.push({
			code: 'statutory_input_missing',
			field: 'period',
			message: 'The payroll period start and end dates are required.',
		});
	}
	if (
		!incomeTaxStage ||
		(incomeTaxStage.kind !== 'none' && incomeTaxStage.kind !== 'configured')
	) {
		blockers.push({
			code: 'income_tax_stage_invalid',
			field: 'incomeTax',
			message:
				'State the income-tax stage explicitly: kind none, or kind configured with the dated slab and reviewed opening figures.',
		});
	}

	const componentNames: Readonly<Record<string, string>> = {
		...(input?.componentNames ?? {}),
	};
	const nameFor = (code: string): string => componentNames[code] ?? code;

	const provenanceBase = (): Omit<
		StatutoryPayrollProvenance,
		| 'derivedEarnings'
		| 'grossPay'
		| 'dispositions'
		| 'incomeTax'
		| 'filingReadiness'
	> => ({
		period: {
			startDate: typeof period?.startDate === 'string' ? period.startDate : '',
			endDate: typeof period?.endDate === 'string' ? period.endDate : '',
		},
		rounding: isRoundingMode(structure?.rounding)
			? structure.rounding
			: 'commercial',
		paymentDays: decimalText(structure?.paymentDays),
		totalWorkingDays: decimalText(structure?.totalWorkingDays),
		company: company ? { ...company } : ({} as CompanyStatutorySettings),
		employee: {
			epfApplicable: employee?.epfApplicable ?? null,
			contributeOnActualPfWage: employee?.contributeOnActualPfWage ?? null,
			isPersonWithDisability: employee?.isPersonWithDisability ?? null,
			lwfExempted: employee?.lwfExempted ?? null,
			employmentState: employee?.employmentState ?? null,
			gender: employee?.gender ?? null,
			joiningDate: employee?.joiningDate ?? null,
			relievingDate: employee?.relievingDate ?? null,
			vpf: employee?.vpf ? { ...employee.vpf } : null,
		},
		componentNames: { ...componentNames },
	});

	const blocked = (
		extra: Pick<
			StatutoryPayrollProvenance,
			'derivedEarnings' | 'grossPay' | 'dispositions' | 'incomeTax'
		>
	): StatutoryPayrollResult => {
		const incomeTax: IncomeTaxProvenance =
			extra.incomeTax.status === 'not-configured'
				? { status: 'not-configured' }
				: extra.incomeTax;
		const provenance: StatutoryPayrollProvenance = {
			...provenanceBase(),
			derivedEarnings: extra.derivedEarnings,
			grossPay: extra.grossPay,
			dispositions: extra.dispositions,
			incomeTax,
			filingReadiness: filingReadiness(incomeTax),
		};
		return deepFreeze({ kind: 'blocked' as const, blockers, provenance });
	};

	const emptyEvidence = {
		derivedEarnings: [],
		grossPay: null,
		dispositions: { epfEmployer: null, esiEmployer: null },
		incomeTax:
			incomeTaxStage?.kind === 'configured'
				? ({ status: 'blocked' } as IncomeTaxProvenance)
				: ({ status: 'not-configured' } as IncomeTaxProvenance),
	};

	if (blockers.length > 0) {
		return blocked(emptyEvidence);
	}

	// The pipeline owns the statutory seam; a caller-populated seam would
	// double-price regional lines.
	const seamDeductions = structure.statutory?.deductions ?? [];
	const seamEmployer = structure.statutory?.employerContributions ?? [];
	if (seamDeductions.length > 0 || seamEmployer.length > 0) {
		blockers.push({
			code: 'structure_statutory_seam_in_use',
			field: 'structure.statutory',
			message:
				'The structure input already carries statutory seam rows. Remove them: this pipeline prices Professional Tax, ESI, LWF, EPF/VPF and TDS itself.',
		});
		return blocked(emptyEvidence);
	}

	// Phase 1: structure only. Gross, earning amounts, and default amounts
	// from this run are the wage and taxable bases for later phases.
	let phase1: PayrollCalculationResult;
	try {
		phase1 = calculatePayrollComponents({ ...structure, statutory: undefined });
	} catch (error) {
		blockers.push({
			code: 'structure_calculation_failed',
			message: errorMessage(error),
		});
		return blocked(emptyEvidence);
	}

	const derivedEarningsInput: StatutoryEarning[] = [
		...phase1.earnings.map((line) => ({
			name: nameFor(line.code),
			amount: line.amount,
			defaultAmount: line.defaultAmount,
			statistical: false,
			excludeFromTotal: line.excludeFromTotal,
		})),
		...phase1.statisticalComponents.map((line) => ({
			name: nameFor(line.code),
			amount: line.amount,
			defaultAmount: line.amount,
			statistical: true,
			excludeFromTotal: false,
		})),
	];
	const derivedEvidence = {
		derivedEarnings: derivedEarningsInput.map((row, index) => {
			const code =
				index < phase1.earnings.length
					? phase1.earnings[index]!.code
					: phase1.statisticalComponents[index - phase1.earnings.length]!.code;
			return {
				code,
				name: row.name,
				amount: R(row.amount).toFixed(),
				defaultAmount: R(row.defaultAmount).toFixed(),
				statistical: row.statistical ?? false,
				excludeFromTotal: row.excludeFromTotal ?? false,
			};
		}),
		grossPay: phase1.grossPay.toFixed(),
	};

	// Phase 2: India Payroll contributions over the calculated earnings.
	let contributions: IndiaPayrollContributionsResult;
	try {
		contributions = calculateIndiaPayrollContributions({
			period: { startDate: period.startDate, endDate: period.endDate },
			company,
			employee: {
				...employee,
				paymentDays: structure.paymentDays,
				totalWorkingDays: structure.totalWorkingDays,
			},
			earnings: derivedEarningsInput,
			grossPay: phase1.grossPay,
		});
	} catch (error) {
		blockers.push({
			code: 'statutory_contributions_failed',
			message: errorMessage(error),
		});
		return blocked({
			...derivedEvidence,
			dispositions: { epfEmployer: null, esiEmployer: null },
			incomeTax: emptyEvidence.incomeTax,
		});
	}

	const dispositions = {
		epfEmployer: contributions.epf.employerDisposition,
		esiEmployer: contributions.esi.employerDisposition,
	};

	// Phase 3: income tax over taxable earnings derived from phase 1.
	let incomeTaxResult: Extract<
		IndiaIncomeTaxResult,
		{ kind: 'calculated' }
	> | null = null;
	let incomeTaxProvenance: IncomeTaxProvenance = { status: 'not-configured' };
	let tdsLine: StatutoryPayrollLine | null = null;

	if (incomeTaxStage.kind === 'configured') {
		const taxBlockersStart = blockers.length;
		const codes = incomeTaxStage.taxableEarningCodes ?? [];
		const definedCodes = new Set(
			(structure.components.earnings ?? []).map((c) => c.code)
		);
		if (!Array.isArray(codes) || codes.length === 0) {
			blockers.push({
				code: 'income_tax_taxable_components_missing',
				field: 'incomeTax.taxableEarningCodes',
				message:
					'Name the tax-applicable earning components whose calculated amounts form taxable earnings. Gross pay is never substituted.',
			});
		}
		const seenTaxable = new Set<string>();
		let currentTaxable = R(0);
		let fullCycleTaxable = R(0);
		for (const code of codes) {
			if (seenTaxable.has(code)) {
				blockers.push({
					code: 'income_tax_taxable_component_duplicate',
					component: code,
					message: `Taxable earning component ${code} is listed more than once; its amount would be counted twice.`,
				});
				continue;
			}
			seenTaxable.add(code);
			if (!definedCodes.has(code)) {
				blockers.push({
					code: 'income_tax_taxable_component_unknown',
					component: code,
					message: `Taxable earning component ${code} is not an earning in the structure.`,
				});
				continue;
			}
			const line = phase1.earnings.find((row) => row.code === code);
			if (!line) {
				const statistical = phase1.statisticalComponents.some(
					(row) => row.code === code
				);
				if (statistical) {
					blockers.push({
						code: 'income_tax_taxable_component_statistical',
						component: code,
						message: `Taxable earning component ${code} is statistical and has no payable amount to derive taxable earnings from.`,
					});
				}
				// A condition-omitted earning contributes nothing, as upstream.
				continue;
			}
			currentTaxable = add(currentTaxable, line.amount);
			fullCycleTaxable = add(fullCycleTaxable, line.defaultAmount);
		}

		if (
			!CODE_PATTERN.test(incomeTaxStage.tdsComponentCode) ||
			RESERVED_CODES.has(incomeTaxStage.tdsComponentCode)
		) {
			blockers.push({
				code: 'income_tax_component_code_invalid',
				component: incomeTaxStage.tdsComponentCode,
				message: `TDS component code "${incomeTaxStage.tdsComponentCode}" is reserved or not a valid calculation code.`,
			});
		}

		let paymentDaysShare: ExplicitTaxAmount | undefined;
		let derivedShare = R(1);
		if (incomeTaxStage.dependsOnPaymentDays === true) {
			const denominator = R(structure.totalWorkingDays).trunc();
			if (denominator.isZero()) {
				blockers.push({
					code: 'income_tax_payment_days_share_unavailable',
					field: 'incomeTax.dependsOnPaymentDays',
					message:
						'Total working days truncate to zero, so the TDS payment-days share cannot be derived.',
				});
			} else {
				derivedShare = div(R(structure.paymentDays), denominator);
				paymentDaysShare = {
					state: 'explicit',
					amount: derivedShare.toFixed(),
				};
			}
		}

		if (blockers.length > taxBlockersStart) {
			return blocked({
				...derivedEvidence,
				dispositions,
				incomeTax: { status: 'blocked' },
			});
		}

		let taxOutcome: IndiaIncomeTaxResult;
		try {
			taxOutcome = calculateIndiaIncomeTax({
				taxSlab: incomeTaxStage.taxSlab,
				payrollPeriodStart: period.startDate,
				openingTaxableEarnings: incomeTaxStage.openingTaxableEarnings,
				openingTaxDeducted: incomeTaxStage.openingTaxDeducted,
				currentTaxableEarnings: {
					state: 'explicit',
					amount: currentTaxable.toFixed(),
				},
				fullCycleTaxableEarnings: {
					state: 'explicit',
					amount: fullCycleTaxable.toFixed(),
				},
				remainingSubPeriods: incomeTaxStage.remainingSubPeriods,
				otherIncomes: incomeTaxStage.otherIncomes,
				paymentDaysShare,
				precision: incomeTaxStage.tdsPrecision,
				rounding: structure.rounding,
			});
		} catch (error) {
			blockers.push({
				code: 'income_tax_calculation_failed',
				message: errorMessage(error),
			});
			return blocked({
				...derivedEvidence,
				dispositions,
				incomeTax: { status: 'blocked' },
			});
		}

		if (taxOutcome.kind === 'blocked') {
			for (const blocker of taxOutcome.blockers) {
				blockers.push({
					code: `income_tax_${blocker.code.replace(/-/g, '_')}`,
					field: blocker.field,
					message: blocker.message,
				});
			}
			return blocked({
				...derivedEvidence,
				dispositions,
				incomeTax: { status: 'blocked' },
			});
		}

		incomeTaxResult = taxOutcome;
		incomeTaxProvenance = {
			status: 'calculated',
			taxSlabName: taxOutcome.taxSlabName,
			taxSlabEffectiveFrom: taxOutcome.taxSlabEffectiveFrom,
			taxableEarningCodes: [...codes],
			currentTaxableEarnings: currentTaxable.toFixed(),
			fullCycleTaxableEarnings: fullCycleTaxable.toFixed(),
			paymentDaysShare: derivedShare.toFixed(),
			remainingSubPeriods: taxOutcome.remainingSubPeriods.toFixed(),
			openingTaxableEarnings: taxOutcome.openingTaxableEarnings.toFixed(),
			openingTaxDeducted: taxOutcome.openingTaxDeducted.toFixed(),
			otherIncomes: taxOutcome.otherIncomes.toFixed(),
			annualTaxableAmount: taxOutcome.annualTaxableAmount.toFixed(),
			annualTaxTotal: taxOutcome.annualTax.totalTaxAmount.toFixed(),
			payPeriodTds: taxOutcome.payPeriodTds.toFixed(),
			unportedRules: [...INDIA_INCOME_TAX_UNPORTED_RULES],
		};
		if (taxOutcome.payPeriodTds.gt(0)) {
			tdsLine = {
				component: incomeTaxStage.tdsComponentCode,
				code: incomeTaxStage.tdsComponentCode,
				amount: taxOutcome.payPeriodTds,
			};
		}
	}

	const statutoryDeductions: StatutoryPayrollLine[] = [
		...contributions.deductions.map((line) => ({
			component: line.component,
			code: slugify(line.component),
			amount: line.amount,
		})),
		...(tdsLine ? [tdsLine] : []),
	];
	const statutoryEmployer: StatutoryPayrollLine[] =
		contributions.employerContributions.map((line) => ({
			component: line.component,
			code: slugify(line.component),
			amount: line.amount,
		}));

	// Duplicate protection: no emitted regional line may also be priced by
	// the structure, and an ESI-cleared structure employer row must not stay
	// payable beside the statutory stage.
	const structureCodes = new Set<string>();
	const structureNames = new Set<string>();
	for (const section of [
		structure.components.earnings ?? [],
		structure.components.deductions ?? [],
		structure.components.employerContributions ?? [],
	]) {
		for (const component of section) {
			structureCodes.add(component.code);
			structureNames.add(normalizedName(nameFor(component.code)));
		}
	}
	const seenStatutoryCodes = new Set<string>();
	for (const line of [...statutoryDeductions, ...statutoryEmployer]) {
		if (
			seenStatutoryCodes.has(line.code) ||
			structureCodes.has(line.code) ||
			structureNames.has(normalizedName(line.component))
		) {
			blockers.push({
				code: 'duplicate_statutory_line',
				component: line.component,
				message: `Statutory component ${line.component} is already priced by a structure line. Remove the structure row or resolve the conflict before calculating.`,
			});
		}
		seenStatutoryCodes.add(line.code);
	}
	if (contributions.esi.employerDisposition === 'cleared') {
		const clearedName = normalizedName('Employer State Insurance');
		const conflict = (structure.components.employerContributions ?? []).find(
			(component) => normalizedName(nameFor(component.code)) === clearedName
		);
		if (conflict) {
			blockers.push({
				code: 'statutory_employer_conflict',
				component: 'Employer State Insurance',
				message: `Structure employer component ${conflict.code} names Employer State Insurance, which the statutory stage clears for this period. Remove the structure row or resolve the conflict before calculating.`,
			});
		}
	}
	if (blockers.length > 0) {
		return blocked({
			...derivedEvidence,
			dispositions,
			incomeTax: incomeTaxProvenance,
		});
	}

	// Final run through the component seam so totals and rounding stay with
	// the structure calculator: structure sections first, regional lines
	// after structure deductions and after structure employer contributions.
	let slip: PayrollCalculationResult;
	try {
		slip = calculatePayrollComponents({
			...structure,
			statutory: {
				deductions: [
					...contributions.deductions.map((line) =>
						fixedStatutoryComponent(
							{
								component: line.component,
								code: slugify(line.component),
								amount: line.amount,
							},
							STATUTORY_PRECISION
						)
					),
					...(tdsLine && incomeTaxStage.kind === 'configured'
						? [fixedStatutoryComponent(tdsLine, incomeTaxStage.tdsPrecision)]
						: []),
				],
				employerContributions: statutoryEmployer.map((line) =>
					fixedStatutoryComponent(line, STATUTORY_PRECISION)
				),
			},
		});
	} catch (error) {
		blockers.push({
			code: 'final_calculation_failed',
			message: errorMessage(error),
		});
		return blocked({
			...derivedEvidence,
			dispositions,
			incomeTax: incomeTaxProvenance,
		});
	}

	const provenance: StatutoryPayrollProvenance = {
		...provenanceBase(),
		derivedEarnings: derivedEvidence.derivedEarnings,
		grossPay: derivedEvidence.grossPay,
		dispositions,
		incomeTax: incomeTaxProvenance,
		filingReadiness: filingReadiness(incomeTaxProvenance),
	};

	return deepFreeze({
		kind: 'calculated' as const,
		slip,
		statutory: {
			deductions: statutoryDeductions,
			employerContributions: statutoryEmployer,
			contributions,
			incomeTax: incomeTaxResult,
		},
		provenance,
	});
}
