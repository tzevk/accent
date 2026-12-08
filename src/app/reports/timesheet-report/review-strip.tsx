'use client';

import { formatDateTime } from '@/lib/format.js';
import type { ProjectWorkReviewSummary } from '@/lib/project-work-reviews';

export interface ProjectReviewRow {
	project_id: number | null;
	project_code: string;
	project_name: string;
	review: ProjectWorkReviewSummary | null;
}

function formatReviewTime(value: string): string {
	const timestamp = value.includes('T')
		? value
		: `${value.replace(' ', 'T')}Z`;
	return formatDateTime(timestamp, { timeZone: 'Asia/Kolkata' });
}

/**
 * The admin Timesheet report's Project Lead review strip beside the Employee.
 * It shows each Project's current review state and never a pay amount, Pay
 * Basis, or Payroll Slip field. Optional evidence: absence is "Not reviewed",
 * while a failed read is named as unavailable.
 */
export default function TimesheetReviewStrip({
	rows,
	unavailable,
}: {
	rows: ProjectReviewRow[];
	unavailable: boolean;
}) {
	return (
		<div
			className="mb-3 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm"
			data-testid="project-lead-reviews"
		>
			<p className="text-xs font-semibold tracking-wide text-gray-500 uppercase">
				Project Lead review
			</p>
			{unavailable ? (
				<p className="mt-1 font-medium text-amber-700">
					Review state unavailable
				</p>
			) : rows.length === 0 ? (
				<p className="mt-1 text-gray-600">
					No Project work recorded for this month
				</p>
			) : (
				<ul className="mt-1 space-y-1">
					{rows.map((row) => (
						<li
							key={row.project_id ?? row.project_code}
							className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
						>
							<span
								className="font-semibold text-gray-800"
								title={row.project_name || undefined}
							>
								{row.project_code ||
									row.project_name ||
									`Project ${row.project_id}`}
							</span>
							{row.review?.status === 'reviewed' ? (
								<>
									<span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-800">
										Reviewed
									</span>
									<span className="text-gray-600">
										by {row.review.reviewed_by_name ?? 'a Project Lead'} on{' '}
										<time dateTime={row.review.reviewed_at}>
											{formatReviewTime(row.review.reviewed_at)}
										</time>
									</span>
									{row.review.note ? (
										<span className="w-full text-xs text-gray-500">
											Note: {row.review.note}
										</span>
									) : null}
								</>
							) : row.review?.status === 'withdrawn' ? (
								<>
									<span className="rounded-full bg-gray-200 px-2 py-0.5 text-xs font-semibold text-gray-700">
										Withdrawn
									</span>
									<span className="text-gray-600">
										by {row.review.reviewed_by_name ?? 'a Project Lead'} on{' '}
										<time dateTime={row.review.reviewed_at}>
											{formatReviewTime(row.review.reviewed_at)}
										</time>
									</span>
								</>
							) : (
								<span className="font-medium text-amber-700">
									Not reviewed
								</span>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
