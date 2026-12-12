'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
	CalendarIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ExclamationCircleIcon,
} from '@heroicons/react/24/outline';
import Navbar from '@/components/Navbar';
import LoadingSpinner from '@/components/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { useSession } from '@/context/SessionContext';
import { apiGet, apiPost } from '@/lib/api-client';
import {
	formatPayableHours,
	TimesheetSubmissionSummary,
} from '@/app/reports/timesheet-report/submission-summary';
import type {
	TimesheetPreview,
	TimesheetSubmission,
} from '@/server/timesheets/submissions';
import { formatDateTime, formatNumber } from '@/lib/format.js';
import type { TimesheetSubmissionSummary as LifecycleSubmissionSummary } from '@/lib/timesheet-submission';
import TimesheetGrid, {
	monthLabel,
	type TimesheetGridData,
} from '@/app/reports/timesheet-report/timesheet-grid';

/**
 * My Timesheet — the signed-in employee's monthly grid and payroll submission.
 *
 * Served by /api/me/timesheet, which derives identity from the session user's
 * linked Employee record, so the page has no employee picker: it can only ever
 * show the caller's own rows. The grid is the admin report's own rendering
 * (`TimesheetGrid`), so hours mean the same thing here as on the report.
 * There is no export control on this page.
 */

/** GET /api/me/timesheet — one month of the session's own timesheet. */
interface MyTimesheetResponse {
	success: boolean;
	meta: {
		/** Offered YYYY-MM months, newest first, current month included */
		months: string[];
		/** The current calendar month — the page's default */
		current_month: string;
	};
	/** Null when the account has no linked Employee record */
	data:
		| (TimesheetGridData & {
				logged_hours: number | null;
				submission?: LifecycleSubmissionSummary | null;
		  })
		| null;
	submission?: TimesheetSubmission;
	preview?: TimesheetPreview;
}

function UserTimesheetPageInner() {
	const router = useRouter();
	const queryClient = useQueryClient();
	const searchParams = useSearchParams();
	const session = useSession() as {
		loading: boolean;
		authenticated: boolean;
	};
	// A month in the URL opens that month directly; the offered months decide
	// whether it is honoured, exactly like the endpoint decides.
	const [requestedMonth, setRequestedMonth] = useState(
		() => searchParams.get('month') ?? ''
	);
	// Session gate — proxy.ts checks cookie presence only.
	useEffect(() => {
		if (!session.loading && !session.authenticated) {
			router.replace('/signin');
		}
	}, [session.loading, session.authenticated, router]);

	const timesheetQuery = useQuery<MyTimesheetResponse>({
		queryKey: ['me', 'timesheet', requestedMonth || 'current'],
		queryFn: () =>
			apiGet<MyTimesheetResponse>(
				`/api/me/timesheet${requestedMonth ? `?month=${requestedMonth}` : ''}`
			),
		// The session lands after mount; reading before it does would 401.
		enabled: !session.loading && session.authenticated,
		refetchOnWindowFocus: false,
		staleTime: 30_000,
	});

	const meta = timesheetQuery.data?.meta ?? null;
	const data = timesheetQuery.data?.data ?? null;
	const taggedSubmission = timesheetQuery.data?.submission;
	const preview = timesheetQuery.data?.preview;
	const months = meta?.months ?? [];
	const loadError = timesheetQuery.error?.message ?? '';
	const submitMutation = useMutation({
		mutationFn: (payload: { month: string; revision: string }) =>
			apiPost('/api/me/timesheet', payload),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ['me', 'timesheet'] }),
				queryClient.invalidateQueries({
					queryKey: ['reports', 'timesheet-report'],
				}),
			]);
		},
	});
	const currentRevision =
		taggedSubmission?.kind === 'submitted'
			? taggedSubmission.submission.revision
			: null;
	const canSubmit =
		preview?.kind === 'ready' &&
		(taggedSubmission?.kind === 'missing' ||
			taggedSubmission?.kind === 'submitted') &&
		preview.revision !== currentRevision;
	const submissionError =
		submitMutation.isError && submitMutation.variables.month === data?.month
			? submitMutation.error.message
			: null;

	// The month on screen: the honoured request, else the month the response
	// carries (the current month), else the endpoint's stated default.
	const activeMonth =
		requestedMonth && months.includes(requestedMonth)
			? requestedMonth
			: (data?.month ?? meta?.current_month ?? '');
	const monthIndex = activeMonth ? months.indexOf(activeMonth) : -1;
	// Months arrive newest first, so the previous month is the next entry.
	const previousMonth = monthIndex >= 0 ? months[monthIndex + 1] : undefined;
	const nextMonth = monthIndex > 0 ? months[monthIndex - 1] : undefined;

	const submission = data?.submission ?? null;
	// The grid falls back to attendance hours when no Project work is logged.
	// Payroll does not: submission records Project-logged Daily Entries only.
	const currentProjectHours =
		data?.hours.source === 'project' ? data.hours.total : 0;
	const hoursChanged =
		!!submission &&
		Math.abs(submission.payable_hours - currentProjectHours) > 0.00005;

	// A month the endpoint does not offer (a stale deep link) falls back to
	// the current month rather than showing another month's data.
	useEffect(() => {
		if (requestedMonth && meta && !months.includes(requestedMonth)) {
			setRequestedMonth('');
		}
	}, [requestedMonth, meta, months]);

	return (
		<div className="min-h-screen bg-gray-50">
			<Navbar />

			<div className="flex pt-2 sm:pl-16">
				<main className="flex-1 min-w-0">
					<div className="pl-0 pr-1 sm:pl-0.5 sm:pr-1.5 lg:pl-1 lg:pr-2 py-2 max-w-6xl mx-auto w-full">
						<button
							type="button"
							onClick={() => router.push('/user/dashboard')}
							className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-[#64126D] transition-colors rounded-md px-1.5 py-1 -ml-1.5 mb-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D]/40"
						>
							<ChevronLeftIcon className="h-4 w-4" aria-hidden />
							Back to Dashboard
						</button>

						{session.loading || timesheetQuery.isPending ? (
							<LoadingSpinner
								message="Loading your Timesheet"
								subMessage="Fetching your hours…"
								showTimer={false}
								fullScreen={false}
								size="md"
							/>
						) : (
							<div className="bg-white/80 backdrop-blur-sm rounded-xl border border-gray-200/60 shadow-sm p-3 sm:p-4 xl:p-5">
								<h2 className="mb-4 text-lg font-bold text-gray-900">
									My Timesheet
								</h2>

								{loadError ? (
									<div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 flex items-center gap-2 text-sm text-red-700">
										<ExclamationCircleIcon className="h-5 w-5 shrink-0" />
										Could not load your Timesheet.
										<Button
											variant="outline"
											size="sm"
											onClick={() => timesheetQuery.refetch()}
											className="ml-auto"
										>
											Retry
										</Button>
									</div>
								) : !data ? (
									<div className="rounded-xl border border-gray-200 bg-white px-4 py-10 text-center">
										<CalendarIcon className="mx-auto mb-3 h-8 w-8 text-gray-300" />
										<p className="font-medium text-gray-700">
											No Timesheet yet
										</p>
										<p className="mt-1 text-sm text-gray-500">
											Your account is not linked to an Employee record. Ask an
											administrator to link your account, and this page shows
											your hours.
										</p>
									</div>
								) : (
									<>
										<div className="mb-3 flex flex-wrap items-center gap-2">
											<Button
												variant="outline"
												size="sm"
												onClick={() =>
													previousMonth && setRequestedMonth(previousMonth)
												}
												disabled={!previousMonth || submitMutation.isPending}
												aria-label="Show the previous offered month"
											>
												<ChevronLeftIcon className="h-4 w-4" aria-hidden />
												Previous month
											</Button>
											<span
												data-testid="active-month"
												className="text-sm font-semibold text-gray-900 tabular-nums"
											>
												{activeMonth ? monthLabel(activeMonth) : ''}
											</span>
											<Button
												variant="outline"
												size="sm"
												onClick={() =>
													nextMonth && setRequestedMonth(nextMonth)
												}
												disabled={!nextMonth || submitMutation.isPending}
												aria-label="Show the next offered month"
											>
												Next month
												<ChevronRightIcon className="h-4 w-4" aria-hidden />
											</Button>
										</div>
										<div className="mb-4 rounded-lg border border-border bg-card p-4">
											<TimesheetSubmissionSummary
												loggedHours={data.logged_hours}
												submission={taggedSubmission}
											/>
											<div className="mt-3" data-testid="my-timesheet-submission">
												<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
													<span className="text-xs font-semibold tracking-wide text-gray-500 uppercase">
														Payroll submission
													</span>
													{submission ? (
														<>
															<span
																className={
																	submission.status === 'payrolled'
																		? 'rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800'
																		: 'rounded-full bg-[#64126D]/10 px-2 py-0.5 text-xs font-semibold text-[#64126D]'
																}
															>
																{submission.status === 'payrolled'
																	? 'Payrolled'
																	: 'Submitted'}
															</span>
															<span className="text-sm font-medium text-gray-900 tabular-nums">
																{formatNumber(submission.payable_hours)} h
																submitted
															</span>
															<span className="text-xs text-gray-500">
																Version {submission.version} ·{' '}
																{formatDateTime(submission.submitted_at, {
																	timeZone: 'Asia/Kolkata',
																})}
															</span>
														</>
													) : (
														<span className="text-sm font-medium text-amber-700">
															Not submitted for payroll
														</span>
													)}
												</div>
												<p className="mt-1.5 text-xs text-gray-500">
													Submission records the Project-logged hours for this
													month for payroll. Later edits do not change a submitted
													version; submit again to record a new one.
												</p>
												{!submission && currentProjectHours === 0 ? (
													<p className="mt-1 text-xs font-medium text-amber-700">
														No Project hours are recorded for this month.
														Submitting records a confirmed zero.
													</p>
												) : null}
												{hoursChanged ? (
													<p className="mt-1 text-xs font-medium text-amber-700">
														Recorded Project hours are now{' '}
														{formatNumber(currentProjectHours)} h, different from
														the {formatNumber(submission.payable_hours)} h
														submitted. Submit again to record a new version.
													</p>
												) : null}
												{canSubmit && (
													<div className="mt-3 flex flex-wrap items-center gap-3">
														<p className="text-sm">
															Payable Hours to submit:{' '}
															<strong>
																{formatPayableHours(preview.payable_hours)}
															</strong>
														</p>
														<Button
															type="button"
															disabled={
																submitMutation.isPending ||
																!!submissionError ||
																timesheetQuery.isFetching
															}
															onClick={() =>
																submitMutation.mutate({
																	month: data.month,
																	revision: preview.revision,
																})
															}
														>
															{submitMutation.isPending
																? 'Submitting…'
																: currentRevision
																	? 'Submit updated Timesheet'
																	: 'Submit Timesheet'}
														</Button>
													</div>
												)}
												<div role="status" className="text-sm">
													{submissionError && (
														<p className="mt-3">{submissionError}</p>
													)}
													{submitMutation.isSuccess &&
														submitMutation.variables.month === data.month && (
															<p className="mt-3">Timesheet submitted.</p>
														)}
													{preview?.kind === 'unavailable' && (
														<p className="mt-3">
															Could not read the work records for this month.
														</p>
													)}
												</div>
												{(preview?.kind === 'unavailable' ||
													taggedSubmission?.kind === 'unavailable' ||
													submissionError) && (
													<Button
														type="button"
														variant="outline"
														className="mt-3"
														disabled={timesheetQuery.isFetching}
														onClick={async () => {
															await timesheetQuery.refetch();
															submitMutation.reset();
														}}
													>
														Reload Timesheet
													</Button>
												)}
											</div>
										</div>
										<div className="overflow-x-auto">
											<TimesheetGrid data={data} />
										</div>
									</>
								)}
							</div>
						)}
					</div>
				</main>
			</div>
		</div>
	);
}

export default function UserTimesheetPage() {
	return (
		<Suspense fallback={null}>
			<UserTimesheetPageInner />
		</Suspense>
	);
}
