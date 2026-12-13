'use client';

/**
 * HR payroll time review for the admin Timesheet Report page.
 *
 * Shows one employee/month of day minutes exactly as the payroll loader
 * classified them — project Logged Hours, attendance fallback, missing
 * time, confirmed zero — with the evidence behind each day. HR (payroll
 * update permission) confirms fallback minutes or genuine zeros; missing
 * time is never presented as zero. Employees never see this panel: the
 * self-service timesheet renders the bare grid.
 */

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';

// ─── API view types (mirror of @/server/payroll-time loader output) ──

interface ReviewProjectEvidence {
	project_code: string;
	project_name: string;
	activity_name: string;
	minutes: number;
}

interface ReviewDay {
	date: string;
	weekday: string;
	attendance_status: string | null;
	leave_days: number;
	day_type: string;
	source: string;
	minutes: number | null;
	candidate_minutes: number | null;
	evidence: {
		attendance: {
			status: string | null;
			leave_days: number;
			overtime_minutes: number;
			holiday_name: string | null;
		} | null;
		projects: ReviewProjectEvidence[];
	};
	confirmation: {
		outcome: string;
		confirmed_by_name: string | null;
		confirmed_at: string;
	} | null;
	confirmation_state: 'none' | 'valid' | 'stale';
	blocker: { code: string; message: string } | null;
}

interface ReviewBlocker {
	date: string | null;
	code: string;
	message: string;
}

interface PayrollTimeReviewView {
	month: string;
	mode: 'project' | 'attendance';
	ready: boolean;
	days: ReviewDay[];
	blockers: ReviewBlocker[];
	totals: {
		payable_minutes: number | null;
		regular_minutes: number | null;
		overtime_minutes: number | null;
		known_minutes: number;
		by_source: Record<string, { days: number; minutes: number }>;
	};
}

interface ReviewResponse {
	success: boolean;
	data?: PayrollTimeReviewView;
	error?: string;
}

// ─── Formatting ───────────────────────────────────────────────────────

function formatMinutes(minutes: number): string {
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return `${hours}:${String(rest).padStart(2, '0')}`;
}

const SOURCE_LABELS: Record<string, string> = {
	project: 'Logged project time',
	attendance_fallback: 'Attendance fallback',
	attendance_zero: 'No work — attendance',
	non_working: 'Weekly off / holiday',
	missing: 'Missing time',
	confirmed_zero: 'Confirmed zero',
	outside_employment: 'Outside employment',
};

function sourceLabel(day: ReviewDay): string {
	const base = SOURCE_LABELS[day.source] ?? day.source;
	if (
		day.source === 'attendance_fallback' &&
		day.confirmation_state === 'valid'
	) {
		return `${base} (confirmed)`;
	}
	return base;
}

function evidenceText(day: ReviewDay): string {
	const parts: string[] = [];
	for (const project of day.evidence.projects) {
		parts.push(
			`${project.project_code || project.project_name} · ${project.activity_name} ${formatMinutes(project.minutes)}`
		);
	}
	const attendance = day.evidence.attendance;
	if (attendance?.status) {
		let text = `Attendance ${attendance.status}`;
		if (attendance.leave_days > 0) text += ` · leave ${attendance.leave_days}d`;
		if (attendance.overtime_minutes > 0) {
			text += ` · OT ${formatMinutes(attendance.overtime_minutes)}`;
		}
		if (attendance.holiday_name) text += ` · ${attendance.holiday_name}`;
		parts.push(text);
	} else if (day.evidence.attendance) {
		parts.push('No attendance record');
	}
	return parts.join('; ') || 'No evidence recorded';
}

function confirmationText(day: ReviewDay): string | null {
	if (!day.confirmation) return null;
	const who = day.confirmation.confirmed_by_name || 'payroll user';
	const when = day.confirmation.confirmed_at
		? formatDateTime(day.confirmation.confirmed_at)
		: '';
	const outcome =
		day.confirmation.outcome === 'zero'
			? 'confirmed zero'
			: 'confirmed fallback';
	return `${outcome} by ${who}${when ? ` · ${when}` : ''}`;
}

// ─── Panel ────────────────────────────────────────────────────────────

export function PayrollTimeReviewPanel({
	employeeId,
	month,
	canReview,
}: {
	employeeId: string;
	month: string;
	canReview: boolean;
}) {
	const queryClient = useQueryClient();
	const [notice, setNotice] = useState<string | null>(null);

	const queryKey = ['payroll-time-review', employeeId, month];
	const reviewQuery = useQuery<ReviewResponse>({
		queryKey,
		queryFn: () =>
			apiGet('/api/payroll/time-review', {
				employee_id: employeeId,
				month,
			}),
		enabled: employeeId !== '' && month !== '',
		refetchOnWindowFocus: false,
		staleTime: 30_000,
	});

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey });
	};

	const confirmMutation = useMutation({
		mutationFn: (body: Record<string, unknown>) =>
			apiPost('/api/payroll/time-review', {
				employee_id: employeeId,
				month,
				...body,
			}),
		onSuccess: async () => {
			setNotice('Review saved. The day now carries the confirmation record.');
			await invalidate();
		},
		onError: (error) => {
			setNotice(
				error instanceof Error
					? error.message
					: 'Could not save the confirmation.'
			);
		},
	});

	const clearMutation = useMutation({
		mutationFn: (date: string) =>
			apiPost('/api/payroll/time-review', {
				employee_id: employeeId,
				month,
				clear: true,
				date,
			}),
		onSuccess: async () => {
			setNotice('Confirmation cleared. The day needs review again.');
			await invalidate();
		},
		onError: (error) => {
			setNotice(
				error instanceof Error
					? error.message
					: 'Could not clear the confirmation.'
			);
		},
	});

	const busy = confirmMutation.isPending || clearMutation.isPending;
	const review = reviewQuery.data?.data;
	const loadError = reviewQuery.error as { status?: number } | null;

	return (
		<section
			aria-label="Payroll time review"
			className="mb-4 rounded-lg border border-gray-300 bg-white"
		>
			<div className="flex flex-wrap items-center gap-3 border-b border-gray-200 px-4 py-3">
				<h2 className="text-base font-semibold text-gray-900">
					Payroll time review
				</h2>
				{review ? (
					<span
						className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
							review.ready
								? 'bg-green-100 text-green-800'
								: 'bg-amber-100 text-amber-900'
						}`}
					>
						{review.ready
							? `Ready to price · ${formatMinutes(review.totals.payable_minutes ?? 0)}`
							: `${review.blockers.length} blocker(s) — not priced yet`}
					</span>
				) : null}
				{review?.ready && review.totals.regular_minutes !== null ? (
					<span className="text-xs text-gray-600">
						Regular {formatMinutes(review.totals.regular_minutes)} · Overtime{' '}
						{formatMinutes(review.totals.overtime_minutes ?? 0)}
					</span>
				) : null}
				<span className="text-xs text-gray-500">
					Project Logged Hours price directly. Attendance fallback and missing
					days need HR confirmation — missing time is never treated as zero.
				</span>
			</div>

			{notice ? (
				<p
					role="status"
					className="border-b border-gray-200 bg-gray-50 px-4 py-2 text-sm text-gray-700"
				>
					{notice}
				</p>
			) : null}

			{reviewQuery.isLoading ? (
				<p className="px-4 py-3 text-sm text-gray-500">Loading payroll time…</p>
			) : loadError?.status === 403 ? (
				<p className="px-4 py-3 text-sm text-gray-500">
					Payroll time review needs payroll access. Your report access does not
					include payroll figures.
				</p>
			) : reviewQuery.isError || !review ? (
				<div className="px-4 py-3 text-sm text-red-700">
					<span>
						Couldn&apos;t load the payroll time review
						{reviewQuery.error instanceof Error
							? `: ${reviewQuery.error.message}`
							: ''}
						.
					</span>{' '}
					<button
						type="button"
						onClick={() => reviewQuery.refetch()}
						className="font-semibold underline"
					>
						Retry
					</button>
				</div>
			) : (
				<ReviewBody
					review={review}
					canReview={canReview}
					busy={busy}
					onConfirm={(body) => confirmMutation.mutate(body)}
					onClear={(date) => clearMutation.mutate(date)}
				/>
			)}
		</section>
	);
}

function ReviewBody({
	review,
	canReview,
	busy,
	onConfirm,
	onClear,
}: {
	review: PayrollTimeReviewView;
	canReview: boolean;
	busy: boolean;
	onConfirm: (body: Record<string, unknown>) => void;
	onClear: (date: string) => void;
}) {
	const needsReview = review.days.filter((day) => day.blocker !== null);
	const confirmed = review.days.filter(
		(day) =>
			day.confirmation_state === 'valid' &&
			(day.source === 'attendance_fallback' || day.source === 'confirmed_zero')
	);
	const fallbackDays = needsReview.filter(
		(day) => day.candidate_minutes !== null
	);
	const missingDays = needsReview.filter((day) => day.source === 'missing');
	const monthBlockers = review.blockers.filter((b) => b.date === null);

	const actionButton =
		'rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50';

	return (
		<div className="px-4 py-3">
			{monthBlockers.length > 0 ? (
				<ul className="mb-3 list-disc pl-5 text-sm text-red-700">
					{monthBlockers.map((blocker) => (
						<li key={blocker.code}>{blocker.message}</li>
					))}
				</ul>
			) : null}

			{canReview && needsReview.length > 0 ? (
				<div className="mb-3 flex flex-wrap gap-2">
					{fallbackDays.length > 0 ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => onConfirm({ outcome: 'fallback' })}
							className="rounded-md bg-[#64126D] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#52105a] disabled:opacity-50"
						>
							Confirm all fallback time ({fallbackDays.length} day
							{fallbackDays.length === 1 ? '' : 's'})
						</button>
					) : null}
					{missingDays.length > 0 ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => onConfirm({ outcome: 'zero' })}
							className={actionButton}
						>
							Confirm zero for missing days ({missingDays.length})
						</button>
					) : null}
				</div>
			) : null}

			{needsReview.length > 0 ? (
				<table className="w-full text-left text-sm">
					<thead>
						<tr className="border-b border-gray-200 text-xs text-gray-500">
							<th className="py-1 pr-3 font-medium">Day</th>
							<th className="py-1 pr-3 font-medium">Source</th>
							<th className="py-1 pr-3 font-medium">Time</th>
							<th className="py-1 pr-3 font-medium">Evidence</th>
							{canReview ? <th className="py-1 font-medium">Review</th> : null}
						</tr>
					</thead>
					<tbody>
						{needsReview.map((day) => (
							<tr key={day.date} className="border-b border-gray-100 align-top">
								<td className="py-1.5 pr-3 whitespace-nowrap">
									{day.date}{' '}
									<span className="text-gray-500">{day.weekday}</span>
									{day.confirmation_state === 'stale' ? (
										<span className="mt-0.5 block text-xs font-medium text-amber-700">
											Inputs changed — previous confirmation is stale
										</span>
									) : null}
								</td>
								<td className="py-1.5 pr-3 whitespace-nowrap">
									{sourceLabel(day)}
								</td>
								<td className="py-1.5 pr-3 whitespace-nowrap">
									{day.candidate_minutes !== null
										? `${formatMinutes(day.candidate_minutes)} unconfirmed`
										: 'Unavailable'}
								</td>
								<td className="py-1.5 pr-3 text-gray-600">
									{evidenceText(day)}
									<span className="block text-xs text-gray-500">
										{day.blocker?.message}
									</span>
									{confirmationText(day) ? (
										<span className="block text-xs text-gray-500">
											{confirmationText(day)}
										</span>
									) : null}
								</td>
								{canReview ? (
									<td className="py-1.5 whitespace-nowrap">
										<span className="flex gap-1.5">
											{day.candidate_minutes !== null ? (
												<button
													type="button"
													disabled={busy}
													aria-label={`Confirm fallback for ${day.date}`}
													onClick={() =>
														onConfirm({
															outcome: 'fallback',
															date: day.date,
														})
													}
													className={actionButton}
												>
													Confirm fallback
												</button>
											) : null}
											<button
												type="button"
												disabled={busy}
												aria-label={`Confirm zero for ${day.date}`}
												onClick={() =>
													onConfirm({
														outcome: 'zero',
														date: day.date,
													})
												}
												className={actionButton}
											>
												Confirm zero
											</button>
										</span>
									</td>
								) : null}
							</tr>
						))}
					</tbody>
				</table>
			) : (
				<p className="text-sm text-gray-600">
					Every day is resolved. Payable time is{' '}
					{formatMinutes(review.totals.payable_minutes ?? 0)}.
				</p>
			)}

			{confirmed.length > 0 ? (
				<div className="mt-3">
					<h3 className="text-xs font-semibold tracking-wide text-gray-500 uppercase">
						Confirmed by HR
					</h3>
					<ul className="mt-1 space-y-1 text-sm text-gray-700">
						{confirmed.map((day) => (
							<li key={day.date} className="flex flex-wrap items-center gap-2">
								<span>
									{day.date} — {sourceLabel(day)}
									{day.minutes !== null
										? ` · ${formatMinutes(day.minutes)}`
										: ''}
									{confirmationText(day) ? ` · ${confirmationText(day)}` : ''}
								</span>
								{canReview ? (
									<button
										type="button"
										disabled={busy}
										aria-label={`Clear confirmation for ${day.date}`}
										onClick={() => onClear(day.date)}
										className="text-xs font-medium text-red-700 underline disabled:opacity-50"
									>
										Clear
									</button>
								) : null}
							</li>
						))}
					</ul>
				</div>
			) : null}

			<p className="mt-3 text-xs text-gray-500">
				{Object.entries(review.totals.by_source)
					.filter(([, value]) => value.days > 0)
					.map(
						([source, value]) =>
							`${SOURCE_LABELS[source] ?? source}: ${value.days}d`
					)
					.join(' · ')}
			</p>
		</div>
	);
}
