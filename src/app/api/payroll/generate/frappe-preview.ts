import { z } from 'zod';
import { statutoryIdSchema } from '@/lib/statutory-payroll-evidence';

/**
 * Request boundary for the explicit Frappe-calculator payroll preview
 * (#501, ADR-0040), reached only from `POST /api/payroll/generate` with
 * `preview: true` and `calculator: 'frappe'`.
 *
 * The caller supplies only the employee and the month. Company, tax and
 * Payroll Period evidence is never caller-supplied pricing input: the
 * shared `previewActivatedPayroll` seam reads the stored, reviewed
 * evidence, so any such field in the body is ignored by the route.
 * Validation here is structural only — a positive-integer employee id
 * and a strict `YYYY-MM` month — so an invalid month can never reach
 * the stored-evidence readers. Unknown top-level route fields are not
 * rejected, matching the existing generate route, which ignores body
 * fields it does not read.
 */

/** Strict `YYYY-MM` for a real calendar year the preview accepts. */
const frappeMonthSchema = z
	.string()
	.regex(
		/^[1-9]\d{3}-(0[1-9]|1[0-2])$/,
		'Enter the month as YYYY-MM for the Frappe calculator preview'
	);

const frappePreviewRequestSchema = z.strictObject({
	employeeId: statutoryIdSchema,
	month: frappeMonthSchema,
});

/** The two caller-supplied values the stored-evidence preview takes. */
export type FrappePreviewRequest = Readonly<{
	employeeId: number;
	month: string;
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
 * `employeeId` is the route's existing `employee_id` value, renamed here
 * to the shared preview argument name. Returns the first validation
 * issue as a plain message for the route's 400 envelope; never throws.
 */
export function parseFrappePreviewRequest(input: {
	employeeId: unknown;
	month: unknown;
}): FrappePreviewParseResult {
	const parsed = frappePreviewRequestSchema.safeParse(input);
	if (!parsed.success) {
		return { ok: false, error: firstIssueMessage(parsed.error) };
	}
	return {
		ok: true,
		value: {
			employeeId: parsed.data.employeeId,
			month: parsed.data.month,
		},
	};
}
