import { formatNumber } from '@/lib/format';
import type { TimesheetSubmission } from '@/server/timesheets/submissions';

/** Retain the recorded precision, with at least two decimal places. */
export function formatPayableHours(hours: string): string {
	return hours.replace(/(\.\d{2}\d*?)0+$/, '$1');
}

export function TimesheetSubmissionSummary({
	loggedHours,
	submission,
}: {
	loggedHours: number | null;
	submission: TimesheetSubmission | undefined;
}) {
	const payable =
		submission?.kind === 'submitted'
			? formatPayableHours(submission.submission.payable_hours)
			: submission?.kind === 'missing'
				? 'Not submitted'
				: 'Unavailable';

	return (
		<dl className="flex flex-wrap gap-x-8 gap-y-3 text-sm">
			<div>
				<dt className="text-muted-foreground">Live Logged Hours</dt>
				<dd className="font-semibold tabular-nums">
					{loggedHours === null ? 'Unavailable' : formatNumber(loggedHours)}
				</dd>
			</div>
			<div>
				<dt className="text-muted-foreground">Submitted Payable Hours</dt>
				<dd className="font-semibold tabular-nums">{payable}</dd>
			</div>
		</dl>
	);
}
