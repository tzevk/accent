'use client';

import Link from 'next/link';
import { formatNumber } from '@/lib/format';

/**
 * Per-slip Payroll Run submission outcome (#494).
 *
 * The run page names everyone whose slip is recorded and published, and
 * everyone still unsubmitted with the one reason that stopped them. The month
 * is complete only when every eligible roster member has a submitted slip, so
 * a partial run says so instead of looking finished.
 */
export interface PayrollSubmissionStaleReason {
	code: string;
	label: string;
}

export interface PayrollSubmissionEntry {
	slip_id: number | null;
	employee_id: number;
	employee_code: string | null;
	name: string | null;
	net_pay: string | number | null;
	submitted_at?: string | null;
	/**
	 * A finalized/paid run from before per-slip submission records this slip;
	 * its documented status is the publication, and no submission actor or time
	 * is invented for it.
	 */
	legacy_recorded?: boolean;
	reason?: string | null;
	reason_label?: string | null;
	detail?: string | null;
	fix?: { label: string; href: string } | null;
	stale_reasons?: readonly PayrollSubmissionStaleReason[];
}

export interface PayrollSubmission {
	complete: boolean;
	eligible_count: number | null;
	submitted_count: number;
	unsubmitted_count: number;
	submitted: readonly PayrollSubmissionEntry[];
	unsubmitted: readonly PayrollSubmissionEntry[];
}

interface PayrollSubmissionStatusProps {
	submission: PayrollSubmission | null;
	error?: boolean;
}

const personLabel = (entry: PayrollSubmissionEntry) =>
	entry.name || `Employee #${entry.employee_id}`;

export default function PayrollSubmissionStatus({
	submission,
	error = false,
}: PayrollSubmissionStatusProps) {
	return (
		<section
			aria-labelledby="payroll-submission-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<h2
				id="payroll-submission-heading"
				className="text-sm font-semibold text-gray-900"
			>
				Payroll submission
			</h2>
			{error ? (
				<p role="alert" className="mt-2 text-sm text-red-700">
					Unable to read the submission state. Refresh before recording payment.
				</p>
			) : !submission ? (
				<p className="mt-2 text-sm text-gray-600">
					Submission has not been attempted for this month.
				</p>
			) : (
				<>
					<p
						role="status"
						className={`mt-2 inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${
							submission.complete
								? 'bg-green-100 text-green-700'
								: 'bg-amber-100 text-amber-800'
						}`}
					>
						{submission.complete
							? 'Complete — every eligible employee has a submitted slip'
							: `Partial — ${formatNumber(
									submission.submitted_count
								)} of ${formatNumber(
									submission.eligible_count
								)} eligible slips submitted`}
					</p>

					<div className="mt-4 grid gap-4 md:grid-cols-2">
						<div>
							<h3 className="text-sm font-semibold text-gray-900">
								Submitted and published ({submission.submitted.length})
							</h3>
							{submission.submitted.length === 0 ? (
								<p className="mt-2 text-sm text-gray-600">
									No Payroll Slip has been submitted yet.
								</p>
							) : (
								<ul
									aria-label="Submitted Payroll Slips"
									className="mt-2 divide-y divide-gray-100"
								>
									{submission.submitted.map((entry) => (
										<li
											key={entry.slip_id ?? entry.employee_id}
											className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2"
										>
											<span className="text-sm font-medium text-gray-900">
												{personLabel(entry)}
											</span>
											{entry.employee_code && (
												<span className="text-xs text-gray-500">
													{entry.employee_code}
												</span>
											)}
											<span
												className={`text-xs ${
													entry.legacy_recorded
														? 'text-slate-600'
														: 'text-green-700'
												}`}
											>
												{entry.legacy_recorded
													? 'Recorded by finalized run'
													: 'Submitted'}
											</span>
											{entry.net_pay !== null && (
												<span className="text-xs text-gray-600">
													Net {formatNumber(entry.net_pay)}
												</span>
											)}
										</li>
									))}
								</ul>
							)}
						</div>

						<div>
							<h3 className="text-sm font-semibold text-gray-900">
								Unsubmitted ({submission.unsubmitted.length})
							</h3>
							{submission.unsubmitted.length === 0 ? (
								<p className="mt-2 text-sm text-gray-600">
									Every eligible employee is submitted.
								</p>
							) : (
								<ul
									aria-label="Unsubmitted Payroll Slips"
									className="mt-2 divide-y divide-gray-100"
								>
									{submission.unsubmitted.map((entry) => (
										<li
											key={entry.slip_id ?? `missing-${entry.employee_id}`}
											className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2"
										>
											<span className="text-sm font-medium text-gray-900">
												{personLabel(entry)}
											</span>
											{entry.employee_code && (
												<span className="text-xs text-gray-500">
													{entry.employee_code}
												</span>
											)}
											<span className="text-sm text-amber-800">
												{entry.reason_label ?? 'Not submitted'}
											</span>
											{entry.fix && (
												<Link
													href={entry.fix.href}
													className="text-xs font-medium text-[#64126D] underline"
												>
													{entry.fix.label}
												</Link>
											)}
											{(entry.stale_reasons ?? []).map((staleReason) => (
												<span
													key={staleReason.code}
													className="text-xs text-amber-800"
												>
													{staleReason.label}
												</span>
											))}
										</li>
									))}
								</ul>
							)}
						</div>
					</div>
				</>
			)}
		</section>
	);
}
