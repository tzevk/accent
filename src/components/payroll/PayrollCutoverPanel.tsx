'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPut, ApiError } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { useSession } from '@/context/SessionContext';
import { checkPermission, RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { InlineSpinner } from '@/components/LoadingSpinner';
import {
	CalendarDaysIcon,
	CheckCircleIcon,
	ExclamationCircleIcon,
} from '@heroicons/react/24/outline';

interface CutoverSettings {
	configured: boolean;
	month: string | null;
	reviewed_by: number | null;
	reviewed_at: string | null;
	reason: string | null;
}

interface CutoverBlocker {
	code: string;
	message: string;
}

interface CutoverReview {
	month: string | null;
	ok: boolean;
	blockers: readonly CutoverBlocker[];
}

interface CutoverPayload {
	cutover: CutoverSettings;
	pricing: {
		rule: 'agreed' | 'legacy';
		cutover_month: string | null;
		cutover_label: string | null;
	};
	first_unused_month: string;
	first_unused_label: string;
	review: CutoverReview | null;
	history: ReadonlyArray<{
		previous_month: string | null;
		cutover_month: string | null;
		reason: string;
		reviewed_by: number | null;
		reviewed_at: string | null;
	}>;
}

const readCutover = async (): Promise<CutoverPayload> => {
	const data = (await apiGet('/api/payroll/cutover')) as {
		data?: CutoverPayload;
	};
	return data.data as CutoverPayload;
};

/**
 * The agreed-pay cutover control (#486 story 12, ADR-0039).
 *
 * The operator selects the first month with no payroll history; months before
 * it keep the historical CTC formula and every month from it requires reviewed
 * agreed terms on each Employee's covering agreement. The panel is read-only
 * unless the session holds payroll:update, and the server repeats every check.
 */
export default function PayrollCutoverPanel() {
	const { user, loading: sessionLoading } = useSession();
	const queryClient = useQueryClient();
	const [month, setMonth] = useState('');
	const [reason, setReason] = useState('');
	const [notice, setNotice] = useState('');

	const query = useQuery({
		queryKey: ['payroll', 'cutover'],
		queryFn: readCutover,
		retry: 1,
	});

	const save = useMutation({
		mutationFn: async (input: { month: string | null; reason: string }) =>
			(await apiPut('/api/payroll/cutover', input)) as {
				message?: string;
			},
		onSuccess: (data) => {
			setNotice(data.message ?? 'Payroll cutover saved.');
			setReason('');
			setMonth('');
			queryClient.invalidateQueries({ queryKey: ['payroll', 'cutover'] });
			queryClient.invalidateQueries({ queryKey: ['payroll', 'run'] });
		},
	});

	const data = query.data;
	// The input falls back to the stored boundary, then the next unused month,
	// until the operator types a different one. No effect is needed to seed it.
	const monthValue =
		month ||
		(data ? (data.cutover.month ?? data.first_unused_month).slice(0, 7) : '');

	const canUpdate =
		!sessionLoading &&
		checkPermission(user, RESOURCES.PAYROLL, PERMISSIONS.UPDATE);
	const error = save.error;
	const blockers =
		error instanceof ApiError
			? ((error.details as { review?: CutoverReview } | null)?.review
					?.blockers ?? [])
			: [];

	return (
		<section
			data-testid="payroll-cutover"
			aria-labelledby="payroll-cutover-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2
						id="payroll-cutover-heading"
						className="flex items-center gap-2 text-sm font-semibold text-gray-900"
					>
						<CalendarDaysIcon className="h-4 w-4 text-[#64126D]" />
						Agreed-pay cutover
					</h2>
					<p className="mt-1 max-w-3xl text-sm text-gray-600">
						Payroll keeps the historical CTC × Logged Hours formula until this
						month. From it, every Employee needs a reviewed Pay Basis and agreed
						amount; a month with payroll history cannot be chosen.
					</p>
				</div>
				{data && (
					<span
						className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${
							data.cutover.configured
								? 'bg-green-100 text-green-700'
								: 'bg-slate-100 text-slate-700'
						}`}
					>
						{data.cutover.configured
							? `Agreed terms from ${data.pricing.cutover_label}`
							: 'Historical formula for every month'}
					</span>
				)}
			</div>

			{query.isLoading ? (
				<p className="mt-3 text-sm text-gray-600">
					Reading the payroll cutover…
				</p>
			) : query.isError ? (
				<p role="alert" className="mt-3 text-sm text-red-700">
					Unable to read the payroll cutover. Refresh before changing it.
				</p>
			) : data ? (
				<>
					<p className="mt-3 text-sm text-gray-600">
						Next unused month:{' '}
						<span className="font-medium text-gray-900">
							{data.first_unused_label}
						</span>
						{data.cutover.month && (
							<>
								{' · '}Earlier months keep their recorded figures and historical
								pricing.
							</>
						)}
					</p>
					{data.cutover.reviewed_at && (
						<p className="mt-1 text-xs text-gray-500">
							Last reviewed {formatDateTime(data.cutover.reviewed_at)} —{' '}
							{data.cutover.reason || 'no reason recorded'}
						</p>
					)}

					{canUpdate ? (
						<form
							className="mt-4 grid gap-3 md:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto]"
							onSubmit={(event) => {
								event.preventDefault();
								setNotice('');
								save.mutate({
									month: monthValue ? `${monthValue}-01` : null,
									reason,
								});
							}}
						>
							<div>
								<label
									htmlFor="payroll-cutover-month"
									className="block text-xs font-medium text-gray-700"
								>
									First agreed-terms month
								</label>
								<input
									id="payroll-cutover-month"
									type="month"
									required
									value={monthValue}
									onChange={(event) => setMonth(event.target.value)}
									className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-[#64126D] focus:ring-2 focus:ring-[#64126D]"
								/>
							</div>
							<div>
								<label
									htmlFor="payroll-cutover-reason"
									className="block text-xs font-medium text-gray-700"
								>
									Review reason
								</label>
								<input
									id="payroll-cutover-reason"
									required
									value={reason}
									onChange={(event) => setReason(event.target.value)}
									placeholder="Why this month starts the reviewed agreements"
									className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-[#64126D] focus:ring-2 focus:ring-[#64126D]"
								/>
							</div>
							<div className="flex items-end gap-2">
								<button
									type="submit"
									disabled={save.isPending || !reason.trim()}
									className="inline-flex items-center rounded-lg bg-[#64126D] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#52105a] disabled:opacity-50"
								>
									{save.isPending && <InlineSpinner className="mr-2 h-4 w-4" />}
									{data.cutover.configured ? 'Move cutover' : 'Enable cutover'}
								</button>
								{data.cutover.configured && (
									<button
										type="button"
										disabled={save.isPending || !reason.trim()}
										onClick={() => {
											if (
												!confirm(
													'Clear the cutover? Every month will use the historical CTC formula.'
												)
											)
												return;
											setNotice('');
											save.mutate({ month: null, reason });
										}}
										className="inline-flex items-center rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
									>
										Clear
									</button>
								)}
							</div>
						</form>
					) : (
						<p className="mt-3 text-sm text-gray-600">
							You can read the cutover but need payroll update permission to
							change it.
						</p>
					)}

					{error && (
						<div
							role="alert"
							className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
						>
							<p className="flex items-center gap-2 font-medium">
								<ExclamationCircleIcon className="h-4 w-4" />
								{error.message}
							</p>
							{blockers.length > 0 && (
								<ul className="mt-2 list-disc space-y-1 pl-6">
									{blockers.map((blocker) => (
										<li key={blocker.code}>{blocker.message}</li>
									))}
								</ul>
							)}
						</div>
					)}
					{notice && (
						<p
							role="status"
							className="mt-3 flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700"
						>
							<CheckCircleIcon className="h-4 w-4" />
							{notice}
						</p>
					)}

					{data.history.length > 0 && (
						<details className="mt-3 text-sm text-gray-600">
							<summary className="cursor-pointer font-medium text-gray-700">
								Review history
							</summary>
							<ul className="mt-2 space-y-1">
								{data.history.map((entry) => (
									<li key={`${entry.cutover_month}-${entry.reviewed_at}`}>
										{entry.cutover_month
											? `Agreed terms from ${entry.cutover_month.slice(0, 7)}`
											: 'Cleared'}
										{entry.previous_month
											? ` (was ${entry.previous_month.slice(0, 7)})`
											: ''}{' '}
										— {entry.reason}
										{entry.reviewed_at
											? ` · ${formatDateTime(entry.reviewed_at)}`
											: ''}
									</li>
								))}
							</ul>
						</details>
					)}
				</>
			) : null}
		</section>
	);
}
