import { z } from 'zod';
import { normalizeSalaryDate } from '@/lib/salary-profile-timeline';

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
]);

const componentCodeSchema = z
	.string()
	.regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use a component code such as basic or hra');

const componentSchema = z.strictObject({
	code: componentCodeSchema,
	kind: z.enum(['earning', 'deduction', 'employer_contribution']),
	amount: amountSchema,
	proration: z.enum(['fixed', 'payment_days']),
});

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
	 * stored components keep their fixed amounts. New reviews must record it.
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
	});

/** Complete terms a new review can record and the calculation can price. */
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
