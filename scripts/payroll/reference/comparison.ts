import { z } from 'zod';

const decimal = z
	.string()
	.regex(/^-?(0|[1-9]\d*)(\.\d+)?$/)
	.transform((value) => {
		const normalized = value.includes('.')
			? value.replace(/0+$/, '').replace(/\.$/, '')
			: value;
		return normalized === '-0' ? '0' : normalized;
	});

const componentRows = z.array(
	z.strictObject({ component: z.string().min(1), amount: decimal })
);
const slipTotals = z.strictObject({
	workingDays: decimal,
	paymentDays: decimal,
	leaveWithoutPay: decimal,
	workingHours: decimal,
	gross: decimal,
	totalDeductions: decimal,
	net: decimal,
	roundedNet: decimal,
	annualAssignmentCtc: decimal,
});
const componentTables = z.strictObject({
	earnings: componentRows,
	deductions: componentRows,
	employerContributions: componentRows,
});
const ecrFile = z.strictObject({
	filename: z.string().min(1),
	row_count: z.number().int().nonnegative(),
	content: z.string(),
});
const outcome = z.strictObject({
	slip: slipTotals.extend(componentTables.shape),
	ecr: ecrFile.optional(),
});

export type PayrollOutcome = z.input<typeof outcome>;

type Difference = {
	path: string;
	expected: unknown;
	actual: unknown;
};

/**
 * Project both systems to PayrollOutcome. A mismatch is reported at its exact field.
 * Earnings stay in structure order. Deductions and employer contributions are
 * compared by component name: upstream regional hooks re-append those rows in
 * an order that varies between fresh sites.
 */
function byComponent(
	rows: { component: string; amount: string }[]
): { component: string; amount: string }[] {
	return [...rows].sort((a, b) => a.component.localeCompare(b.component));
}
export function comparePayrollOutcome(
	reference: unknown,
	candidate: unknown
): Difference[] {
	const expected = outcome.parse(reference);
	const actual = outcome.parse(candidate);
	const differences: Difference[] = [];

	function compare(
		path: string,
		expectedValue: unknown,
		actualValue: unknown
	): void {
		if (expectedValue !== actualValue) {
			differences.push({ path, expected: expectedValue, actual: actualValue });
		}
	}

	for (const field of slipTotals.keyof().options) {
		compare(`slip.${field}`, expected.slip[field], actual.slip[field]);
	}

	for (const table of componentTables.keyof().options) {
		const expectedRows =
			table === 'earnings'
				? expected.slip[table]
				: byComponent(expected.slip[table]);
		const actualRows =
			table === 'earnings'
				? actual.slip[table]
				: byComponent(actual.slip[table]);
		for (
			let index = 0;
			index < Math.max(expectedRows.length, actualRows.length);
			index++
		) {
			const expectedRow = expectedRows[index];
			const actualRow = actualRows[index];
			const path = `slip.${table}[${index}]`;
			if (expectedRow && actualRow) {
				compare(
					`${path}.component`,
					expectedRow.component,
					actualRow.component
				);
				compare(`${path}.amount`, expectedRow.amount, actualRow.amount);
			} else {
				compare(path, expectedRow, actualRow);
			}
		}
	}

	if (expected.ecr && actual.ecr) {
		for (const field of ecrFile.keyof().options) {
			compare(`ecr.${field}`, expected.ecr[field], actual.ecr[field]);
		}
	} else {
		compare('ecr', expected.ecr, actual.ecr);
	}
	return differences;
}
