import type { PoolConnection } from 'mysql2/promise';
import { salaryPeriodBounds } from '@/lib/salary-profile-timeline';
import {
	readPayrollCalculationInput,
	type PayrollCalculationBlocker,
	type PayrollCalculationEvidenceSummary,
	type PayrollCalculationInputResult,
} from './calculation-inputs';
import {
	readStatutoryPayrollInputs,
	type StatutoryInputBlocker,
	type StatutoryIncomeTaxEvidenceInput,
	type StatutoryPayrollEvidenceSummary,
	type StatutoryPayrollInputsResult,
} from './statutory-inputs';
import {
	calculatePayrollWithIndiaStatutory,
	type StatutoryPayrollBlocker,
	type StatutoryPayrollResult,
} from './statutory-pipeline';

/**
 * Read-only payroll preview composition (#501, ADR-0040). One service composes
 * the existing seams for one Employee and month — calculation inputs
 * (`calculation-inputs.ts`), statutory inputs (`statutory-inputs.ts`), and the
 * India statutory pipeline (`statutory-pipeline.ts`) — without writing,
 * locking, recording provenance or payroll use, or calling the legacy
 * calculator. A blocked preview preserves every stage's blocker, tagged with
 * the stage that produced it; a calculated preview carries the pipeline result
 * plus the input evidence a later draft slice needs for provenance recording.
 *
 * The caller owns the connection and supplies the company key and the
 * income-tax stage choice explicitly. This module never resolves a company
 * key, a dated slab, remaining sub-periods, or taxable earning codes, and
 * never falls back to legacy CTC or Logged Hours: both readers keep their
 * fail-closed behaviour.
 *
 * Component-name mapping: neither input builder returns the structure-code to
 * Frappe component-name mapping the pipeline uses for wage-head matching and
 * duplicate detection, so the caller supplies it explicitly through the
 * optional `componentNames` argument. When it is absent the mapping stays
 * empty — visible in the returned evidence and in the pipeline provenance —
 * and the pipeline keeps each code as its own name, exactly as it does for a
 * direct caller. The gap is reported, never guessed here.
 */

export type PayrollPreviewBlockerStage =
	| 'calculation-inputs'
	| 'statutory-inputs'
	| 'statutory-pipeline';

/** One stage's blocker, preserved verbatim and tagged with its stage. */
export type PayrollPreviewBlocker =
	| Readonly<{ stage: 'calculation-inputs' } & PayrollCalculationBlocker>
	| Readonly<{ stage: 'statutory-inputs' } & StatutoryInputBlocker>
	| Readonly<{ stage: 'statutory-pipeline' } & StatutoryPayrollBlocker>;

export type PayrollPreviewEvidence = Readonly<{
	period: Readonly<{ startDate: string; endDate: string }>;
	/** Agreement resolution, submitted-Timesheet, calendar, and settings evidence. */
	calculationInput: PayrollCalculationEvidenceSummary;
	/** Company/employee statutory evidence and figure reconciliation. */
	statutoryInputs: StatutoryPayrollEvidenceSummary;
	/** Caller-supplied code-to-Frappe-name mapping; empty when none was supplied. */
	componentNames: Readonly<Record<string, string>>;
}>;

export type PayrollPreviewResult =
	| Readonly<{
			kind: 'calculated';
			pipeline: Extract<StatutoryPayrollResult, { kind: 'calculated' }>;
			evidence: PayrollPreviewEvidence;
	  }>
	| Readonly<{
			kind: 'blocked';
			blockers: readonly PayrollPreviewBlocker[];
			evidence: PayrollPreviewEvidence;
	  }>;

/** The two input-stage results `composePayrollPreview` joins, plus the month. */
export type ComposePayrollPreviewInput = Readonly<{
	/** Payroll month as `YYYY-MM`; the pipeline period is derived from it. */
	month: string;
	calculationInput: PayrollCalculationInputResult;
	statutoryInputs: StatutoryPayrollInputsResult;
	componentNames?: Readonly<Record<string, string>>;
}>;

/**
 * Pure stage composition, exported so the joining logic is testable without a
 * database. Blocked input stages short-circuit the pipeline but never each
 * other: every blocked stage's reasons are preserved, in stage order. The
 * pipeline runs only when both input stages are ready.
 */
export function composePayrollPreview(
	input: ComposePayrollPreviewInput
): PayrollPreviewResult {
	const { start, end } = salaryPeriodBounds(input.month);
	const period = { startDate: start, endDate: end };
	const componentNames: Readonly<Record<string, string>> = {
		...(input.componentNames ?? {}),
	};
	const evidence: PayrollPreviewEvidence = {
		period,
		calculationInput: input.calculationInput.evidence,
		statutoryInputs: input.statutoryInputs.evidence,
		componentNames,
	};

	const blockers: PayrollPreviewBlocker[] = [];
	if (input.calculationInput.kind === 'blocked') {
		for (const reason of input.calculationInput.reasons) {
			blockers.push({ stage: 'calculation-inputs', ...reason });
		}
	}
	if (input.statutoryInputs.kind === 'blocked') {
		for (const reason of input.statutoryInputs.reasons) {
			blockers.push({ stage: 'statutory-inputs', ...reason });
		}
	}
	if (
		input.calculationInput.kind !== 'ready' ||
		input.statutoryInputs.kind !== 'ready'
	) {
		return { kind: 'blocked', blockers, evidence };
	}

	const pipeline = calculatePayrollWithIndiaStatutory({
		structure: input.calculationInput.input,
		period,
		company: input.statutoryInputs.inputs.company,
		employee: input.statutoryInputs.inputs.employee,
		incomeTax: input.statutoryInputs.inputs.incomeTax,
		componentNames,
	});
	if (pipeline.kind === 'blocked') {
		return {
			kind: 'blocked',
			blockers: pipeline.blockers.map((blocker) => ({
				stage: 'statutory-pipeline' as const,
				...blocker,
			})),
			evidence,
		};
	}
	return { kind: 'calculated', pipeline, evidence };
}

/**
 * Previews a new Frappe-rule Payroll Slip for one Employee and month on the
 * caller's connection. Both evidence readers always run — sequentially, on
 * the same connection — so a blocked preview preserves every stage's reasons
 * instead of stopping at the first failure; the pipeline stage then runs
 * only when both inputs are ready. Neither reader writes or locks, and this
 * service records no provenance or payroll use: it only reads.
 *
 * An invalid `month` throws from the period-bounds derivation shared with
 * the readers, matching their contract.
 */
export async function previewPayrollCalculation(
	connection: PoolConnection,
	input: Readonly<{
		employeeId: number;
		month: string;
		companyKey: string;
		incomeTax: StatutoryIncomeTaxEvidenceInput;
		componentNames?: Readonly<Record<string, string>>;
	}>
): Promise<PayrollPreviewResult> {
	const calculationInput = await readPayrollCalculationInput(connection, {
		employeeId: input.employeeId,
		month: input.month,
	});
	const statutoryInputs = await readStatutoryPayrollInputs(connection, {
		employeeId: input.employeeId,
		companyKey: input.companyKey,
		month: input.month,
		incomeTax: input.incomeTax,
	});
	return composePayrollPreview({
		month: input.month,
		calculationInput,
		statutoryInputs,
		componentNames: input.componentNames,
	});
}
