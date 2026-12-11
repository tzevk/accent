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

const componentSchema = z.strictObject({
	code: z
		.string()
		.regex(
			/^[a-z][a-z0-9_]{0,39}$/,
			'Use a component code such as basic or hra'
		),
	kind: z.enum(['earning', 'deduction', 'employer_contribution']),
	amount: amountSchema,
	proration: z.enum(['fixed', 'payment_days']),
});

const termsFields = {
	payStream: z.enum(['payroll', 'contract']),
	components: z.array(componentSchema).max(40),
};

export const payrollAgreementTermsSchema = z
	.discriminatedUnion('payBasis', [
		z.strictObject({ ...termsFields, payBasis: z.literal('monthly') }),
		z.strictObject({
			...termsFields,
			payBasis: z.literal('hourly'),
			hourlyWage: amountSchema,
		}),
	])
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
	});

export type PayrollAgreementTerms = z.infer<typeof payrollAgreementTermsSchema>;
export type PayrollAgreementComponent =
	PayrollAgreementTerms['components'][number];
export type LegacySalarySnapshot = Record<string, string | number | null>;

export interface PayrollAgreement {
	id: number;
	employeeId: number;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	isEligible: boolean;
	legacyProfileId: number | null;
	legacySnapshot: LegacySalarySnapshot | null;
	terms: PayrollAgreementTerms | null;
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
