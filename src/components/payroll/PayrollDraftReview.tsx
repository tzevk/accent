/**
 * PayrollDraftReview — the #510 draft corrections the Payroll Run page must
 * surface before Finalize:
 *
 * - `staleEmployees` (`readiness.stale_employees`): saved drafts whose recorded
 *   calculation no longer matches the current terms/time evidence, plus older
 *   drafts with no calculation snapshot at all. Each is named with its reason
 *   and can only be replaced by the explicit per-employee Regenerate action —
 *   nothing here overwrites a slip silently.
 * - `generationFailures`: the per-employee failures a Generate returned, so
 *   one blocked employee is named (with the corrective message) while the
 *   valid employees still got their drafts.
 *
 * This component lays those server facts out. It never reprices a slip: the
 * Regenerate button posts the explicit `{ employee_id, month, regenerate:
 * true }` command the page owns, and it stays disabled for a locked
 * (finalized/paid) month.
 */

export interface StalePayrollEmployee {
	employee_id: number;
	employee_name: string;
	reason: string;
}

export interface PayrollGenerationFailure {
	employee_id?: number | null;
	employee_name?: string | null;
	name?: string | null;
	message?: string | null;
	error?: string | null;
}

export interface PayrollDraftReviewProps {
	staleEmployees?: readonly StalePayrollEmployee[];
	generationFailures?: readonly PayrollGenerationFailure[];
	onRegenerate?: (employee: StalePayrollEmployee) => void;
	regeneratingEmployeeId?: number | null;
	/** True when the month is locked; regeneration must never touch it. */
	regenerateDisabled?: boolean;
}

type GenerationResultsShape = {
	failures?: readonly PayrollGenerationFailure[] | null;
	errors?: readonly PayrollGenerationFailure[] | null;
} | null | undefined;

/**
 * The per-employee failures of a Generate response, named with a message.
 * The current contract returns `results.failures[]` as
 * `{ employee_id, employee_name, message }`; the legacy `results.errors[]`
 * (`{ employee_id, name, error }`) is read the same way so a mixed month
 * never loses a name. The numeric `results.failed` count is untouched —
 * callers keep using it for their summary line.
 */
export function generationFailuresFromResults(
	results: GenerationResultsShape
): PayrollGenerationFailure[] {
	if (!results) return [];
	const failures = results.failures ?? results.errors ?? [];
	return failures.map((failure) => ({
		employee_id: failure.employee_id ?? null,
		employee_name: failure.employee_name ?? failure.name ?? null,
		message: failure.message ?? failure.error ?? null,
	}));
}

/**
 * The stale reason codes readiness returns, as sentences HR can act on. A
 * prose reason (older payloads) is shown as recorded.
 */
const STALE_REASON_LABELS: Record<string, string> = {
	missing_snapshot: 'No calculation snapshot is recorded (older draft)',
	snapshot_version_unsupported:
		'Calculation snapshot is from an older version',
	agreement_changed:
		'Salary agreement changed after this draft was generated',
	terms_changed:
		'Pay terms changed after this draft was generated',
	income_tax_changed:
		'Income tax evidence changed after this draft was generated',
	time_changed:
		'Timesheet or attendance evidence changed after this draft was generated',
	adjustments_changed:
		'A signed payroll adjustment was recorded after this draft was generated — regenerate to price it once',
};

export function staleReasonLabel(reason: string): string {
	return STALE_REASON_LABELS[reason] ?? reason;
}

function failureLabel(failure: PayrollGenerationFailure, index: number): string {
	return (
		failure.employee_name ||
		failure.name ||
		(failure.employee_id != null
			? `Employee #${failure.employee_id}`
			: `Employee ${index + 1}`)
	);
}

export function PayrollDraftReview({
	staleEmployees = [],
	generationFailures = [],
	onRegenerate,
	regeneratingEmployeeId = null,
	regenerateDisabled = false,
}: PayrollDraftReviewProps) {
	if (staleEmployees.length === 0 && generationFailures.length === 0) {
		return null;
	}

	return (
		<>
			{staleEmployees.length > 0 && (
				<section
					aria-labelledby="payroll-stale-drafts-heading"
					className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4"
				>
					<h3
						id="payroll-stale-drafts-heading"
						className="text-sm font-semibold text-amber-900"
					>
						Old or stale Payroll Slips need regeneration
					</h3>
					<p className="mt-1 text-sm text-amber-900">
						These saved drafts were priced from older terms or carry no
						calculation snapshot. Review them, then regenerate each one
						explicitly — the month cannot finalize while a stale draft
						remains.
					</p>
					<ul className="mt-3 space-y-2">
						{staleEmployees.map((employee) => {
							const regenerating =
								regeneratingEmployeeId === employee.employee_id;
							return (
								<li
									key={employee.employee_id}
									className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2"
								>
									<span className="text-sm text-gray-800">
										<strong>{employee.employee_name}</strong> —{' '}
										{staleReasonLabel(employee.reason)}
									</span>
									<button
										type="button"
										onClick={() => onRegenerate?.(employee)}
										disabled={
											regenerateDisabled || !onRegenerate || regenerating
										}
										aria-busy={regenerating || undefined}
										title={
											regenerateDisabled
												? 'The month is locked by its finalized Payroll Run'
												: undefined
										}
										className="inline-flex items-center px-3 py-1.5 bg-[#64126D] text-white rounded-lg hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
									>
										{regenerating
											? `Regenerating ${employee.employee_name} Payroll Slip…`
											: `Regenerate ${employee.employee_name} Payroll Slip`}
									</button>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{generationFailures.length > 0 && (
				<section
					aria-labelledby="payroll-generation-failures-heading"
					className="mb-6 rounded-xl border border-red-200 bg-red-50 p-4"
				>
					<h3
						id="payroll-generation-failures-heading"
						className="text-sm font-semibold text-red-900"
					>
						Employees whose Payroll Slip was not generated
					</h3>
					<p className="mt-1 text-sm text-red-900">
						Valid employees still received their drafts. Fix each reason
						below, then generate again for that employee.
					</p>
					<ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-900">
						{generationFailures.map((failure, index) => (
							<li key={`${failure.employee_id ?? 'unknown'}-${index}`}>
								<strong>{failureLabel(failure, index)}</strong> —{' '}
								{failure.message ||
									failure.error ||
									'Generation failed for this employee.'}
							</li>
						))}
					</ul>
				</section>
			)}
		</>
	);
}
