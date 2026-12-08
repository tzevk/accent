'use client';

import { useId, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDateTime, formatNumber } from '@/lib/format.js';
import { apiGet, apiPost } from '@/lib/api-client';
import { istDate } from '@/lib/work-periods';
import {
	projectWorkReviewStateLabel,
	type ProjectWorkReviewSummary,
} from '@/lib/project-work-reviews';

type Id = string | number;

interface ReviewEmployee {
	employee_id: number;
	employee_code: string;
	name: string;
	/** Uncapped recorded Project hours for the month. Never a pay amount. */
	hours: number;
	review: ProjectWorkReviewSummary | null;
}

interface ReviewPayload {
	success: boolean;
	data?: { month: string; employees: ReviewEmployee[] };
	error?: string;
}

interface MutationPayload {
	success: boolean;
	data?: { review: ProjectWorkReviewSummary };
	error?: string;
}

function formatReviewTime(value: string): string {
	const timestamp = value.includes('T')
		? value
		: `${value.replace(' ', 'T')}Z`;
	return formatDateTime(timestamp, { timeZone: 'Asia/Kolkata' });
}

function errorMessage(error: unknown): string {
	return error instanceof Error
		? error.message
		: 'The review could not be saved. Please try again.';
}

/**
 * Project Lead review of this Project's recorded work for one Employee and
 * month. The control sits on the Project Activity work surface beside Work
 * periods. Authorization lives on the API; this component only renders for a
 * caller the project payload already identifies as a Lead.
 *
 * The review is optional payroll evidence. Nothing here reads or shows pay,
 * Pay Basis, or Payroll Slip data, and payroll never requires it.
 */
export default function ProjectWorkReviews({ projectId }: { projectId: Id }) {
	const headingId = useId();
	const queryClient = useQueryClient();
	const [month, setMonth] = useState(() => istDate(Date.now()).slice(0, 7));
	const [employeeId, setEmployeeId] = useState('');
	const [noteDraft, setNoteDraft] = useState<{
		key: string;
		value: string;
	} | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const queryKey = [
		'project-work-reviews',
		String(projectId),
		month,
	] as const;

	const reviewsQuery = useQuery({
		queryKey,
		enabled: projectId !== '',
		queryFn: async (): Promise<{ month: string; employees: ReviewEmployee[] }> => {
			const response = await apiGet<ReviewPayload>(
				`/api/projects/${projectId}/work-reviews`,
				{ month }
			);
			if (!response?.success || !response.data) {
				throw new Error('Project work reviews could not be loaded.');
			}
			return response.data;
		},
	});

	const employees = useMemo(
		() => reviewsQuery.data?.employees ?? [],
		[reviewsQuery.data]
	);

	// The first Employee with work is the default; the selection falls back to
	// it without a state-sync effect when the month or roster changes.
	const selected =
		employees.find((employee) => String(employee.employee_id) === employeeId) ??
		employees[0] ??
		null;
	const currentReview = selected?.review ?? null;
	const noteKey = `${selected?.employee_id ?? 'none'}:${currentReview?.version ?? 0}`;
	const note =
		noteDraft?.key === noteKey
			? noteDraft.value
			: (currentReview?.note ?? '');

	const saveMutation = useMutation({
		mutationFn: async (action: 'review' | 'withdraw') => {
			if (!selected) throw new Error('Select an Employee first.');
			const response = await apiPost<MutationPayload>(
				`/api/projects/${projectId}/work-reviews`,
				{
					employee_id: selected.employee_id,
					month: reviewsQuery.data?.month ?? month,
					action,
					note: action === 'review' ? note : '',
				}
			);
			if (!response?.success) {
				throw new Error(response?.error || 'The review was not saved.');
			}
			return response.data?.review ?? null;
		},
		onSuccess: async (_review, action) => {
			setNoteDraft(null);
			await queryClient.invalidateQueries({ queryKey });
			setNotice(
				action === 'withdraw'
					? 'Review withdrawn. The earlier version stays in the review history.'
					: 'Review saved with the reviewer and time.'
			);
		},
	});

	function changeMonth(next: string) {
		saveMutation.reset();
		setNotice(null);
		setNoteDraft(null);
		setEmployeeId('');
		setMonth(next);
	}

	function submit(action: 'review' | 'withdraw') {
		if (saveMutation.isPending || !selected) return;
		saveMutation.reset();
		setNotice(null);
		saveMutation.mutate(action);
	}

	const busy = saveMutation.isPending;
	const monthValid = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
	const canSubmit = Boolean(selected) && monthValid && !busy;

	return (
		<section
			aria-labelledby={headingId}
			className="mt-6 rounded-xl border border-gray-200 bg-white p-5 shadow-sm"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2 id={headingId} className="text-base font-semibold text-gray-900">
						Project Lead review
					</h2>
					<p className="mt-1 text-sm text-gray-600">
						Optional evidence for payroll. A missing review never blocks payroll,
						and this review shows no pay amount.
					</p>
				</div>
				{busy && (
					<p role="status" className="text-sm font-medium text-blue-700">
						Saving review…
					</p>
				)}
			</div>

			{notice && (
				<p
					role="status"
					className="mt-4 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800"
				>
					{notice}
				</p>
			)}
			{saveMutation.isError && (
				<p
					role="alert"
					className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800"
				>
					{errorMessage(saveMutation.error)}
				</p>
			)}

			<div className="mt-5 grid gap-4 sm:grid-cols-2">
				<div>
					<label
						htmlFor={`${headingId}-month`}
						className="block text-sm font-medium text-gray-700"
					>
						Month
					</label>
					<input
						id={`${headingId}-month`}
						type="month"
						value={month}
						onChange={(event) => changeMonth(event.target.value)}
						disabled={busy}
						className="mt-1 block min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-100"
					/>
				</div>
				<div>
					<label
						htmlFor={`${headingId}-employee`}
						className="block text-sm font-medium text-gray-700"
					>
						Employee
					</label>
					<select
						id={`${headingId}-employee`}
						value={selected ? String(selected.employee_id) : ''}
						onChange={(event) => {
							saveMutation.reset();
							setNotice(null);
							setNoteDraft(null);
							setEmployeeId(event.target.value);
						}}
						disabled={busy || employees.length === 0}
						className="mt-1 block min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-100"
					>
						{employees.length === 0 ? (
							<option value="">No recorded Project work</option>
						) : (
							employees.map((employee) => (
								<option
									key={employee.employee_id}
									value={String(employee.employee_id)}
								>
									{employee.name}
									{employee.employee_code ? ` (${employee.employee_code})` : ''}
								</option>
							))
						)}
					</select>
				</div>
			</div>

			{reviewsQuery.isPending && (
				<p role="status" className="mt-5 text-sm text-gray-600">
					Loading Project work reviews…
				</p>
			)}
			{reviewsQuery.isError && (
				<div role="alert" className="mt-5 rounded-lg bg-red-50 p-4">
					<p className="text-sm text-red-800">
						{errorMessage(reviewsQuery.error)}
					</p>
					<button
						type="button"
						onClick={() => void reviewsQuery.refetch()}
						className="mt-3 min-h-11 rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-semibold text-red-800 hover:bg-red-50"
					>
						Try again
					</button>
				</div>
			)}

			{reviewsQuery.isSuccess && employees.length === 0 && (
				<p className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
					No Project work was recorded for this Project in{' '}
					{reviewsQuery.data?.month ?? month}.
				</p>
			)}

			{selected && (
				<div className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4">
					<div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
						<span className="font-semibold text-gray-900">
							{selected.name}
							{selected.employee_code ? ` (${selected.employee_code})` : ''}
						</span>
						<span className="text-gray-600 tabular-nums">
							{formatNumber(selected.hours)} h recorded
						</span>
						<span
							className={
								currentReview?.status === 'reviewed'
									? 'rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-800'
									: currentReview?.status === 'withdrawn'
										? 'rounded-full bg-gray-200 px-2 py-0.5 text-xs font-semibold text-gray-700'
										: 'rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800'
							}
						>
							{projectWorkReviewStateLabel(currentReview?.status ?? null)}
						</span>
					</div>

					{currentReview ? (
						<p className="mt-2 text-sm text-gray-600">
							{currentReview.status === 'reviewed'
								? 'Reviewed'
								: 'Withdrawn'}{' '}
							by {currentReview.reviewed_by_name ?? 'a Lead'} on{' '}
							<time dateTime={currentReview.reviewed_at}>
								{formatReviewTime(currentReview.reviewed_at)}
							</time>
							{currentReview.status === 'reviewed' && currentReview.note ? (
								<span className="block text-gray-700">
									Note: {currentReview.note}
								</span>
							) : null}
						</p>
					) : (
						<p className="mt-2 text-sm text-gray-600">
							This Employee&apos;s recorded work has not been reviewed for this
							month.
						</p>
					)}

					<div className="mt-4">
						<label
							htmlFor={`${headingId}-note`}
							className="block text-sm font-medium text-gray-700"
						>
							Note (optional)
						</label>
						<textarea
							id={`${headingId}-note`}
							value={note}
							onChange={(event) => {
								saveMutation.reset();
								setNotice(null);
								setNoteDraft({ key: noteKey, value: event.target.value });
							}}
							maxLength={1000}
							rows={2}
							disabled={busy}
							className="mt-1 block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-100"
						/>
					</div>

					<div className="mt-4 flex flex-wrap gap-3">
						<button
							type="button"
							onClick={() => submit('review')}
							disabled={!canSubmit}
							className="min-h-11 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-300"
						>
							{currentReview?.status === 'reviewed'
								? 'Save corrected review'
								: 'Mark reviewed'}
						</button>
						{currentReview?.status === 'reviewed' && (
							<button
								type="button"
								onClick={() => submit('withdraw')}
								disabled={!canSubmit}
								className="min-h-11 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
							>
								Withdraw review
							</button>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
