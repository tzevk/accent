/**
 * PayrollDraftReview — the #510 draft corrections the Payroll Run page
 * surfaces before Finalize: stale saved drafts (`readiness.stale_employees`)
 * with their reason and explicit per-employee Regenerate action, and the
 * per-employee failures a Generate returned. It lays out server facts only;
 * the page owns the `{ employee_id, month, regenerate: true }` post, and
 * Regenerate stays disabled for a locked (finalized/paid) month.
 */

export interface StalePayrollEmployee {
	employee_id: number;
	employee_name: string;
	reason: string;
}

export interface PayrollGenerationBlocker {
	code?: string | null;
	message?: string | null;
	action?: string | null;
}

export interface PayrollGenerationFailure {
	employee_id?: number | null;
	employee_name?: string | null;
	name?: string | null;
	message?: string | null;
	error?: string | null;
	code?: string | null;
	reason?: string | null;
	blockers?: readonly PayrollGenerationBlocker[] | null;
}

export interface PayrollGenerationSummary {
	created: number;
	skipped: number;
	failed: number;
	monthLabel?: string | null;
	streamLabel?: string | null;
}

export interface PayrollDraftReviewProps {
	staleEmployees?: readonly StalePayrollEmployee[];
	generationFailures?: readonly PayrollGenerationFailure[];
	generationSummary?: PayrollGenerationSummary | null;
	onRegenerate?: (employee: StalePayrollEmployee) => void;
	regeneratingEmployeeId?: number | null;
	/** True when the month is locked; regeneration must never touch it. */
	regenerateDisabled?: boolean;
}

type GenerationResultsShape =
	| {
			failures?: readonly PayrollGenerationFailure[] | null;
			errors?: readonly PayrollGenerationFailure[] | null;
	  }
	| null
	| undefined;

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
	return failures.map((failure) => {
		const mapped: PayrollGenerationFailure = {
			employee_id: failure.employee_id ?? null,
			employee_name: failure.employee_name ?? failure.name ?? null,
			message: failure.message ?? failure.error ?? null,
		};
		if (failure.code !== undefined) mapped.code = failure.code;
		if (failure.reason !== undefined) mapped.reason = failure.reason;
		if (Array.isArray(failure.blockers)) mapped.blockers = failure.blockers;
		return mapped;
	});
}

/**
 * The stale reason codes readiness returns, as sentences HR can act on. A
 * prose reason (older payloads) is shown as recorded.
 */
const FAILURE_CODE_LABELS: Record<string, string> = {
	missing_attendance: 'Missing attendance records',
	missing_time: 'Missing time records',
	missing_project_time: 'Missing project time',
	fallback_unconfirmed: 'Attendance fallback needs HR confirmation',
	pay_basis_missing: 'Pay Basis missing',
	hourly_wage_missing: 'Hourly wage missing',
	pf_wage_base_missing: 'PF wage base missing',
	esi_wage_base_missing: 'ESI wage base missing',
	income_tax_evidence_missing: 'Income tax evidence missing',
	employment_dates_missing: 'Employment dates missing',
	salary_profile_missing: 'Salary Profile missing',
};

const STALE_REASON_LABELS: Record<string, string> = {
	missing_snapshot: 'No calculation snapshot is recorded (older draft)',
	snapshot_version_unsupported: 'Calculation snapshot is from an older version',
	agreement_changed: 'Salary agreement changed after this draft was generated',
	terms_changed: 'Pay terms changed after this draft was generated',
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

function failureLabel(
	failure: PayrollGenerationFailure,
	index: number
): string {
	return (
		failure.employee_name ||
		failure.name ||
		(failure.employee_id != null
			? `Employee #${failure.employee_id}`
			: `Employee ${index + 1}`)
	);
}

interface GenerationFailureGroup {
	key: string;
	label: string;
	message: string | null;
	action: string | null;
	failures: PayrollGenerationFailure[];
}

function groupGenerationFailures(
	failures: readonly PayrollGenerationFailure[]
): GenerationFailureGroup[] {
	const groups = new Map<string, GenerationFailureGroup>();
	for (const failure of failures) {
		const code = failure.code ?? failure.reason ?? null;
		const message = failure.message ?? failure.error ?? null;
		const key = code ? `code:${code}` : `message:${message ?? 'unknown'}`;
		let group = groups.get(key);
		if (!group) {
			group = {
				key,
				label: code
					? (FAILURE_CODE_LABELS[code] ?? code.replaceAll('_', ' '))
					: 'Generation failed',
				message,
				action: failure.blockers?.[0]?.action ?? null,
				failures: [],
			};
			groups.set(key, group);
		}
		group.failures.push(failure);
		if (!group.action && failure.blockers?.[0]?.action) {
			group.action = failure.blockers[0].action;
		}
	}
	return [...groups.values()];
}

export function PayrollDraftReview({
	staleEmployees = [],
	generationFailures = [],
	generationSummary = null,
	onRegenerate,
	regeneratingEmployeeId = null,
	regenerateDisabled = false,
}: PayrollDraftReviewProps) {
	const failureGroups = groupGenerationFailures(generationFailures);
	const streamLabel = generationSummary?.streamLabel ?? 'Payroll';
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
						Stale Payroll Slips
					</h3>
					<ul className="mt-2 divide-y divide-amber-200">
						{staleEmployees.map((employee) => {
							const regenerating =
								regeneratingEmployeeId === employee.employee_id;
							return (
								<li
									key={employee.employee_id}
									className="flex flex-wrap items-center justify-between gap-2 py-2"
								>
									<span className="text-sm text-amber-900">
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
										aria-label={
											regenerating
												? `Regenerating ${employee.employee_name} Payroll Slip…`
												: `Regenerate ${employee.employee_name} Payroll Slip`
										}
										title={
											regenerateDisabled
												? 'The month is locked by its finalized Payroll Run'
												: undefined
										}
										className="inline-flex items-center rounded-md bg-[#64126D] px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-[#52105a] disabled:opacity-50"
									>
										{regenerating ? 'Regenerating…' : 'Regenerate'}
									</button>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{generationFailures.length > 0 && (
				<section
					role="alert"
					aria-labelledby="payroll-generation-failures-heading"
					className="mb-6 rounded-xl border border-red-300 bg-red-50 p-4"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3
							id="payroll-generation-failures-heading"
							className="text-sm font-semibold text-red-900"
						>
							Payroll Slips not generated
						</h3>
						{generationSummary && (
							<span className="rounded-full border border-red-300 bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-900">
								{generationSummary.created} created · {generationSummary.failed}{' '}
								failed
							</span>
						)}
					</div>
					{generationSummary && (
						<p className="mt-2 text-sm font-medium text-red-900">
							{generationSummary.created === 0
								? `No slips were generated for ${streamLabel} employees in ${generationSummary.monthLabel ?? 'this month'}. ${generationSummary.failed} employee${generationSummary.failed === 1 ? '' : 's'} failed.`
								: `${generationSummary.created} slip${generationSummary.created === 1 ? '' : 's'} generated for ${streamLabel} employees in ${generationSummary.monthLabel ?? 'this month'}, but ${generationSummary.failed} failed.`}
							{generationSummary.skipped > 0
								? ` ${generationSummary.skipped} already had slips.`
								: ''}{' '}
							Fix the blockers below, then generate again.
						</p>
					)}
					<ul className="mt-3 space-y-3">
						{failureGroups.map((group) => (
							<li key={group.key}>
								<p className="text-sm font-semibold text-red-900">
									{group.label} — {group.failures.length} employee
									{group.failures.length === 1 ? '' : 's'}
								</p>
								{group.message && (
									<p className="mt-0.5 text-sm text-red-900">{group.message}</p>
								)}
								{group.action && (
									<p className="mt-0.5 text-xs text-red-800">{group.action}</p>
								)}
								<details className="mt-1 text-sm text-red-900">
									<summary className="cursor-pointer text-xs font-medium">
										Show employees
									</summary>
									<ul className="mt-1 list-disc space-y-1 pl-5">
										{group.failures.map((failure, index) => (
											<li key={`${failure.employee_id ?? 'unknown'}-${index}`}>
												<strong>{failureLabel(failure, index)}</strong>
												{failure.message && failure.message !== group.message
													? ` — ${failure.message}`
													: ''}
											</li>
										))}
									</ul>
								</details>
							</li>
						))}
					</ul>
				</section>
			)}
		</>
	);
}
