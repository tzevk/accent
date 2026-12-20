/**
 * Shared row-reading helpers for the deputation server modules
 * (`client-deployments.ts`, `deputation-billing.ts`,
 * `deputation-settlement.ts`, `legacy-manhour-adoption.ts`).
 *
 * The row readers and query runner are byte-for-byte the behavior each
 * module previously copied. Only the typed error differs per module, so
 * callers pass a factory that builds their own error class and every
 * refusal keeps its original type, status and code. Month parsing stays
 * with the caller too: `requireDeputationMonth` receives the module's
 * `parseClientDeploymentMonth` rather than importing it here, which keeps
 * this module free of a runtime import cycle with `client-deployments`.
 */

import type {
	ClientDeploymentExecutor,
	ParsedClientDeploymentMonth,
} from './client-deployments';

export type DeputationDbRow = Record<string, unknown>;

export type DeputationDomainErrorFactory = (
	status: number,
	code: string,
	message: string
) => Error;

export function rowText(row: DeputationDbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value);
}

export function rowTimestamp(row: DeputationDbRow, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) return value.toISOString();
	return String(value);
}

export function rowNumber(row: DeputationDbRow, key: string): number {
	const value = row[key];
	const num = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(num) ? num : 0;
}

export function createDeputationRunRows(
	makeError: DeputationDomainErrorFactory
) {
	return async function runRows(
		executor: ClientDeploymentExecutor,
		sqlText: string,
		params: unknown[]
	): Promise<DeputationDbRow[]> {
		const run = executor.query ?? executor.execute;
		if (!run) {
			throw makeError(
				500,
				'executor_unavailable',
				'A database executor is required'
			);
		}
		const [rows] = await run.call(executor, sqlText, params);
		return Array.isArray(rows) ? (rows as DeputationDbRow[]) : [];
	};
}

export function requireDeputationPositiveId(
	value: number,
	field: string,
	makeError: DeputationDomainErrorFactory
): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw makeError(
			400,
			'invalid_input',
			`${field} must be a positive integer`
		);
	}
	return value;
}

export function requireDeputationMonth(
	input: string,
	makeError: DeputationDomainErrorFactory,
	parseMonth: (input: unknown) => ParsedClientDeploymentMonth | null
): ParsedClientDeploymentMonth {
	const parsed = parseMonth(input);
	if (!parsed) {
		throw makeError(400, 'invalid_month', 'month must be a YYYY-MM month');
	}
	return parsed;
}
