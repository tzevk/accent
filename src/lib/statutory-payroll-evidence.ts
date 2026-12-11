import { z } from 'zod';
import { normalizeSalaryDate } from '@/lib/salary-profile-timeline';

/**
 * Reviewed statutory payroll evidence contracts (#501, ADR-0040).
 *
 * These schemas describe the durable evidence the statutory pipeline needs
 * but Accent did not record before: dated company toggles, dated employee
 * statutory elections, and reviewed opening figures for periods where
 * recorded Payroll Slips do not supply a figure. Amounts are decimal
 * strings, never numbers, so a stored value round-trips exactly. A null
 * figure means "not asserted"; it never means zero. An explicit zero is a
 * recorded zero and stays distinct from a missing assertion.
 *
 * Selection mirrors the Payroll Agreement rule: exactly one reviewed record
 * may cover a date. No cover is `missing`, an unreviewed cover is
 * `unreviewed`, and two covers are `ambiguous` — never resolved by row
 * order or latest-start preference.
 */

export const statutoryCompanySettingsSource =
	'payroll_statutory_company_settings';
export const statutoryEmployeeEligibilitySource =
	'payroll_statutory_employee_eligibility';
export const statutoryOpeningsSource = 'payroll_statutory_openings';

export const statutoryDateSchema = z
	.string()
	.refine(
		(value) => normalizeSalaryDate(value) === value,
		'Enter a valid calendar date as YYYY-MM-DD'
	);

export const statutoryIdSchema = z.number().int().positive();

/** Non-negative rupee amount with at most two decimal places, as text. */
export const statutoryAmountSchema = z
	.string()
	.regex(
		/^(0|[1-9][0-9]{0,14})([.][0-9]{1,2})?$/,
		'Enter a non-negative amount with up to two decimal places'
	);

const monthStartSchema = statutoryDateSchema.refine(
	(value) => value.endsWith('-01'),
	'Enter the first day of a payroll month as YYYY-MM-01'
);

function coverageSchema<Amount extends z.ZodTypeAny>(amount: Amount) {
	return z
		.strictObject({
			amount,
			coversFromMonth: monthStartSchema,
			coversThroughMonth: monthStartSchema,
		})
		.superRefine((value, context) => {
			if (value.coversFromMonth > value.coversThroughMonth) {
				context.addIssue({
					code: 'custom',
					path: ['coversThroughMonth'],
					message:
						'The coverage end month must be on or after the coverage start month.',
				});
			}
		});
}

const moneyCoverageSchema = coverageSchema(statutoryAmountSchema);

const professionalTaxCoverageSchema = z
	.strictObject({
		grossAmount: statutoryAmountSchema,
		professionalTaxAmount: statutoryAmountSchema,
		coversFromMonth: monthStartSchema,
		coversThroughMonth: monthStartSchema,
	})
	.superRefine((value, context) => {
		if (value.coversFromMonth > value.coversThroughMonth) {
			context.addIssue({
				code: 'custom',
				path: ['coversThroughMonth'],
				message:
					'The coverage end month must be on or after the coverage start month.',
			});
		}
	});

/**
 * Company statutory toggles for one company identity, as the statutory
 * pipeline consumes them. `companyKey` is the caller's identity for the
 * company (for example the stored company name); this module never invents
 * or resolves one. When multi-company Payroll Settings are enabled, the
 * per-company row presence must be stated explicitly.
 */
export const statutoryCompanySettingsSchema = z
	.strictObject({
		epfEnabled: z.boolean(),
		esicEnabled: z.boolean(),
		professionalTaxEnabled: z.boolean(),
		lwfEnabled: z.boolean(),
		multiCompanyEnabled: z.boolean(),
		companyConfigured: z.boolean().optional(),
	})
	.superRefine((value, context) => {
		if (value.multiCompanyEnabled && value.companyConfigured === undefined) {
			context.addIssue({
				code: 'custom',
				path: ['companyConfigured'],
				message:
					'State whether this company has a row in multi-company Payroll Settings.',
			});
		}
	});

export type StatutoryCompanySettings = z.infer<
	typeof statutoryCompanySettingsSchema
>;

const vpfElectionSchema = z.discriminatedUnion('kind', [
	z.strictObject({
		kind: z.literal('amount'),
		amount: statutoryAmountSchema,
	}),
	z.strictObject({
		kind: z.literal('percentage'),
		percentage: z
			.string()
			.regex(
				/^(0|[1-9][0-9]{0,2})([.][0-9]{1,4})?$/,
				'Enter a percentage between 0 and 100'
			)
			.refine(
				(value) => Number(value) <= 100,
				'Enter a percentage between 0 and 100'
			),
	}),
]);

export type StatutoryVpfElection = z.infer<typeof vpfElectionSchema>;

/**
 * Employee statutory elections for one dated assignment. Joining/relieving
 * dates and gender keep their existing Accent source (`employees`); they are
 * not restated here. `employmentState: null` means no state has been
 * reviewed for this assignment — it is missing evidence, not a state.
 */
export const statutoryEmployeeEligibilitySchema = z.strictObject({
	epfApplicable: z.boolean(),
	contributeOnActualPfWage: z.boolean(),
	isPersonWithDisability: z.boolean(),
	lwfExempted: z.boolean(),
	employmentState: z
		.string()
		.trim()
		.min(1, 'Enter an employment state or record none reviewed')
		.nullable(),
	vpf: vpfElectionSchema.nullable(),
});

export type StatutoryEmployeeEligibility = z.infer<
	typeof statutoryEmployeeEligibilitySchema
>;

/**
 * Reviewed opening figures for one Indian fiscal year (April to March).
 *
 * Each figure names the payroll months its amount covers, so the reader can
 * reconcile it month by month against recorded slips and refuse any month
 * that neither source observes. `null` asserts nothing for that figure.
 * `otherIncomes` is the reviewed annual other-source income for the fiscal
 * year; `null` means the reviewer has not asserted it.
 */
export const statutoryOpeningsSchema = z.strictObject({
	taxableEarningsOpening: moneyCoverageSchema.nullable(),
	taxDeductedOpening: moneyCoverageSchema.nullable(),
	professionalTaxOpening: professionalTaxCoverageSchema.nullable(),
	otherIncomes: statutoryAmountSchema.nullable(),
});

export type StatutoryOpenings = z.infer<typeof statutoryOpeningsSchema>;
export type StatutoryOpeningCoverage = NonNullable<
	StatutoryOpenings['taxableEarningsOpening']
>;
export type StatutoryProfessionalTaxCoverage = NonNullable<
	StatutoryOpenings['professionalTaxOpening']
>;

// ── Stored records ──────────────────────────────────────────────────────

export interface StatutoryCompanySettingsRecord {
	id: number;
	companyKey: string;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	settings: StatutoryCompanySettings | null;
	reviewedBy: number | null;
	reviewedAt: string | null;
	version: number;
}

export interface StatutoryEmployeeEligibilityRecord {
	id: number;
	employeeId: number;
	effectiveFrom: string | null;
	effectiveTo: string | null;
	eligibility: StatutoryEmployeeEligibility | null;
	reviewedBy: number | null;
	reviewedAt: string | null;
	version: number;
}

export interface StatutoryOpeningRecord {
	id: number;
	employeeId: number;
	/** First day of the Indian fiscal year this record asserts figures for. */
	fiscalYearStart: string;
	openings: StatutoryOpenings;
	reviewedBy: number;
	reviewedAt: string;
	version: number;
}

// ── Date selection ──────────────────────────────────────────────────────

export type StatutoryCompanySettingsResolution =
	| {
			kind: 'reviewed';
			source: typeof statutoryCompanySettingsSource;
			record: Omit<StatutoryCompanySettingsRecord, 'settings'> & {
				settings: StatutoryCompanySettings;
				effectiveFrom: string;
				reviewedBy: number;
				reviewedAt: string;
			};
	  }
	| { kind: 'missing'; message: string }
	| { kind: 'unreviewed'; recordId: number; message: string }
	| { kind: 'ambiguous'; recordIds: readonly number[]; message: string }
	| { kind: 'unavailable'; message: string };

export type StatutoryEmployeeEligibilityResolution =
	| {
			kind: 'reviewed';
			source: typeof statutoryEmployeeEligibilitySource;
			record: Omit<StatutoryEmployeeEligibilityRecord, 'eligibility'> & {
				eligibility: StatutoryEmployeeEligibility;
				effectiveFrom: string;
				reviewedBy: number;
				reviewedAt: string;
			};
	  }
	| { kind: 'missing'; message: string }
	| { kind: 'unreviewed'; recordId: number; message: string }
	| { kind: 'ambiguous'; recordIds: readonly number[]; message: string }
	| { kind: 'unavailable'; message: string };

function covers(
	record: { effectiveFrom: string | null; effectiveTo: string | null },
	asOf: string
): boolean {
	return (
		(record.effectiveFrom === null || record.effectiveFrom <= asOf) &&
		(record.effectiveTo === null || asOf <= record.effectiveTo)
	);
}

export function selectStatutoryCompanySettings(
	records: readonly StatutoryCompanySettingsRecord[],
	asOf: string
): StatutoryCompanySettingsResolution {
	const covering = records.filter((record) => covers(record, asOf));
	if (covering.length > 1) {
		return {
			kind: 'ambiguous',
			recordIds: covering.map(({ id }) => id),
			message: `Multiple reviewed company statutory settings cover ${asOf}. Review their effective dates.`,
		};
	}
	const row = covering[0];
	if (!row) {
		return {
			kind: 'missing',
			message: `No company statutory settings cover ${asOf}.`,
		};
	}
	const { settings, effectiveFrom, reviewedBy, reviewedAt } = row;
	if (
		settings === null ||
		effectiveFrom === null ||
		reviewedAt === null ||
		reviewedBy === null
	) {
		return {
			kind: 'unreviewed',
			recordId: row.id,
			message: `Review company statutory settings #${row.id} before calculating statutory payroll.`,
		};
	}
	return {
		kind: 'reviewed',
		source: statutoryCompanySettingsSource,
		record: { ...row, settings, effectiveFrom, reviewedBy, reviewedAt },
	};
}

export function selectStatutoryEmployeeEligibility(
	records: readonly StatutoryEmployeeEligibilityRecord[],
	asOf: string
): StatutoryEmployeeEligibilityResolution {
	const covering = records.filter((record) => covers(record, asOf));
	if (covering.length > 1) {
		return {
			kind: 'ambiguous',
			recordIds: covering.map(({ id }) => id),
			message: `Multiple reviewed employee statutory eligibility records cover ${asOf}. Review their effective dates.`,
		};
	}
	const row = covering[0];
	if (!row) {
		return {
			kind: 'missing',
			message: `No employee statutory eligibility record covers ${asOf}.`,
		};
	}
	const { eligibility, effectiveFrom, reviewedBy, reviewedAt } = row;
	if (
		eligibility === null ||
		effectiveFrom === null ||
		reviewedAt === null ||
		reviewedBy === null
	) {
		return {
			kind: 'unreviewed',
			recordId: row.id,
			message: `Review employee statutory eligibility #${row.id} before calculating statutory payroll.`,
		};
	}
	return {
		kind: 'reviewed',
		source: statutoryEmployeeEligibilitySource,
		record: { ...row, eligibility, effectiveFrom, reviewedBy, reviewedAt },
	};
}
