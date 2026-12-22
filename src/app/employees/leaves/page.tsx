'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
	CheckIcon,
	XMarkIcon,
	ArrowPathIcon,
	CalendarDaysIcon,
} from '@heroicons/react/24/outline';
import toast from 'react-hot-toast';

import Navbar from '@/components/Navbar';
import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/form-fields';
import {
	Table,
	TableHeader,
	TableBody,
	TableHead,
	TableRow,
	TableCell,
	TableEmpty,
} from '@/components/ui/table';
import { apiGet, ApiError, apiSend } from '@/lib/api-client';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/cn';
import { useSessionRBAC } from '@/utils/client-rbac';
import { RESOURCES, PERMISSIONS } from '@/utils/rbac';

const PAGE_SIZE = 50;

type LeaveStatus = 'pending' | 'approved' | 'rejected';

interface AdminLeaveRow {
	id: number;
	user_id: number;
	applicant_name: string | null;
	leave_type_name: string;
	leave_type_code: string;
	is_paid: number | boolean;
	start_date: string;
	end_date: string;
	half_day: number | boolean;
	duration_days: string | number;
	reason: string | null;
	status: LeaveStatus;
	reviewer_name: string | null;
	reviewed_at: string | null;
	review_notes: string | null;
	sandwich_acknowledged_dates?: string[] | null;
	applied_paid_days?: string | number | null;
	applied_unpaid_days?: string | number | null;
}

interface LeavePreview {
	duration_days: number;
	sandwich_dates: string[];
	unpaid_days?: number | null;
}

interface LeaveListResponse {
	success: boolean;
	data?: AdminLeaveRow[];
	has_more?: boolean;
}

interface LeavePreviewResponse {
	success: boolean;
	data?: LeavePreview;
}

interface ReviewRequest {
	status: LeaveStatus;
	expected_status: LeaveStatus;
	review_notes?: string;
	sandwich_acknowledged_dates?: string[];
}

type ReviewVariables =
	| { action: 'approve'; id: number; preview: LeavePreview }
	| { action: 'reject'; id: number; review_notes: string }
	| { action: 'revoke'; id: number; review_notes?: string };

function isLeavePreview(value: unknown): value is LeavePreview {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as {
		duration_days?: unknown;
		sandwich_dates?: unknown;
	};
	if (
		candidate.duration_days === null ||
		candidate.duration_days === undefined ||
		candidate.duration_days === ''
	) {
		return false;
	}
	return (
		Number.isFinite(Number(candidate.duration_days)) &&
		Number(candidate.duration_days) >= 0 &&
		Array.isArray(candidate.sandwich_dates) &&
		candidate.sandwich_dates.every((date) => typeof date === 'string')
	);
}

function formatDayCount(
	value: string | number | null | undefined
): string | null {
	if (value === null || value === undefined || value === '') return null;
	const days = Number(value);
	if (!Number.isFinite(days)) return null;
	return Number.isInteger(days)
		? String(days)
		: String(Math.round(days * 100) / 100);
}

function sendLeaveReview(id: number, body: ReviewRequest) {
	return apiSend(`/api/leaves/${id}`, 'PATCH', body);
}

function AppliedDayTotals({ row }: { row: AdminLeaveRow }) {
	const paid = formatDayCount(row.applied_paid_days);
	const unpaid = formatDayCount(row.applied_unpaid_days);
	if (paid === null && unpaid === null) return null;
	return (
		<span className="mt-0.5 block text-[10px] font-normal text-gray-500">
			Paid {paid ?? '0'} · Unpaid {unpaid ?? '0'}
		</span>
	);
}

const STATUS_TABS: Array<{ value: string; label: string }> = [
	{ value: 'pending', label: 'Pending' },
	{ value: 'approved', label: 'Approved' },
	{ value: 'rejected', label: 'Rejected' },
	{ value: 'all', label: 'All' },
];

const STATUS_BADGE: Record<string, string> = {
	pending: 'bg-amber-100 text-amber-700',
	approved: 'bg-emerald-100 text-emerald-700',
	rejected: 'bg-red-100 text-red-700',
};

export default function EmployeeLeavesPage() {
	const queryClient = useQueryClient();
	// SessionContext is untyped JS — cast like the reports pages do
	const { user, can, loading } = useSessionRBAC() as {
		loading: boolean;
		user: { id: number; full_name?: string } | null;
		can: (resource: string, permission: string) => boolean;
	};
	const canApprove = can(RESOURCES.LEAVES, PERMISSIONS.APPROVE);
	const canRead = can(RESOURCES.LEAVES, PERMISSIONS.READ);

	const canManageAllowances = can(RESOURCES.LEAVES, PERMISSIONS.UPDATE);

	const canReview = canApprove && canRead;
	const [statusFilter, setStatusFilter] = useState('pending');
	const [from, setFrom] = useState('');
	const [to, setTo] = useState('');
	const [page, setPage] = useState(1);
	const [rejectTarget, setRejectTarget] = useState<AdminLeaveRow | null>(null);
	const [rejectNotes, setRejectNotes] = useState('');
	const [approveTarget, setApproveTarget] = useState<AdminLeaveRow | null>(
		null
	);
	const [approvalPreview, setApprovalPreview] = useState<LeavePreview | null>(
		null
	);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [reviewError, setReviewError] = useState<string | null>(null);
	const [sandwichAcknowledged, setSandwichAcknowledged] = useState(false);
	const previewRequestRef = useRef(0);

	const listQuery = useQuery<LeaveListResponse>({
		queryKey: [
			'admin-leaves',
			{ userId: user?.id, statusFilter, from, to, page },
		],
		queryFn: () =>
			apiGet<LeaveListResponse>('/api/leaves', {
				status: statusFilter,
				from,
				to,
				page,
				limit: PAGE_SIZE,
				order:
					statusFilter === 'approved' || statusFilter === 'rejected'
						? 'reviewed'
						: undefined,
				scope: 'team',
			}),
		enabled: !loading && Boolean(user?.id) && canReview,
	});

	const rows = listQuery.data?.data ?? [];
	const hasMore = listQuery.data?.has_more === true;

	const reviewMutation = useMutation({
		mutationFn: (variables: ReviewVariables) => {
			if (variables.action === 'approve') {
				return sendLeaveReview(variables.id, {
					status: 'approved',
					expected_status: 'pending',
					sandwich_acknowledged_dates: variables.preview.sandwich_dates,
				});
			}
			if (variables.action === 'reject') {
				return sendLeaveReview(variables.id, {
					status: 'rejected',
					expected_status: 'pending',
					review_notes: variables.review_notes,
				});
			}
			return sendLeaveReview(variables.id, {
				status: 'pending',
				expected_status: 'approved',
				review_notes: variables.review_notes,
			});
		},
		onSuccess: (_data, variables) => {
			if (variables.action === 'approve') {
				closeApproval();
				toast.success('Leave approved');
			} else if (variables.action === 'reject') {
				setRejectTarget(null);
				setRejectNotes('');
				toast.success('Leave rejected');
			} else {
				toast.success('Leave approval revoked');
			}
			queryClient.invalidateQueries({ queryKey: ['admin-leaves'] });
			queryClient.invalidateQueries({ queryKey: ['leaves'] });
		},
		onError: (error: Error, variables) => {
			const failure = error instanceof ApiError ? error : null;
			if (failure?.status === 409) {
				const details = failure.details as {
					code?: string;
					data?: unknown;
				} | null;
				const updatedPreview = details?.data;
				if (
					variables.action === 'approve' &&
					details?.code === 'sandwich_acknowledgment_required' &&
					isLeavePreview(updatedPreview)
				) {
					setApprovalPreview(updatedPreview);
					setSandwichAcknowledged(false);
					setReviewError(failure.message);
					toast.error(
						'Leave changed. Review the updated proposal and confirm again.'
					);
					queryClient.invalidateQueries({ queryKey: ['admin-leaves'] });
					return;
				}
				closeApproval();
				setRejectTarget(null);
				setRejectNotes('');
				toast.error(failure.message);
				queryClient.invalidateQueries({ queryKey: ['admin-leaves'] });
				return;
			}
			if (variables.action === 'approve') setReviewError(error.message);
			toast.error(error.message);
		},
	});

	async function loadApprovalPreview(
		row: AdminLeaveRow,
		requestId = previewRequestRef.current + 1
	) {
		previewRequestRef.current = requestId;
		setPreviewLoading(true);
		setPreviewError(null);
		setApprovalPreview(null);
		setSandwichAcknowledged(false);
		try {
			const res = await apiGet<LeavePreviewResponse>('/api/leaves/preview', {
				start_date: row.start_date,
				end_date: row.end_date,
				half_day: Number(row.half_day) === 1 ? 1 : 0,
				application_id: row.id,
			});
			if (requestId !== previewRequestRef.current) return;
			const preview = res?.data;
			if (!isLeavePreview(preview)) {
				throw new Error('The server returned an invalid leave preview.');
			}
			setApprovalPreview(preview);
		} catch (error) {
			if (requestId !== previewRequestRef.current) return;
			setPreviewError(
				error instanceof Error
					? error.message
					: 'Could not load the leave preview.'
			);
		} finally {
			if (requestId === previewRequestRef.current) {
				setPreviewLoading(false);
			}
		}
	}

	function openApproval(row: AdminLeaveRow) {
		setApproveTarget(row);
		setReviewError(null);
		void loadApprovalPreview(row, previewRequestRef.current + 1);
	}

	function closeApproval() {
		previewRequestRef.current += 1;
		setApproveTarget(null);
		setApprovalPreview(null);
		setPreviewLoading(false);
		setPreviewError(null);
		setReviewError(null);
		setSandwichAcknowledged(false);
	}

	function submitApproval() {
		if (!approveTarget || !approvalPreview) return;
		if (approvalPreview.sandwich_dates.length > 0 && !sandwichAcknowledged) {
			toast.error('Acknowledge the Sandwich days before approving.');
			return;
		}
		setReviewError(null);
		reviewMutation.mutate({
			action: 'approve',
			id: approveTarget.id,
			preview: approvalPreview,
		});
	}

	function revokeApproval(row: AdminLeaveRow) {
		const name = row.applicant_name ?? `User #${row.user_id}`;
		const range = `${formatDate(row.start_date)} → ${formatDate(row.end_date)}`;
		if (window.confirm(`Revoke approval for ${name}'s leave (${range})?`)) {
			reviewMutation.mutate({
				action: 'revoke',
				id: row.id,
				review_notes: row.review_notes ?? undefined,
			});
		}
	}

	function submitRejection() {
		if (!rejectTarget) return;
		if (!rejectNotes.trim()) {
			toast.error('A reason is required to reject a leave');
			return;
		}
		reviewMutation.mutate({
			action: 'reject',
			id: rejectTarget.id,
			review_notes: rejectNotes.trim(),
		});
	}

	const approvalDuration = approvalPreview
		? Number(approvalPreview.duration_days)
		: 0;
	const approvalSandwichCount = approvalPreview?.sandwich_dates.length ?? 0;
	const approvalTotalDays =
		Math.round((approvalDuration + approvalSandwichCount) * 10) / 10;
	const approvalNeedsAcknowledgement = approvalSandwichCount > 0;
	const approvalUnpaidDays = Number(approvalPreview?.unpaid_days ?? 0) || 0;

	if (!loading && !canReview) {
		return (
			<div className="h-screen bg-[var(--page-bg, #fafafa)] flex flex-col overflow-hidden">
				<Navbar />
				<div className="content-with-sidebar flex-1 flex items-center justify-center">
					<p className="text-sm text-gray-500">
						You do not have permission to review leave requests.
					</p>
				</div>
			</div>
		);
	}

	return (
		<div className="h-screen bg-[var(--page-bg, #fafafa)] flex flex-col overflow-hidden">
			<Navbar />
			<div className="content-with-sidebar flex-1 min-h-0 flex flex-col pt-2 pb-4 px-2 sm:px-4 overflow-hidden">
				<div className="max-w-full mx-auto w-full flex-1 min-h-0 flex flex-col space-y-4">
					<header className="flex flex-wrap items-end justify-between gap-3">
						<div>
							<h1 className="text-2xl font-bold text-gray-900">
								Leave Requests
							</h1>
							<p className="text-sm text-gray-500 mt-0.5">
								Review and approve employee leave applications
							</p>
						</div>
						<div className="flex items-center gap-3">
							{canManageAllowances && (
								<Link
									href="/employees/leaves/allowances"
									className="text-sm font-semibold text-[#64126D] hover:underline"
								>
									Leave Allowances
								</Link>
							)}
							<Button
								variant="outline"
								size="sm"
								onClick={() => listQuery.refetch()}
								disabled={loading || listQuery.isFetching}
							>
								<ArrowPathIcon
									className={`h-4 w-4 ${listQuery.isFetching ? 'animate-spin' : ''}`}
								/>
								Refresh
							</Button>
						</div>
					</header>

					{/* Filters */}
					<div className="flex flex-wrap items-center gap-2">
						{STATUS_TABS.map((tab) => (
							<button
								key={tab.value}
								type="button"
								onClick={() => {
									setStatusFilter(tab.value);
									setPage(1);
								}}
								className={cn(
									'px-3 py-1.5 rounded-full text-xs font-semibold transition-colors',
									statusFilter === tab.value
										? 'bg-[#64126D] text-white shadow-sm'
										: 'bg-white text-gray-600 border border-gray-200 hover:border-purple-200 hover:text-[#64126D]'
								)}
							>
								{tab.label}
							</button>
						))}
						<div className="flex items-center gap-1.5 ml-auto">
							<label
								htmlFor="review-leave-from"
								className="text-xs text-gray-500"
							>
								From
							</label>
							<Input
								id="review-leave-from"
								type="date"
								value={from}
								onChange={(e) => {
									setFrom(e.target.value);
									setPage(1);
								}}
								className="h-8 text-xs w-36"
							/>
							<label
								htmlFor="review-leave-to"
								className="text-xs text-gray-500"
							>
								To
							</label>
							<Input
								id="review-leave-to"
								type="date"
								value={to}
								onChange={(e) => {
									setTo(e.target.value);
									setPage(1);
								}}
								className="h-8 text-xs w-36"
							/>
						</div>
					</div>

					{/* Table */}
					<div className="bg-white rounded-xl shadow-sm border border-gray-200 flex-1 min-h-0 overflow-auto">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Employee</TableHead>
									<TableHead>Type</TableHead>
									<TableHead>Dates</TableHead>
									<TableHead className="text-right">Days</TableHead>
									<TableHead>Reason</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Review</TableHead>
									{canApprove && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{loading || listQuery.isLoading ? (
									<TableRow>
										<TableCell {...({ colSpan: canApprove ? 8 : 7 } as object)}>
											<p className="text-center text-xs text-gray-400 py-6">
												Loading leave requests…
											</p>
										</TableCell>
									</TableRow>
								) : listQuery.isError ? (
									<TableRow>
										<TableCell {...({ colSpan: canApprove ? 8 : 7 } as object)}>
											<div
												role="alert"
												className="flex flex-col items-center gap-2 py-6 text-center"
											>
												<p className="text-sm font-medium text-red-700">
													Could not load leave requests.
												</p>
												<p className="max-w-md text-xs text-gray-500">
													{listQuery.error instanceof Error
														? listQuery.error.message
														: 'Please try again.'}
												</p>
												<Button
													variant="outline"
													size="sm"
													onClick={() => listQuery.refetch()}
													disabled={listQuery.isFetching}
												>
													Retry
												</Button>
											</div>
										</TableCell>
									</TableRow>
								) : rows.length === 0 ? (
									<TableEmpty colSpan={canApprove ? 8 : 7}>
										<span className="inline-flex items-center gap-1.5">
											<CalendarDaysIcon className="w-4 h-4" />
											No leave applications found.
										</span>
									</TableEmpty>
								) : (
									rows.map((row) => (
										<TableRow key={row.id}>
											<TableCell className="font-medium text-gray-900 whitespace-nowrap">
												{row.applicant_name ?? `User #${row.user_id}`}
											</TableCell>
											<TableCell className="whitespace-nowrap">
												{row.leave_type_name}
												<span
													className={cn(
														'ml-1.5 inline-flex rounded-full px-1.5 py-0.5 text-[10px] font-semibold',
														Number(row.is_paid) === 1
															? 'bg-sky-100 text-sky-700'
															: 'bg-slate-100 text-slate-600'
													)}
												>
													{Number(row.is_paid) === 1 ? 'Paid' : 'Unpaid'}
												</span>
											</TableCell>
											<TableCell className="whitespace-nowrap text-xs">
												{formatDate(row.start_date)}
												{row.start_date !== row.end_date &&
													` – ${formatDate(row.end_date)}`}
												{Number(row.half_day) === 1 && (
													<span className="ml-1 text-[10px] text-gray-400">
														(half)
													</span>
												)}
											</TableCell>
											<TableCell className="text-right tabular-nums">
												<span className="block">
													{Number(row.duration_days)}
												</span>
												<AppliedDayTotals row={row} />
											</TableCell>
											<TableCell
												className="max-w-56 truncate text-xs text-gray-600"
												title={row.reason ?? ''}
											>
												{row.reason ?? '—'}
											</TableCell>
											<TableCell>
												<span
													className={cn(
														'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize',
														STATUS_BADGE[row.status]
													)}
												>
													{row.status}
												</span>
											</TableCell>
											<TableCell className="text-xs text-gray-600 max-w-48">
												{row.status !== 'pending' ? (
													<span title={row.review_notes ?? ''}>
														{row.reviewer_name ?? '—'}
														{row.review_notes ? `: ${row.review_notes}` : ''}
													</span>
												) : (
													'—'
												)}
											</TableCell>
											{canApprove && (
												<TableCell className="text-right whitespace-nowrap">
													{row.status === 'pending' ? (
														<div className="inline-flex gap-1">
															<button
																type="button"
																title="Approve"
																disabled={reviewMutation.isPending}
																onClick={() => openApproval(row)}
																className="p-1.5 rounded-md bg-emerald-50 text-emerald-600 hover:bg-emerald-100 transition-colors disabled:opacity-40"
															>
																<CheckIcon className="w-4 h-4" />
															</button>
															<button
																type="button"
																title="Reject"
																disabled={reviewMutation.isPending}
																onClick={() => {
																	setRejectTarget(row);
																	setRejectNotes('');
																}}
																className="p-1.5 rounded-md bg-red-50 text-red-600 hover:bg-red-100 transition-colors disabled:opacity-40"
															>
																<XMarkIcon className="w-4 h-4" />
															</button>
														</div>
													) : row.status === 'approved' ? (
														<button
															type="button"
															title="Revoke approval (reopen as pending)"
															disabled={reviewMutation.isPending}
															onClick={() => revokeApproval(row)}
															className="text-[11px] font-medium text-purple-700 hover:underline disabled:opacity-40"
														>
															Revoke
														</button>
													) : null}
												</TableCell>
											)}
										</TableRow>
									))
								)}
							</TableBody>
						</Table>
					</div>

					{/* Pagination — has_more drives Next; page > 1 keeps Previous on a short final page */}
					{(page > 1 || hasMore) && (
						<div className="flex items-center justify-end gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={page <= 1}
								onClick={() => setPage((p) => Math.max(1, p - 1))}
							>
								Previous
							</Button>
							<span className="text-xs text-gray-500">Page {page}</span>
							<Button
								variant="outline"
								size="sm"
								disabled={!hasMore}
								onClick={() => setPage((p) => p + 1)}
							>
								Next
							</Button>
						</div>
					)}
				</div>
			</div>

			{/* Approve modal — server preview first, exact Sandwich acknowledgement */}
			<Modal
				open={approveTarget !== null}
				onClose={closeApproval}
				title="Approve Leave Application"
				size="sm"
			>
				<div className="space-y-3">
					<p className="text-sm text-gray-600">
						Approve <strong>{approveTarget?.applicant_name}</strong>&apos;s{' '}
						{approveTarget?.leave_type_name} (
						{approveTarget
							? `${formatDate(approveTarget.start_date)} → ${formatDate(approveTarget.end_date)}`
							: ''}
						{approveTarget && Number(approveTarget.half_day) === 1
							? ', half day'
							: ''}
						).
					</p>

					{previewLoading ? (
						<p className="text-xs text-gray-500 py-2">
							Loading the server preview…
						</p>
					) : previewError ? (
						<div
							role="alert"
							className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
						>
							<p className="font-medium">Could not load the leave preview.</p>
							<p className="mt-0.5">{previewError}</p>
							<Button
								variant="outline"
								size="sm"
								className="mt-2"
								onClick={() =>
									approveTarget && loadApprovalPreview(approveTarget)
								}
							>
								Retry preview
							</Button>
						</div>
					) : approvalPreview ? (
						<>
							<div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
								<div className="flex justify-between">
									<span>Working days</span>
									<span className="font-medium tabular-nums">
										{approvalDuration}
									</span>
								</div>
								<div className="mt-1 flex justify-between">
									<span>Sandwich days</span>
									<span className="font-medium tabular-nums">
										{approvalSandwichCount}
									</span>
								</div>
								<div className="mt-1 flex justify-between border-t border-gray-200 pt-1 font-semibold text-gray-900">
									<span>Total deduction</span>
									<span className="tabular-nums">
										{approvalTotalDays}{' '}
										{approvalTotalDays === 1 ? 'day' : 'days'}
									</span>
								</div>
							</div>

							{approvalUnpaidDays > 0 && (
								<div
									role="alert"
									className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
								>
									<p className="font-medium">
										{approvalUnpaidDays}{' '}
										{approvalUnpaidDays === 1 ? 'day is' : 'days are'} more than
										this employee&apos;s balance and will be unpaid.
									</p>
								</div>
							)}

							{approvalNeedsAcknowledgement && (
								<div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
									<p>
										Sandwich applies: {approvalSandwichCount} extra day
										{approvalSandwichCount === 1 ? '' : 's'} (
										{approvalPreview.sandwich_dates
											.map((date) => formatDate(date))
											.join(', ')}
										) will be deducted in addition to {approvalDuration} working
										day
										{approvalDuration === 1 ? '' : 's'}.
									</p>
									<p className="mt-1 font-medium">
										Sandwich dates:{' '}
										{approvalPreview.sandwich_dates
											.map((date) => formatDate(date))
											.join(', ')}
									</p>
									<label className="mt-2 flex items-start gap-2 font-medium">
										<input
											type="checkbox"
											className="mt-0.5 h-4 w-4 rounded border-amber-300 text-amber-700 focus:ring-amber-500"
											checked={sandwichAcknowledged}
											onChange={(e) =>
												setSandwichAcknowledged(e.target.checked)
											}
										/>
										<span>
											I acknowledge {approvalSandwichCount} extra Sandwich day
											{approvalSandwichCount === 1 ? '' : 's'} will be deducted
										</span>
									</label>
								</div>
							)}
						</>
					) : null}

					{reviewError && (
						<p role="alert" className="text-xs font-medium text-red-700">
							{reviewError}
						</p>
					)}

					<div className="flex justify-end gap-2">
						<Button variant="outline" onClick={closeApproval}>
							Cancel
						</Button>
						<Button
							onClick={submitApproval}
							disabled={
								previewLoading ||
								!approvalPreview ||
								(approvalNeedsAcknowledgement && !sandwichAcknowledged) ||
								reviewMutation.isPending
							}
						>
							Approve Application
						</Button>
					</div>
				</div>
			</Modal>

			{/* Reject modal — mandatory notes */}
			<Modal
				open={rejectTarget !== null}
				onClose={() => setRejectTarget(null)}
				title="Reject Leave Application"
				size="sm"
			>
				<div className="space-y-3">
					<p className="text-sm text-gray-600">
						Rejecting <strong>{rejectTarget?.applicant_name}</strong>&apos;s
						leave (
						{rejectTarget
							? `${formatDate(rejectTarget.start_date)} → ${formatDate(rejectTarget.end_date)}`
							: ''}
						). Please provide a reason — it will be shared with the employee.
					</p>
					<Textarea
						rows={3}
						value={rejectNotes}
						onChange={(e) => setRejectNotes(e.target.value)}
						placeholder="Reason for rejection…"
						required
					/>
					<div className="flex justify-end gap-2">
						<Button variant="outline" onClick={() => setRejectTarget(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={submitRejection}
							disabled={!rejectNotes.trim() || reviewMutation.isPending}
						>
							Reject Application
						</Button>
					</div>
				</div>
			</Modal>
		</div>
	);
}
