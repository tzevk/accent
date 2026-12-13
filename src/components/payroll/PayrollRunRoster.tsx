/**
 * PayrollRunRoster — the whole-month roster review for a Payroll Run
 * (issue #506), rendered from the readiness payload of
 * `GET /api/payroll/runs`.
 *
 * It deliberately receives no stream filter: every expected employee in both
 * the Payroll and Contract streams is listed, with employment dates, partial
 * months, and every blocker named with its corrective action, so the slips
 * table's stream toggle can never hide a whole-month readiness problem.
 *
 * A finalized run's roster is the snapshot saved at finalization — later
 * employee or Salary Profile changes do not rewrite it. A legacy run with no
 * saved roster says so instead of inventing membership.
 *
 * The input shapes are the roster lib's review types
 * (`src/lib/payroll-run-roster.ts`); the counts are the readiness panel's
 * existing API fields, carried on the same payload.
 */

import type { ReactNode } from 'react';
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

	return (
		<section
			aria-labelledby="payroll-run-roster-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<h3
				id="payroll-run-roster-heading"
				className="text-sm font-semibold text-gray-900"
			>
				Payroll Run Roster{monthLabel ? ` — ${monthLabel}` : ''}
			</h3>

			{basis === 'legacy' ? (
				<p className="mt-2 text-sm text-gray-700">
					This historical run has no saved employee roster. Existing slips
					and payments remain recorded, but employee coverage cannot be
					verified for this month.
				</p>
			) : (
				<>
					<p className="mt-1 text-sm text-gray-600">
						{rosterNote(basis, roster)}
					</p>
					<p className="mt-1 text-sm text-gray-600">
						Every expected employee is shown for the whole month in both pay
						streams — the Payroll/Contract filter on the slips below scopes
						those rows only and never hides roster blockers.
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
						<div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
							<h4 className="text-sm font-semibold text-amber-900">
								Needs attention before this month can finalize
							</h4>
							<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-amber-900">
								{blockers.map((blocker, index) => (
									<li key={`${blocker.employee_id}-${blocker.code}-${index}`}>
										<strong>
											{blocker.name} ({blocker.employee_code})
										</strong>{' '}
										— {blocker.message}. Action: {blocker.action}
									</li>
								))}
							</ul>
						</div>
					)}

					{members.length === 0 ? (
						<p className="mt-3 text-sm text-gray-600">
							No employees are expected in this month.
						</p>
					) : (
						<div className="mt-3 overflow-x-auto">
							<table className="w-full text-sm">
								<thead className="border-b border-gray-200 text-left text-gray-600">
									<tr>
										<th className="px-2 py-2 font-medium">Employee</th>
										<th className="px-2 py-2 font-medium">Stream</th>
										<th className="px-2 py-2 font-medium">
											Employment dates
										</th>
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
													<span className="font-medium text-gray-900">
														{member.name}
													</span>{' '}
													<span className="text-gray-500">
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
						<div className="mt-3 text-sm text-gray-600">
							<p className="font-medium text-gray-700">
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
): ReactNode {
	if (basis === 'frozen') {
		return (
			<>
				Saved at finalization
				{roster?.version ? ` (version ${roster.version})` : ''}. Later employee
				or Salary Profile changes do not rewrite this roster.
			</>
		);
	}
	return 'Live roster for this month — eligibility follows employment dates and pay agreements as they stand now.';
}

interface StreamCountProps {
	readonly label: string;
	readonly count: number;
}

function StreamCount({ label, count }: StreamCountProps) {
	return (
		<div>
			<dt className="text-gray-600">{label}</dt>
			<dd className="font-semibold text-gray-900">{count}</dd>
		</div>
	);
}
