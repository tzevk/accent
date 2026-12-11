import { z } from 'zod';
import { statutoryIdSchema } from '@/lib/statutory-payroll-evidence';
import { statutoryCompanyKeySchema } from '@/server/payroll-statutory-evidence';
import type { StatutoryIncomeTaxEvidenceInput } from '@/server/payroll/statutory-inputs';

/**
 * Request boundary for the opt-in Frappe-calculator payroll preview (#501,
 * ADR-0040), reached only from `POST /api/payroll/generate` with
 * `preview: true` and `calculator: 'frappe'`.
 *
 * The route keeps its existing body vocabulary for the fields it already
 * owned (`employee_id`, `month`, `preview`); the new fields use the preview
 * service's own names (`companyKey`, `incomeTax`, `componentNames`) so the
 * nested `incomeTax` stage passes to `previewPayrollCalculation` verbatim,
 * with no translation layer. Validation is structural only: types, required
 * fields, and unknown keys inside `incomeTax` (strict objects). Semantic
 * rules the pipeline already blocks on — slab band values, earning-code
 * patterns, slab effective dates — stay with the service and return as
 * stage-tagged blockers, not 400s. `month` is stricter here than the legacy
 * route: exactly `YYYY-MM`, so an invalid month can never reach the service
 * throw. No defaults are invented: `companyKey` and `incomeTax` are required,
 * and `componentNames` passes through only when the caller supplied it.
 *
 * Unknown top-level route fields are not rejected here, matching the
 * existing generate route, which ignores body fields it does not read.
 */

const taxAmountSchema = z.union([z.string(), z.number()]);

const taxSlabBandSchema = z.strictObject({
	fromAmount: taxAmountSchema,
	toAmount: taxAmountSchema,
	percent: taxAmountSchema,
	condition: z.string().optional(),
});

const taxChargeBandSchema = z.strictObject({
	description: z.string(),
	percent: taxAmountSchema,
	minTaxableIncome: taxAmountSchema,
	maxTaxableIncome: taxAmountSchema,
});

/** Mirrors `IndiaTaxSlabDefinition` in `@/server/payroll/india-income-tax`. */
const taxSlabSchema = z.strictObject({
	name: z.string(),
	effectiveFrom: z.string(),
	disabled: z.boolean().optional(),
	allowTaxExemption: z.boolean(),
	standardTaxExemptionAmount: taxAmountSchema,
	taxReliefLimit: taxAmountSchema,
	marginalReliefLimit: taxAmountSchema,
	slabs: z.array(taxSlabBandSchema),
	surchargeSlabs: z.array(taxChargeBandSchema),
	otherTaxesAndCharges: z.array(taxChargeBandSchema),
});

/** Mirrors `ExplicitTaxAmount` in `@/server/payroll/india-income-tax`. */
const explicitTaxAmountSchema = z.discriminatedUnion('state', [
	z.strictObject({
		state: z.literal('explicit'),
		amount: taxAmountSchema,
	}),
	z.strictObject({ state: z.literal('missing') }),
	z.strictObject({ state: z.literal('unavailable') }),
]);

/**
 * Mirrors `StatutoryIncomeTaxEvidenceInput` in
 * `@/server/payroll/statutory-inputs` exactly. The parsed value is
 * annotated against that type in `parseFrappePreviewRequest`, so schema
 * drift from the service contract fails the build instead of slipping
 * through the route.
 */
const incomeTaxSchema = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('none') }),
	z.strictObject({
		kind: z.literal('configured'),
		taxSlab: taxSlabSchema,
		remainingSubPeriods: explicitTaxAmountSchema,
		taxableEarningCodes: z.array(z.string()),
		tdsComponentCode: z.string(),
		// Decimal places for the TDS line: a count, so an integer.
		tdsPrecision: z.number().int().nonnegative(),
		dependsOnPaymentDays: z.boolean().optional(),
	}),
]);

/** Strict `YYYY-MM` for a real calendar year the service period accepts. */
const frappeMonthSchema = z
	.string()
	.regex(
		/^[1-9]\d{3}-(0[1-9]|1[0-2])$/,
		'Enter the month as YYYY-MM for the Frappe calculator preview'
	);

const frappePreviewRequestSchema = z.strictObject({
	employeeId: statutoryIdSchema,
	month: frappeMonthSchema,
	companyKey: statutoryCompanyKeySchema,
	incomeTax: incomeTaxSchema,
	componentNames: z.record(z.string(), z.string()).optional(),
});

/** The exact argument `previewPayrollCalculation` takes, after validation. */
export type FrappePreviewRequest = Readonly<{
	employeeId: number;
	month: string;
	companyKey: string;
	incomeTax: StatutoryIncomeTaxEvidenceInput;
	componentNames?: Readonly<Record<string, string>>;
}>;

export type FrappePreviewParseResult =
	| Readonly<{ ok: true; value: FrappePreviewRequest }>
	| Readonly<{ ok: false; error: string }>;

function firstIssueMessage(error: z.ZodError): string {
	const issue = error.issues[0];
	if (!issue) return 'Invalid Frappe calculator preview request.';
	const field = issue.path.map(String).join('.');
	return field === '' ? issue.message : `${field}: ${issue.message}`;
}

/**
 * Parses the Frappe preview fields the route destructured from its body.
 * `employeeId` is the route's existing `employee_id` value, renamed here to
 * the service argument name. Returns the first validation issue as a plain
 * message for the route's 400 envelope; never throws.
 */
export function parseFrappePreviewRequest(input: {
	employeeId: unknown;
	month: unknown;
	companyKey: unknown;
	incomeTax: unknown;
	componentNames?: unknown;
}): FrappePreviewParseResult {
	const parsed = frappePreviewRequestSchema.safeParse(input);
	if (!parsed.success) {
		return { ok: false, error: firstIssueMessage(parsed.error) };
	}
	const { employeeId, month, companyKey, incomeTax, componentNames } =
		parsed.data;
	// Annotating against the service input type is the drift guard: if the
	// schemas above stop matching `StatutoryIncomeTaxEvidenceInput`, this
	// assignment no longer compiles.
	const serviceIncomeTax: StatutoryIncomeTaxEvidenceInput = incomeTax;
	const value: FrappePreviewRequest = {
		employeeId,
		month,
		companyKey,
		incomeTax: serviceIncomeTax,
		...(componentNames === undefined
			? {}
			: { componentNames: Object.fromEntries(Object.entries(componentNames)) }),
	};
	return { ok: true, value };
}
