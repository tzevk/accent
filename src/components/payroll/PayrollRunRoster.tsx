/**
 * PayrollRunRoster — the whole-month roster review for a Payroll Run
 * (issue #506), from the readiness payload of `GET /api/payroll/runs`.
 * It takes no stream filter, so the slips table's Payroll/Contract toggle
 * can never hide a whole-month blocker. A finalized run renders its saved
 * snapshot; a legacy run says no roster was saved instead of inventing one.
 */

import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { salaryWorkspaceHref } from '@/components/salary-profiles/salary-workspace-url';
import type {
	PayrollRunNamedBlocker,
	PayrollRunPayStream,
	PayrollRunReviewMember,
	PayrollRunRosterReview,
} from '@/lib/payroll-run-roster';

export type PayrollRunRosterBasis = 'live' | 'frozen' | 'legacy';

/** The roster review plus the frozen-snapshot provenance the API adds to it. */
export type PayrollRunRosterData = PayrollRunRosterReview & {
	readonly basis?: PayrollRunRosterBasis;
	readonly run_id?: number;
	readonly version?: number;
	readonly frozen_at?: string | null;
};

/**
 * The readiness payload this component reads. Every field is optional so a
 * partial or older payload still renders; the counts mirror the API's
 * completeness fields.
 */
export interface PayrollRunRosterReadiness {
	readonly basis?: PayrollRunRosterBasis;
	readonly eligible_count?: number | null;
	readonly slip_count?: number;
	readonly missing_slip_count?: number;
	readonly missing_profile_count?: number;
	readonly ambiguous_salary_count?: number;
	readonly unpriced_salary_count?: number;
	readonly employment_issue_count?: number;
	readonly unexpected_slip_count?: number;
	readonly excluded_count?: number;
	readonly can_finalize?: boolean;
	readonly roster?: PayrollRunRosterData | null;
	readonly blockers?: readonly PayrollRunNamedBlocker[];
	/** #510: saved drafts whose recorded calculation is old or stale. */
	readonly stale_employees?: readonly {
		readonly employee_id: number;
		readonly employee_name: string;
		readonly reason: string;
	}[];
	readonly stream_counts?: PayrollRunRosterReview['stream_counts'];
	readonly partial_month_count?: number;
}

export interface PayrollRunRosterProps {
	readonly readiness?: PayrollRunRosterReadiness | null;
	readonly monthLabel?: string;
	/** Generate one missing Payroll Slip; the page owns the write. */
	readonly onGenerateSlip?: (employee: PayrollRunNamedBlocker) => void;
	/** Regenerate one stale draft slip; the page owns the write. */
	readonly onRegenerateSlip?: (employee: PayrollRunNamedBlocker) => void;
	/** Locked or pending month: slip actions stay visible but disabled. */
	readonly generateDisabled?: boolean;
	readonly regenerateDisabled?: boolean;
	/** The employee whose slip is currently being generated, if any. */
	readonly generatingEmployeeId?: number | null;
	/** The employee whose slip is currently being regenerated, if any. */
	readonly regeneratingEmployeeId?: number | null;
}

const STREAM_LABELS: Record<PayrollRunPayStream, string> = {
	payroll: 'Payroll',
	contract: 'Contract',
	unresolved: 'Unresolved agreement',
};

const EMPTY_STREAM_COUNTS: PayrollRunRosterReview['stream_counts'] = {
	payroll: 0,
	contract: 0,
	unresolved: 0,
};

/**
 * Blockers fixed in the Salary Profiles workspace: a missing or conflicting
 * agreement, an unusable CTC, or missing explicit Pay Basis terms. Their
 * corrective action is a link to that employee's Salary Profile at this
 * month, never a prose sentence trailing the blocker name.
 */
const SALARY_BLOCKER_CODES: Record<string, true> = {
	salary_profile_missing: true,
	salary_profile_ambiguous: true,
	salary_ctc_missing: true,
	salary_ctc_invalid: true,
	pay_basis_missing: true,
	monthly_earnings_missing: true,
	hourly_wage_missing: true,
	pay_basis_conflicting: true,
};

const PRIMARY_ACTION_CLASS =
	'inline-flex shrink-0 items-center rounded-md bg-[#64126D] px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-[#52105a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';

function salaryBlockerHref(
	blocker: PayrollRunNamedBlocker,
	month: string | undefined
): string | null {
	if (!SALARY_BLOCKER_CODES[blocker.code]) return null;
	return salaryWorkspaceHref({
		employeeId: blocker.employee_id,
		date: month ?? null,
		stream:
			blocker.pay_stream === 'unresolved' ? undefined : blocker.pay_stream,
	});
}

function employmentDates(member: PayrollRunReviewMember): string {
	const start = member.employment_start;
	const end = member.employment_end;
	if (!start && !end) return 'Dates missing';
	if (start && end) return `${start} – ${end}`;
	if (start) return `${start} – ongoing`;
	return `until ${end}`;
}

function partialLabel(member: PayrollRunReviewMember): string | null {
	if (member.joined_in_month && member.left_in_month)
		return `Partial month: ${member.employment_start} – ${member.employment_end}`;
	if (member.joined_in_month)
		return `Joins ${member.employment_start} in this month`;
	if (member.left_in_month)
		return `Leaves ${member.employment_end} in this month`;
	return null;
}

export function PayrollRunRoster({
	readiness,
	monthLabel,
	onGenerateSlip,
	onRegenerateSlip,
	generateDisabled = false,
	regenerateDisabled = false,
	generatingEmployeeId = null,
	regeneratingEmployeeId = null,
}: PayrollRunRosterProps) {
	if (!readiness) return null;

	const roster: PayrollRunRosterData | undefined =
		readiness.roster ?? undefined;
	const members: readonly PayrollRunReviewMember[] = roster?.members ?? [];
	const blockers: readonly PayrollRunNamedBlocker[] =
		readiness.blockers ?? roster?.blockers ?? [];
	const streamCounts: PayrollRunRosterReview['stream_counts'] =
		readiness.stream_counts ?? roster?.stream_counts ?? EMPTY_STREAM_COUNTS;
	const basis: PayrollRunRosterBasis =
		readiness.basis ?? roster?.basis ?? 'live';
	const partialMonthCount: number =
		readiness.partial_month_count ??
		roster?.partial_month_count ??
		members.filter((member) => member.partial_month).length;
	const staleEmployeeIds = new Set(
		(readiness.stale_employees ?? []).map((employee) => employee.employee_id)
	);
	// A frozen roster is saved history for a locked month: its blockers stay
	// readable, but no slip may be generated or regenerated for it.
	const actionsLocked = basis !== 'live';

	return (
		<section
			aria-labelledby="payroll-run-roster-heading"
			className="border-t border-border py-5"
		>
			<h3
				id="payroll-run-roster-heading"
				className="text-sm font-semibold text-foreground"
			>
				Employees{monthLabel ? ` — ${monthLabel}` : ''}
			</h3>

			{basis === 'legacy' ? (
				<p className="mt-2 text-sm text-foreground">
					No saved employee roster for this historical run; coverage cannot be
					verified.
				</p>
			) : (
				<>
					<p className="mt-1 text-sm text-muted-foreground">
						{rosterNote(basis, roster)}
					</p>

					<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-3 text-sm">
						<StreamCount label="Payroll" count={streamCounts.payroll} />
						<StreamCount label="Contract" count={streamCounts.contract} />
						{streamCounts.unresolved > 0 && (
							<StreamCount
								label="Unresolved agreement"
								count={streamCounts.unresolved}
							/>
						)}
						<StreamCount label="Partial months" count={partialMonthCount} />
					</dl>

					{blockers.length > 0 && (
						<div className="mt-4 rounded-md border border-amber-300 bg-amber-50 p-3">
							<h4 className="text-sm font-semibold text-amber-950">
								Fix before finalizing
							</h4>
							<ul className="mt-1 divide-y divide-amber-200">
								{blockers.map((blocker, index) => {
									const salaryHref = salaryBlockerHref(blocker, roster?.month);
									const showGenerateSlip =
										salaryHref === null &&
										blocker.code === 'missing_slip' &&
										!!onGenerateSlip;
									const showRegenerateSlip =
										salaryHref === null &&
										blocker.code.includes('stale') &&
										!!onRegenerateSlip;
									const showAction =
										salaryHref === null &&
										!showGenerateSlip &&
										!showRegenerateSlip &&
										!!blocker.action;
									const generating =
										generatingEmployeeId === blocker.employee_id;
									const regenerating =
										regeneratingEmployeeId === blocker.employee_id;
									return (
										<li
											key={`${blocker.employee_id}-${blocker.code}-${index}`}
											className="flex flex-wrap items-center gap-2 py-2"
										>
											<AlertTriangle
												aria-hidden="true"
												className="size-4 shrink-0 text-amber-700"
											/>
											<div className="min-w-0 flex-1">
												<strong className="text-sm font-semibold text-amber-950">
													{blocker.name} ({blocker.employee_code}) —{' '}
													{blocker.message}
												</strong>
												{showAction && (
													<span className="block text-sm text-amber-900">
														{blocker.action}
													</span>
												)}
											</div>
											{showGenerateSlip && (
												<button
													type="button"
													onClick={() => onGenerateSlip?.(blocker)}
													disabled={
														actionsLocked || generateDisabled || generating
													}
													aria-busy={generating || undefined}
													aria-label={`Generate Payroll Slip for ${blocker.name}`}
													className={`${PRIMARY_ACTION_CLASS} disabled:opacity-50`}
												>
													{generating ? 'Generating…' : 'Generate slip'}
												</button>
											)}
											{showRegenerateSlip && (
												<button
													type="button"
													onClick={() => onRegenerateSlip?.(blocker)}
													disabled={
														actionsLocked || regenerateDisabled || regenerating
													}
													aria-busy={regenerating || undefined}
													aria-label={`Regenerate Payroll Slip for ${blocker.name}`}
													className={`${PRIMARY_ACTION_CLASS} disabled:opacity-50`}
												>
													{regenerating ? 'Regenerating…' : 'Regenerate slip'}
												</button>
											)}
											{salaryHref !== null && (
												<Link
													href={salaryHref}
													className={PRIMARY_ACTION_CLASS}
												>
													Salary Profiles{' '}
													<span className="sr-only">for {blocker.name}</span>
												</Link>
											)}
										</li>
									);
								})}
							</ul>
						</div>
					)}

					{members.length === 0 ? (
						<p className="mt-3 text-sm text-muted-foreground">
							No employees are expected in this month.
						</p>
					) : (
						<div className="mt-3 overflow-x-auto">
							<table className="w-full text-sm">
								<thead className="border-b border-border text-left text-muted-foreground">
									<tr>
										<th className="px-2 py-2 font-medium">Employee</th>
										<th className="px-2 py-2 font-medium">Stream</th>
										<th className="px-2 py-2 font-medium">Employment dates</th>
										<th className="px-2 py-2 font-medium">Agreement</th>
										<th className="px-2 py-2 font-medium">Payroll Slip</th>
									</tr>
								</thead>
								<tbody>
									{members.map((member) => {
										const partial = partialLabel(member);
										return (
											<tr
												key={member.employee_id}
												className="border-b border-gray-100 align-top"
											>
												<td className="px-2 py-2">
													<span className="font-medium text-foreground">
														{member.name}
													</span>{' '}
													<span className="text-muted-foreground">
														({member.employee_code})
													</span>
													{partial && (
														<span className="mt-0.5 block text-xs text-amber-800">
															{partial}
														</span>
													)}
												</td>
												<td className="px-2 py-2 text-gray-800">
													{STREAM_LABELS[member.pay_stream]}
												</td>
												<td className="px-2 py-2 text-gray-800">
													{employmentDates(member)}
												</td>
												<td className="px-2 py-2 text-gray-800">
													{member.salary_type
														? `${member.salary_type}${
																member.profile_id
																	? ` · Profile #${member.profile_id}`
																	: ''
															}`
														: 'No covering agreement'}
												</td>
												<td className="px-2 py-2 text-gray-800">
													{staleEmployeeIds.has(member.employee_id)
														? 'Stale — regenerate'
														: member.has_slip === true
															? 'Generated'
															: member.has_slip === false
																? 'Missing'
																: '—'}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</div>
					)}

					{(roster?.excluded.length ?? 0) > 0 && roster?.excluded && (
						<div className="mt-3 text-sm text-muted-foreground">
							<p className="font-medium text-foreground">
								Excluded from this month
							</p>
							<ul className="mt-1 list-disc space-y-1 pl-5">
								{roster.excluded.map((person) => (
									<li key={person.employee_id}>
										{person.name} ({person.employee_code}) — {person.reason}
									</li>
								))}
							</ul>
						</div>
					)}
				</>
			)}
		</section>
	);
}

function rosterNote(
	basis: PayrollRunRosterBasis,
	roster: PayrollRunRosterData | undefined
): string {
	if (basis === 'frozen') {
		const savedAt = roster?.frozen_at ? ` · ${roster.frozen_at}` : '';
		const version = roster?.version ? ` · version ${roster.version}` : '';
		return `Saved at finalization${savedAt}${version}`;
	}
	return 'Updated now';
}

interface StreamCountProps {
	readonly label: string;
	readonly count: number;
}

function StreamCount({ label, count }: StreamCountProps) {
	return (
		<div>
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="font-semibold text-foreground">{count}</dd>
		</div>
	);
}
