import { z } from 'zod';
import { normalizeSalaryDate } from '@/lib/salary-profile-timeline';
// The component calculator is a pure module (Decimal/money only, no server
// APIs), so importing its validator here keeps review-time validation and
// pricing on the one restricted expression grammar, with no second parser.
import { validatePayrollComponentExpression } from '@/server/payroll/component-calculation';

export const payrollAgreementSource = 'payroll_agreements';
export const agreementDateSchema = z
	.string()
	.refine(
		(value) => normalizeSalaryDate(value) === value,
		'Enter a valid date'
	);
export const agreementIdSchema = z.number().int().positive();
export const agreementAmountPattern = '[0-9]{1,10}([.][0-9]{1,2})?';
const amountSchema = z
	.string()
	.regex(
		new RegExp(`^${agreementAmountPattern}$`),
		'Enter a non-negative amount with up to two decimal places'
	);

/** Slip fields the calculation owns; an agreement component may not reuse them. */
export const RESERVED_PAYROLL_COMPONENT_CODES = new Set([
	'payment_days',
	'total_working_days',
	'gross_pay',
	'leave_without_pay',
]);

const componentCodeSchema = z
	.string()
	.regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use a component code such as basic or hra');

/**
 * Boolean calculation flags a reviewed component may record. They stay
 * optional in the stored schema — with no Zod default — so a stored legacy
 * component (none of these fields) remains distinguishable from a component
 * that explicitly records `false`.
 */
export const PAYROLL_COMPONENT_BOOLEAN_FIELDS = [
	'statistical',
	'excludeFromTotal',
	'variableBasedOnTaxableSalary',
	'removeIfZero',
	'roundToInteger',
] as const;
export type PayrollComponentBooleanField =
	(typeof PAYROLL_COMPONENT_BOOLEAN_FIELDS)[number];

const componentBooleanMessages: Record<PayrollComponentBooleanField, string> = {
	statistical: 'Record whether this component is statistical.',
	excludeFromTotal: 'Record whether this component is excluded from the total.',
	variableBasedOnTaxableSalary:
		'Record whether this component is variable based on taxable salary.',
	removeIfZero: 'Record whether this component is removed when zero.',
	roundToInteger: 'Record whether this component rounds to an integer.',
};

/**
 * One stored agreement component (#501). Legacy components record only
 * `code`, `kind`, `amount`, and `proration` and decode unchanged; the
 * pricing adapter maps them at the precision and flags recorded before this
 * extension existed. A component that uses any expressiveness field
 * (`amountKind`, `formula`, `condition`, a flag, or `precision`) is an
 * explicit-rules component and must record `precision` and every flag —
 * see `hasExplicitPayrollComponentRules` and the terms validation below.
 * The separate synthesized hourly earning is not stored here; hourly terms
 * name it through `hourlyWageComponentCode`.
 */
const componentSchema = z.strictObject({
	code: componentCodeSchema,
	kind: z.enum(['earning', 'deduction', 'employer_contribution']),
	amountKind: z.enum(['fixed', 'formula']).optional(),
	amount: amountSchema.optional(),
	formula: z
		.string()
		.trim()
		.min(1, 'Enter a formula for this component.')
		.max(1000, 'Keep the formula to 1000 characters or fewer.')
		.optional(),
	condition: z
		.string()
		.trim()
		.min(
			1,
			'Enter a condition, or leave it out for an always-applies component.'
		)
		.max(1000, 'Keep the condition to 1000 characters or fewer.')
		.optional(),
	proration: z.enum(['fixed', 'payment_days']),
	statistical: z.boolean().optional(),
	excludeFromTotal: z.boolean().optional(),
	variableBasedOnTaxableSalary: z.boolean().optional(),
	removeIfZero: z.boolean().optional(),
	roundToInteger: z.boolean().optional(),
	/** Decimal places the calculator rounds this component to, 0 through 6. */
	precision: z
		.number()
		.int('Precision must be a whole number from 0 to 6.')
		.min(0, 'Precision must be a whole number from 0 to 6.')
		.max(6, 'Precision must be a whole number from 0 to 6.')
		.optional(),
});

export type PayrollAgreementComponentInput = z.infer<typeof componentSchema>;

/**
 * Whether a component records explicit calculation rules beyond the legacy
 * `{code, kind, amount, proration}` shape. Such a component must state its
 * precision and every flag; the pricing adapter blocks a directly supplied
 * explicit-rules component that omits either instead of inventing a value.
 */
export function hasExplicitPayrollComponentRules(
	component: PayrollAgreementComponentInput
): boolean {
	return (
		component.amountKind !== undefined ||
		component.formula !== undefined ||
		component.condition !== undefined ||
		component.precision !== undefined ||
		PAYROLL_COMPONENT_BOOLEAN_FIELDS.some(
			(field) => component[field] !== undefined
		)
	);
}

const termsFields = {
	payStream: z.enum(['payroll', 'contract']),
	components: z.array(componentSchema).max(40),
};

const monthlyTermsSchema = z.strictObject({
	...termsFields,
	payBasis: z.literal('monthly'),
});

const hourlyTermsSchema = z.strictObject({
	...termsFields,
	payBasis: z.literal('hourly'),
	hourlyWage: amountSchema,
	/**
	 * The earning component priced by Agreed Hourly Wage × submitted Payable
	 * Hours. It names a distinct earning (for example `basic_wage`); the other
	 * stored components keep their own recorded amounts or formulas. New
	 * reviews must record it.
	 */
	hourlyWageComponentCode: componentCodeSchema.refine(
		(code) => !RESERVED_PAYROLL_COMPONENT_CODES.has(code),
		'This code is reserved for a Payroll Slip field. Choose another hourly wage component code.'
	),
});

/** Hourly terms recorded before `hourlyWageComponentCode` existed. */
const legacyHourlyTermsSchema = z.strictObject({
	...termsFields,
	payBasis: z.literal('hourly'),
	hourlyWage: amountSchema,
});

export const payrollAgreementTermsSchema = z
	.discriminatedUnion('payBasis', [monthlyTermsSchema, hourlyTermsSchema])
	.superRefine((terms, context) => {
		if (
			terms.payBasis === 'monthly' &&
			!terms.components.some(({ kind }) => kind === 'earning')
		) {
			context.addIssue({
				code: 'custom',
				path: ['components'],
				message:
					'Enter at least one monthly earning, including an explicit zero if agreed.',
			});
		}
		if (
			new Set(terms.components.map(({ code }) => code)).size !==
			terms.components.length
		) {
			context.addIssue({
				code: 'custom',
				path: ['components'],
				message: 'Use each component code only once.',
			});
		}
		if (
			terms.payBasis === 'hourly' &&
			terms.components.some(
				({ code }) => code === terms.hourlyWageComponentCode
			)
		) {
			context.addIssue({
				code: 'custom',
				path: ['hourlyWageComponentCode'],
				message:
					'Use a different code for the hourly wage component and for each fixed component.',
			});
		}
		// References resolve in calculator evaluation order, not flat stored
		// order: earnings first (the synthesized hourly earning last among
		// them), then deductions, then employer contributions. A formula or
		// condition may therefore name the slip context fields and codes
		// evaluated before it, never itself or a later component.
		const hourlyWageComponentCode =
			terms.payBasis === 'hourly' ? terms.hourlyWageComponentCode : null;
		const availableReferences: string[] = [];
		const allowedReferencesByIndex = new Map<number, readonly string[]>();
		for (const sectionKind of [
			'earning',
			'deduction',
			'employer_contribution',
		] as const) {
			terms.components.forEach((component, index) => {
				if (component.kind !== sectionKind) return;
				allowedReferencesByIndex.set(index, [...availableReferences]);
				availableReferences.push(component.code);
			});
			if (sectionKind === 'earning' && hourlyWageComponentCode) {
				availableReferences.push(hourlyWageComponentCode);
			}
		}
		terms.components.forEach((component, index) => {
			const fieldPath = (field: string) => ['components', index, field];
			if (RESERVED_PAYROLL_COMPONENT_CODES.has(component.code)) {
				context.addIssue({
					code: 'custom',
					path: fieldPath('code'),
					message:
						'This code is reserved for a Payroll Slip field. Choose another component code.',
				});
			}
			const amountKind = component.amountKind ?? 'fixed';
			if (amountKind === 'fixed') {
				if (component.amount === undefined) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('amount'),
						message: 'Enter an amount for this fixed component.',
					});
				}
				if (component.formula !== undefined) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('formula'),
						message:
							'A fixed component cannot record a formula. Choose the formula calculation type or remove the formula.',
					});
				}
			} else {
				if (component.amount !== undefined) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('amount'),
						message:
							'A formula component cannot record a fixed amount. Choose the fixed calculation type or remove the amount.',
					});
				}
				if (component.formula === undefined) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('formula'),
						message: 'Enter a formula for this component.',
					});
				}
			}
			if (hasExplicitPayrollComponentRules(component)) {
				if (component.precision === undefined) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('precision'),
						message:
							'Record the precision for this component as a whole number from 0 to 6.',
					});
				}
				for (const field of PAYROLL_COMPONENT_BOOLEAN_FIELDS) {
					if (component[field] === undefined) {
						context.addIssue({
							code: 'custom',
							path: fieldPath(field),
							message: componentBooleanMessages[field],
						});
					}
				}
			}
			const references = allowedReferencesByIndex.get(index) ?? [];
			if (amountKind === 'formula' && component.formula !== undefined) {
				try {
					validatePayrollComponentExpression({
						code: component.code,
						expression: component.formula,
						mode: 'formula',
						references,
					});
				} catch (error) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('formula'),
						message:
							error instanceof Error
								? error.message
								: `The formula for component ${component.code} is not supported.`,
					});
				}
			}
			if (component.condition !== undefined) {
				try {
					validatePayrollComponentExpression({
						code: component.code,
						expression: component.condition,
						mode: 'condition',
						references,
					});
				} catch (error) {
					context.addIssue({
						code: 'custom',
						path: fieldPath('condition'),
						message:
							error instanceof Error
								? error.message
								: `The condition for component ${component.code} is not supported.`,
					});
				}
			}
		});
	});

/**
 * Terms a new review can record and the calculation can price. Components
 * may be legacy-shaped (fixed amount only) or record explicit calculation
 * rules; both decode here, and stored JSON keeps missing fields absent so
 * explicit `false`/`0` values stay distinguishable from legacy components.
 */
export type PayrollAgreementTerms = z.infer<typeof payrollAgreementTermsSchema>;
export type PayrollAgreementComponent =
	PayrollAgreementTerms['components'][number];

/**
 * Hourly terms as stored before the wage-component field existed. The missing
 * selection is preserved as an explicit `null` so resolution can treat the
 * agreement as unresolved instead of guessing a component.
 */
export type LegacyHourlyPayrollAgreementTerms = Readonly<{
	payBasis: 'hourly';
	payStream: PayrollAgreementTerms['payStream'];
	hourlyWage: string;
	hourlyWageComponentCode: null;
	components: PayrollAgreementComponent[];
}>;

/** Terms decoded from the separate Payroll Agreements table, legacy included. */
export type StoredPayrollAgreementTerms =
	| PayrollAgreementTerms
	| LegacyHourlyPayrollAgreementTerms;

/**
 * Parses stored terms at the persistence boundary. Complete current terms
 * parse as themselves; pre-feature hourly terms without a wage component
 * parse to the explicit unresolved legacy shape. Anything else throws the
 * current schema error, so corrupt terms never decode as reviewed.
 */
export function parseStoredPayrollAgreementTerms(
	value: unknown
): StoredPayrollAgreementTerms {
	const complete = payrollAgreementTermsSchema.safeParse(value);
	if (complete.success) return complete.data;
	const legacy = legacyHourlyTermsSchema.safeParse(value);
	if (legacy.success) {
		return { ...legacy.data, hourlyWageComponentCode: null };
	}
	throw complete.error;
}

/** Whether stored terms carry every selection the calculation needs. */
export function isCompletePayrollAgreementTerms(
	terms: StoredPayrollAgreementTerms
): terms is PayrollAgreementTerms {
	if (terms.payBasis === 'monthly') return true;
	return (
		typeof terms.hourlyWageComponentCode === 'string' &&
		terms.hourlyWageComponentCode !== ''
	);
}
export type LegacySalarySnapshot = Record<string, string | number | null>;

export interface PayrollAgreement {
	id: number;
	employeeId: number;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	isEligible: boolean;
	legacyProfileId: number | null;
	legacySnapshot: LegacySalarySnapshot | null;
	terms: StoredPayrollAgreementTerms | null;
	reviewedAt: string | null;
	reviewedBy: number | null;
	version: number;
}

/** Client and server write contract for the Payroll Agreements route (#501). */
export type PayrollAgreementCommandInput =
	| { operation: 'copy'; employeeId: number }
	| {
			operation: 'review';
			employeeId: number;
			target: { id: number; version: number } | null;
			effectiveFrom: string;
			effectiveTo: string | null;
			terms: PayrollAgreementTerms;
	  };

export type PayrollAgreementResolution =
	| {
			kind: 'reviewed';
			source: typeof payrollAgreementSource;
			agreement: Omit<PayrollAgreement, 'legacySnapshot' | 'isEligible'> & {
				terms: PayrollAgreementTerms;
				effectiveFrom: string;
				reviewedAt: string;
				reviewedBy: number;
			};
	  }
	| { kind: 'missing'; message: string }
	| { kind: 'unreviewed'; agreementId: number; message: string }
	| { kind: 'ambiguous'; agreementIds: number[]; message: string }
	| { kind: 'unavailable'; message: string };

export function selectPayrollAgreement(
	agreements: readonly PayrollAgreement[],
	asOf: string
): PayrollAgreementResolution {
	const covering = agreements.filter(
		(row) =>
			row.isEligible &&
			(row.effectiveFrom === null || row.effectiveFrom <= asOf) &&
			(row.effectiveTo === null || asOf <= row.effectiveTo)
	);
	if (covering.length > 1) {
		return {
			kind: 'ambiguous',
			agreementIds: covering.map(({ id }) => id),
			message: `Multiple payroll agreements cover ${asOf}. Review their effective dates.`,
		};
	}
	const row = covering[0];
	if (!row) {
		return { kind: 'missing', message: `No payroll agreement covers ${asOf}.` };
	}
	const { terms, effectiveFrom, reviewedAt, reviewedBy } = row;
	if (
		terms === null ||
		effectiveFrom === null ||
		reviewedAt === null ||
		reviewedBy === null
	) {
		return {
			kind: 'unreviewed',
			agreementId: row.id,
			message: `Review payroll agreement #${row.id} before calculating pay.`,
		};
	}
	if (!isCompletePayrollAgreementTerms(terms)) {
		// Only pre-feature hourly terms can be incomplete here: they record a
		// wage but never named the component it prices. Stay unresolved until
		// a reviewer records that selection; never guess one.
		return {
			kind: 'unreviewed',
			agreementId: row.id,
			message: `Record the hourly wage component for payroll agreement #${row.id} before calculating pay.`,
		};
	}
	return {
		kind: 'reviewed',
		source: payrollAgreementSource,
		agreement: {
			id: row.id,
			employeeId: row.employeeId,
			legacyProfileId: row.legacyProfileId,
			effectiveFrom,
			effectiveTo: row.effectiveTo,
			terms,
			reviewedAt,
			reviewedBy,
			version: row.version,
		},
	};
}
