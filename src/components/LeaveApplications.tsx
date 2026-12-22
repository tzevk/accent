'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
	useQuery,
	useMutation,
	useInfiniteQuery,
	useQueryClient,
} from '@tanstack/react-query';
import {
	CalendarDaysIcon,
	PlusIcon,
	TrashIcon,
	ArrowPathIcon,
	ExclamationCircleIcon,
} from '@heroicons/react/24/outline';
import toast from 'react-hot-toast';

import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import {
	Input,
	Textarea,
	Select,
	FieldGroup,
} from '@/components/ui/form-fields';
import {
	Table,
	TableHeader,
	TableBody,
	TableHead,
	TableRow,
	TableCell,
	TableEmpty,
} from '@/components/ui/table';
import { ApiError, apiGet, apiPost, apiDelete } from '@/lib/api-client';
import { formatDate } from '@/lib/format';
import { formatLeaveYear } from '@/lib/leave-year';
import { istDate } from '@/lib/work-periods';
import { cn } from '@/lib/cn';
import { useSession } from '@/context/SessionContext';
import { RESOURCES, PERMISSIONS } from '@/utils/rbac';

interface SessionUser {
	id: number;
	employee_id?: number | string | null;
}

interface SessionState {
	loading: boolean;
	authenticated: boolean;
	user: SessionUser | null;
	can: (resource: string, permission: string) => boolean;
}

interface LeaveTypeBalance {
	id: number;
	name: string;
	code: string;
	is_paid: boolean;
	requires_balance: boolean;
	quota: number;
	total: number;
	used: number;
	remaining: number;
}

interface BalancesResponse {
	success: boolean;
	data: {
		year: number;
		types: LeaveTypeBalance[];
		totals: { total: number; used: number; balance: number };
	};
}

interface LeaveApplication {
	id: number;
	start_date: string;
	end_date: string;
	half_day: number | boolean;
	duration_days: number | string;
	reason: string | null;
	status: 'pending' | 'approved' | 'rejected';
	leave_type_name?: string;
	leave_type_code?: string;
	is_paid?: number | boolean;
	review_notes?: string | null;
	reviewer_name?: string | null;
	sandwich_acknowledged_dates?: string[] | null;
	applied_paid_days?: number | string | null;
	applied_unpaid_days?: number | string | null;
}

interface LeaveListResponse {
	success: boolean;
	data?: LeaveApplication[];
	has_more?: boolean;
}

interface LeaveListPage {
	rows: LeaveApplication[];
	hasMore: boolean;
}

interface LeavePreview {
	duration_days: number;
	sandwich_dates: string[];
	unpaid_days?: number | null;
}

interface LeavePreviewResponse {
	success: boolean;
	data?: LeavePreview;
}

interface ApplyPayload {
	leave_type_id: number;
	start_date: string;
	end_date: string;
	half_day: boolean;
	reason: string;
	sandwich_acknowledged_dates: string[];
}

type LeaveErrorAction =
	| 'history'
	| 'balances'
	| 'preview'
	| 'apply'
	| 'withdraw';

const PAGE_SIZE = 20;

const STATUS_BADGE: Record<string, string> = {
	pending: 'bg-amber-100 text-amber-700',
	approved: 'bg-emerald-100 text-emerald-700',
	rejected: 'bg-red-100 text-red-700',
};

const today = () => istDate(Date.now());

function isValidRange(startDate: string, endDate: string): boolean {
	const datePattern = /^\d{4}-\d{2}-\d{2}$/;
	const start = Date.parse(`${startDate}T00:00:00Z`);
	const end = Date.parse(`${endDate}T00:00:00Z`);
	return (
		datePattern.test(startDate) &&
		datePattern.test(endDate) &&
		!Number.isNaN(start) &&
		!Number.isNaN(end) &&
		end >= start
	);
}

function finiteNumber(
	value: number | string | null | undefined
): number | null {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function formatDays(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	return String(rounded);
}

function formatDuration(value: number): string {
	const days = formatDays(value);
	return `${days} day${value === 1 ? '' : 's'}`;
}

function actualDuration(application: LeaveApplication): {
	value: string;
	detail: string | null;
} {
	const paid = finiteNumber(application.applied_paid_days);
	const unpaid = finiteNumber(application.applied_unpaid_days);
	const hasAppliedDays =
		(paid !== null && paid > 0) || (unpaid !== null && unpaid > 0);
	if (hasAppliedDays) {
		const paidDays = paid ?? 0;
		const unpaidDays = unpaid ?? 0;
		return {
			value: formatDays(paidDays + unpaidDays),
			detail:
				unpaidDays > 0
					? `${formatDays(paidDays)} paid + ${formatDays(unpaidDays)} unpaid`
					: null,
		};
	}
	const duration = finiteNumber(application.duration_days);
	return {
		value: duration === null ? '—' : formatDays(duration),
		detail: null,
	};
}

function retryAfterSentence(seconds: number | null): string | null {
	if (seconds === null) return null;
	if (seconds <= 0) return 'Try again now.';
	if (seconds < 60) {
		return `Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
	}
	const minutes = Math.ceil(seconds / 60);
	if (minutes < 60) {
		return `Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
	}
	const hours = Math.ceil(minutes / 60);
	return `Try again in ${hours} hour${hours === 1 ? '' : 's'}.`;
}

function leaveErrorMessage(error: unknown, action: LeaveErrorAction): string {
	if (error instanceof ApiError) {
		if (error.status === 401) {
			return 'We could not verify your session. Sign in again.';
		}
		if (error.status === 403) {
			if (action === 'balances') {
				return 'You do not have permission to view leave balances.';
			}
			if (action === 'preview' || action === 'apply') {
				return 'You do not have permission to apply for leave.';
			}
			if (action === 'withdraw') {
				return 'You do not have permission to withdraw this application.';
			}
			return 'You do not have permission to view leave applications.';
		}
		if (error.status === 429) {
			const retry = retryAfterSentence(error.retryAfter);
			return retry
				? `Too many requests. ${retry}`
				: 'Too many requests. Try again later.';
		}
		if (error.status >= 500) {
			const retry = retryAfterSentence(error.retryAfter);
			const subject =
				action === 'balances' ? 'Leave balances' : 'Leave requests';
			return retry
				? `${subject} are temporarily unavailable. ${retry}`
				: `${subject} are temporarily unavailable. Try again.`;
		}
		return error.message;
	}
	if (error instanceof Error && error.message) return error.message;
	return 'Something went wrong. Try again.';
}

function isRetryableError(error: unknown): boolean {
	if (!(error instanceof ApiError)) return true;
	if (error.status === 408) return true;
	return error.status >= 500 && error.status !== 501;
}

/**
 * The shared query default retries once. Never retry session, permission, or
 * rate-limit failures; those need the person to act, not another request.
 */
function shouldRetryLeaveQuery(failureCount: number, error: unknown): boolean {
	if (failureCount >= 1) return false;
	if (!isRetryableError(error)) return false;
	return true;
}

function isLeavePreview(value: unknown): value is LeavePreview {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as {
		duration_days?: unknown;
		sandwich_dates?: unknown;
	};
	return (
		Number.isFinite(Number(candidate.duration_days)) &&
		Array.isArray(candidate.sandwich_dates) &&
		candidate.sandwich_dates.every((date) => typeof date === 'string')
	);
}

/**
 * A conflict can carry the server's fresh preview so the form can show the
 * Sandwich days that actually apply instead of making the person guess.
 */
function previewFromApiError(error: unknown): LeavePreview | null {
	if (!(error instanceof ApiError)) return null;
	const details = error.details;
	if (!details || typeof details !== 'object') return null;
	const wrapper = details as { data?: unknown };
	if (isLeavePreview(wrapper.data)) return wrapper.data;
	return isLeavePreview(details) ? details : null;
}

function previewQueryKeyFor(
	userId: number | null,
	leaveTypeId: number | null,
	startDate: string,
	endDate: string,
	halfDay: boolean
) {
	return [
		'leaves',
		'preview',
		userId,
		leaveTypeId,
		startDate,
		endDate,
		halfDay ? 1 : 0,
	] as const;
}

function ErrorNotice({
	error,
	action,
	onRetry,
	retryLabel = 'Retry',
	retrying = false,
}: {
	error: unknown;
	action: LeaveErrorAction;
	onRetry?: () => void;
	retryLabel?: string;
	retrying?: boolean;
}) {
	const unauthorized = error instanceof ApiError && error.status === 401;
	const retryable = Boolean(onRetry) && isRetryableError(error);
	return (
		<div
			role="alert"
			className="flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
		>
			<ExclamationCircleIcon className="h-5 w-5 shrink-0" aria-hidden />
			<span className="min-w-0 flex-1">
				{unauthorized ? (
					<>
						We could not verify your session.{' '}
						<Link
							href="/signin"
							prefetch={false}
							className="font-semibold underline underline-offset-2"
						>
							Sign in again
						</Link>
						.
					</>
				) : (
					leaveErrorMessage(error, action)
				)}
			</span>
			{retryable && onRetry ? (
				<Button
					variant="outline"
					size="sm"
					onClick={onRetry}
					disabled={retrying}
					loading={retrying}
				>
					{retrying ? 'Retrying…' : retryLabel}
				</Button>
			) : null}
		</div>
	);
}

/**
 * Full-page "My Leaves" manager — reached from the dashboard Leaves tile.
 * Balances header, apply dialog, and the complete application history.
 */
export default function LeaveApplications() {
	const session = useSession() as SessionState;
	const queryClient = useQueryClient();
	const [applyOpen, setApplyOpen] = useState(false);
	const [form, setForm] = useState({
		leave_type_id: '',
		start_date: today(),
		end_date: today(),
		half_day: false,
		reason: '',
	});
	const [sandwichAck, setSandwichAck] = useState(false);
	const [withdrawTarget, setWithdrawTarget] = useState<LeaveApplication | null>(
		null
	);
	const cancelWithdrawRef = useRef<HTMLButtonElement | null>(null);
	const historyHeadingRef = useRef<HTMLHeadingElement | null>(null);

	const formId = useId();
	const leaveTypeId = `${formId}-leave-type`;
	const startDateId = `${formId}-start-date`;
	const endDateId = `${formId}-end-date`;
	const halfDayHintId = `${formId}-half-day-hint`;
	const reasonId = `${formId}-reason`;
	const applyBlockedId = `${formId}-apply-blocked`;
	const sandwichAckId = `${formId}-sandwich-ack`;

	const userId = session.user?.id ?? null;
	const authReady = !session.loading && session.authenticated;
	const canRead = authReady && session.can(RESOURCES.LEAVES, PERMISSIONS.READ);
	const canCreate =
		authReady && session.can(RESOURCES.LEAVES, PERMISSIONS.CREATE);
	const linkedEmployeeId = Number(session.user?.employee_id);
	const hasEmployeeLink =
		Number.isInteger(linkedEmployeeId) && linkedEmployeeId > 0;

	const balances = useQuery<BalancesResponse['data']>({
		queryKey: ['leaves', 'balances', userId],
		queryFn: async () => {
			const res = await apiGet<BalancesResponse>('/api/leaves/balances');
			if (!res?.data) {
				throw new Error('The server returned an invalid leave balance.');
			}
			return res.data;
		},
		enabled: canRead,
		retry: shouldRetryLeaveQuery,
		staleTime: 30_000,
	});

	const history = useInfiniteQuery<LeaveListPage>({
		queryKey: ['leaves', 'mine', userId],
		queryFn: async ({ pageParam }) => {
			const res = await apiGet<LeaveListResponse>('/api/leaves', {
				scope: 'mine',
				limit: PAGE_SIZE,
				page: pageParam,
			});
			if (!res || !Array.isArray(res.data)) {
				throw new Error('The server returned an invalid leave list.');
			}
			return {
				rows: res.data,
				hasMore: res.has_more === true,
			};
		},
		initialPageParam: 1,
		getNextPageParam: (lastPage, allPages) =>
			lastPage.hasMore ? allPages.length + 1 : undefined,
		enabled: canRead,
		retry: shouldRetryLeaveQuery,
		staleTime: 30_000,
	});

	const datesValid = isValidRange(form.start_date, form.end_date);
	const previewEnabled =
		applyOpen && canCreate && hasEmployeeLink && datesValid;
	const selectedLeaveTypeId = Number(form.leave_type_id) || null;
	const previewQuery = useQuery<LeavePreviewResponse>({
		queryKey: previewQueryKeyFor(
			userId,
			selectedLeaveTypeId,
			form.start_date,
			form.end_date,
			form.half_day
		),
		queryFn: async () => {
			const res = await apiGet<LeavePreviewResponse>('/api/leaves/preview', {
				start_date: form.start_date,
				end_date: form.end_date,
				half_day: form.half_day ? 1 : 0,
				leave_type_id: selectedLeaveTypeId ?? undefined,
			});
			if (!isLeavePreview(res?.data)) {
				throw new Error('The server returned an invalid leave preview.');
			}
			return res;
		},
		enabled: previewEnabled,
		retry: shouldRetryLeaveQuery,
		// Preview is a server-derived fact; never submit an acknowledgement
		// from an older holiday/off-day calculation.
		staleTime: 0,
	});

	const applyMutation = useMutation({
		mutationFn: async (payload: ApplyPayload) =>
			apiPost('/api/leaves', payload),
		onSuccess: () => {
			toast.success('Leave application submitted');
			setApplyOpen(false);
			setSandwichAck(false);
			setForm((current) => ({
				...current,
				leave_type_id: '',
				reason: '',
				half_day: false,
			}));
			queryClient.invalidateQueries({ queryKey: ['leaves'] });
		},
		onError: (error, payload) => {
			const updatedPreview = previewFromApiError(error);
			if (!updatedPreview) return;
			queryClient.setQueryData(
				previewQueryKeyFor(
					userId,
					payload.leave_type_id,
					payload.start_date,
					payload.end_date,
					payload.half_day
				),
				{ success: true, data: updatedPreview }
			);
			setSandwichAck(false);
		},
	});

	const withdrawMutation = useMutation({
		mutationFn: async (id: number) => apiDelete(`/api/leaves/${id}`),
		onSuccess: () => {
			toast.success('Application withdrawn');
			setWithdrawTarget(null);
			queryClient.invalidateQueries({ queryKey: ['leaves'] });
			window.setTimeout(() => {
				historyHeadingRef.current?.focus();
			}, 0);
		},
	});

	const applications = useMemo(
		() => history.data?.pages.flatMap((page) => page.rows) ?? [],
		[history.data]
	);
	const nextPageFailed = history.isFetchNextPageError;

	const leaveTypes = useMemo(() => balances.data?.types ?? [], [balances.data]);
	const balanceTypes = useMemo(
		() => leaveTypes.filter((type) => type.requires_balance),
		[leaveTypes]
	);
	const selectedTypeValid = leaveTypes.some(
		(type) => String(type.id) === form.leave_type_id
	);

	const preview = previewQuery.data?.data ?? null;
	const previewDuration = preview ? finiteNumber(preview.duration_days) : null;
	const sandwichDates = preview?.sandwich_dates ?? [];
	const sandwichSignature = sandwichDates.join('|');
	const previewUnpaidDays = preview
		? (finiteNumber(preview.unpaid_days) ?? 0)
		: 0;

	useEffect(() => {
		if (form.start_date !== form.end_date) {
			setForm((current) =>
				current.half_day ? { ...current, half_day: false } : current
			);
		}
	}, [form.start_date, form.end_date]);

	useEffect(() => {
		setSandwichAck(false);
	}, [sandwichSignature]);

	useEffect(() => {
		if (!withdrawTarget) return undefined;
		// The shared dialog focuses its panel; put initial focus on Cancel so
		// Enter cannot repeat a destructive action.
		const timer = window.setTimeout(() => {
			cancelWithdrawRef.current?.focus();
		}, 0);
		return () => window.clearTimeout(timer);
	}, [withdrawTarget]);

	let applyBlockedReason: string | null = null;
	if (!authReady) {
		applyBlockedReason = 'Checking your session…';
	} else if (!canCreate) {
		applyBlockedReason = 'You do not have permission to apply for leave.';
	} else if (!hasEmployeeLink) {
		applyBlockedReason =
			'Your user account is not linked to an employee record. Contact an administrator to apply for leave.';
	} else if (!balances.isLoading && leaveTypes.length === 0) {
		applyBlockedReason = balances.isError
			? 'Leave types could not be loaded. Try again before applying.'
			: 'No leave types are available. Contact an administrator.';
	}

	const previewReady =
		previewQuery.isSuccess && preview !== null && !previewQuery.isFetching;
	const canSubmit =
		applyOpen &&
		applyBlockedReason === null &&
		selectedTypeValid &&
		previewReady &&
		previewDuration !== null &&
		previewDuration > 0 &&
		form.reason.trim().length > 0 &&
		(sandwichDates.length === 0 || sandwichAck) &&
		!applyMutation.isPending;

	const applyPreviewConflict = previewFromApiError(applyMutation.error);

	function openApply() {
		if (applyBlockedReason !== null) return;
		applyMutation.reset();
		setSandwichAck(false);
		setApplyOpen(true);
	}

	function resetAndClose() {
		if (applyMutation.isPending) return;
		setApplyOpen(false);
		setSandwichAck(false);
		applyMutation.reset();
	}

	function closeWithdraw() {
		if (withdrawMutation.isPending) return;
		withdrawMutation.reset();
		setWithdrawTarget(null);
	}

	function submitApplication() {
		if (!canSubmit) return;
		applyMutation.mutate({
			leave_type_id: Number(form.leave_type_id),
			start_date: form.start_date,
			end_date: form.end_date,
			half_day: form.half_day,
			reason: form.reason.trim(),
			sandwich_acknowledged_dates: sandwichAck ? sandwichDates : [],
		});
	}

	if (session.loading) {
		return (
			<p role="status" className="text-sm text-gray-500 py-6">
				Checking your session…
			</p>
		);
	}

	if (!session.authenticated) {
		return (
			<div
				role="alert"
				className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
			>
				We could not verify your session.{' '}
				<Link
					href="/signin"
					prefetch={false}
					className="font-semibold underline underline-offset-2"
				>
					Sign in again
				</Link>
				.
			</div>
		);
	}

	if (!canRead) {
		return (
			<div
				role="alert"
				className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
			>
				You do not have permission to view leave applications.
			</div>
		);
	}

	return (
		<div className="space-y-4">
			{/* Header */}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2
						ref={historyHeadingRef}
						tabIndex={-1}
						className="text-lg font-bold text-gray-900 focus:outline-none"
					>
						My Leaves
					</h2>
					<p className="text-sm text-gray-500 mt-0.5">
						{balances.data
							? `${balances.data.totals.used} day(s) used · ${balances.data.totals.balance} remaining in FY ${formatLeaveYear(balances.data.year)} (Apr–Mar)`
							: 'Apply for leave and track your applications'}
					</p>
				</div>
				<div className="flex flex-col items-end gap-1">
					<Button
						type="button"
						size="sm"
						className="bg-[#64126D] hover:bg-[#52105a] text-white"
						onClick={openApply}
						disabled={applyBlockedReason !== null}
						aria-describedby={applyBlockedReason ? applyBlockedId : undefined}
						title={applyBlockedReason ?? undefined}
					>
						<PlusIcon className="w-4 h-4" aria-hidden />
						Apply for Leave
					</Button>
					{applyBlockedReason ? (
						<p
							id={applyBlockedId}
							className="max-w-72 text-right text-[11px] leading-snug text-gray-500"
						>
							{applyBlockedReason}
						</p>
					) : null}
				</div>
			</div>

			{/* Balance chips */}
			{balances.isLoading ? (
				<div className="flex gap-2" aria-busy>
					{[0, 1].map((i) => (
						<div
							key={i}
							className="h-16 flex-1 rounded-lg bg-gray-100 animate-pulse"
						/>
					))}
				</div>
			) : balances.isError ? (
				<ErrorNotice
					error={balances.error}
					action="balances"
					onRetry={() => balances.refetch()}
					retrying={balances.isFetching}
				/>
			) : (
				balanceTypes.length > 0 && (
					<div className="grid grid-cols-2 gap-2">
						{balanceTypes.map((type) => (
							<div
								key={type.id}
								className={cn(
									'rounded-lg border px-3 py-2.5 transition-colors',
									type.total > 0 && type.remaining === 0
										? 'border-red-200 bg-red-50'
										: 'border-purple-100 bg-purple-50/60'
								)}
							>
								<p className="text-[10px] font-bold text-gray-500 uppercase tracking-widest leading-none mb-1 truncate">
									{type.name}
								</p>
								<p className="text-xl font-extrabold leading-tight text-gray-900 tabular-nums">
									{type.remaining}
									<span className="text-xs font-semibold text-gray-400 ml-0.5">
										/ {type.total}
									</span>
								</p>
								{type.code === 'EL' && type.total === 0 ? (
									<p className="mt-0.5 text-[11px] text-gray-500">
										Added by an administrator
									</p>
								) : null}
							</div>
						))}
					</div>
				)
			)}

			{/* Application history */}
			<div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Dates</TableHead>
							<TableHead>Type</TableHead>
							<TableHead className="text-right">Days</TableHead>
							<TableHead>Reason</TableHead>
							<TableHead>Status</TableHead>
							<TableHead>Review</TableHead>
							<TableHead className="text-right">Actions</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{history.isLoading ? (
							<TableRow>
								<TableCell {...({ colSpan: 7 } as object)}>
									<p className="text-center text-sm text-gray-400 py-8">
										Loading your applications…
									</p>
								</TableCell>
							</TableRow>
						) : history.isError && applications.length === 0 ? (
							<TableRow>
								<TableCell {...({ colSpan: 7 } as object)}>
									<ErrorNotice
										error={history.error}
										action="history"
										onRetry={() => history.refetch()}
										retrying={history.isFetching}
									/>
								</TableCell>
							</TableRow>
						) : applications.length === 0 ? (
							<TableEmpty colSpan={7}>
								<span className="inline-flex items-center gap-1.5">
									<CalendarDaysIcon className="w-4 h-4" aria-hidden />
									No leave applications yet — click “Apply for Leave” to submit
									your first request.
								</span>
							</TableEmpty>
						) : (
							applications.map((app) => {
								const duration = actualDuration(app);
								const acknowledgedSandwich =
									app.sandwich_acknowledged_dates ?? [];
								return (
									<TableRow key={app.id}>
										<TableCell className="whitespace-nowrap text-sm font-medium text-gray-900">
											{formatDate(app.start_date)}
											{app.start_date !== app.end_date &&
												` – ${formatDate(app.end_date)}`}
											{Number(app.half_day) === 1 && (
												<span className="ml-1 text-[11px] text-gray-400">
													(half)
												</span>
											)}
										</TableCell>
										<TableCell className="whitespace-nowrap text-sm">
											{app.leave_type_name ?? app.leave_type_code}
											<span
												className={cn(
													'ml-1.5 inline-flex rounded-full px-1.5 py-0.5 text-[10px] font-semibold',
													Number(app.is_paid) === 1
														? 'bg-sky-100 text-sky-700'
														: 'bg-slate-100 text-slate-600'
												)}
											>
												{Number(app.is_paid) === 1 ? 'Paid' : 'Unpaid'}
											</span>
										</TableCell>
										<TableCell
											className="text-right tabular-nums text-sm"
											title={
												acknowledgedSandwich.length > 0
													? `Acknowledged Sandwich days: ${acknowledgedSandwich.join(', ')}`
													: undefined
											}
										>
											{duration.value}
											{duration.detail ? (
												<span className="mt-0.5 block text-[10px] font-normal text-gray-500">
													{duration.detail}
												</span>
											) : null}
										</TableCell>
										<TableCell
											className="max-w-56 truncate text-sm text-gray-600"
											title={app.reason ?? ''}
										>
											{app.reason ?? '—'}
										</TableCell>
										<TableCell>
											<span
												className={cn(
													'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize',
													STATUS_BADGE[app.status] ??
														'bg-slate-100 text-slate-700'
												)}
											>
												{app.status}
											</span>
										</TableCell>
										<TableCell className="text-xs text-gray-600 max-w-48">
											{app.status !== 'pending' ? (
												<span title={app.review_notes ?? ''}>
													{app.reviewer_name ?? '—'}
													{app.review_notes ? `: ${app.review_notes}` : ''}
												</span>
											) : (
												'—'
											)}
										</TableCell>
										<TableCell className="text-right">
											{app.status === 'pending' && (
												<button
													type="button"
													title="Withdraw application"
													aria-haspopup="dialog"
													disabled={withdrawMutation.isPending}
													onClick={() => setWithdrawTarget(app)}
													className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-gray-500 hover:text-red-600 hover:bg-red-50 transition-colors disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/40"
												>
													{withdrawMutation.isPending ? (
														<ArrowPathIcon
															className="h-3.5 w-3.5 animate-spin"
															aria-hidden
														/>
													) : (
														<TrashIcon className="h-3.5 w-3.5" aria-hidden />
													)}
													Withdraw
												</button>
											)}
										</TableCell>
									</TableRow>
								);
							})
						)}
					</TableBody>
				</Table>
			</div>

			{/* A failed next page must never hide the pages already loaded. */}
			{nextPageFailed ? (
				<ErrorNotice error={history.error} action="history" />
			) : null}

			{history.hasNextPage &&
				(!nextPageFailed || isRetryableError(history.error)) && (
					<div className="flex justify-center">
						<Button
							variant="outline"
							size="sm"
							disabled={history.isFetchingNextPage}
							onClick={() => history.fetchNextPage()}
						>
							{history.isFetchingNextPage ? (
								<ArrowPathIcon
									className="h-4 w-4 animate-spin mr-1"
									aria-hidden
								/>
							) : null}
							{nextPageFailed ? 'Retry loading more' : 'Load more'}
						</Button>
					</div>
				)}

			{/* Apply modal */}
			<Modal
				open={applyOpen}
				onClose={resetAndClose}
				title="Apply for Leave"
				size="md"
				dismissible={!applyMutation.isPending}
			>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault();
						submitApplication();
					}}
				>
					<FieldGroup label="Leave type" htmlFor={leaveTypeId} required>
						<Select
							id={leaveTypeId}
							value={form.leave_type_id}
							onChange={(e) =>
								setForm((f) => ({
									...f,
									leave_type_id: e.target.value,
									half_day: false,
								}))
							}
							required
						>
							<option value="">Select a leave type…</option>
							{leaveTypes.map((type) => (
								<option
									key={type.id}
									value={type.id}
									disabled={type.code === 'EL' && type.total === 0}
								>
									{type.name}
									{type.requires_balance ? ` (${type.remaining} left)` : ''}
								</option>
							))}
						</Select>
					</FieldGroup>

					{leaveTypes.length === 0 && balances.isLoading ? (
						<p role="status" className="text-xs text-gray-500">
							Loading leave types…
						</p>
					) : leaveTypes.length === 0 && balances.isError ? (
						<ErrorNotice
							error={balances.error}
							action="balances"
							onRetry={() => balances.refetch()}
							retrying={balances.isFetching}
						/>
					) : null}

					<div className="grid grid-cols-2 gap-3">
						<FieldGroup label="From" htmlFor={startDateId} required>
							<Input
								id={startDateId}
								type="date"
								value={form.start_date}
								min={today()}
								onChange={(e) => {
									const value = e.target.value;
									setSandwichAck(false);
									setForm((f) => ({
										...f,
										start_date: value,
										end_date: f.end_date < value ? value : f.end_date,
									}));
								}}
								required
							/>
						</FieldGroup>
						<FieldGroup label="To" htmlFor={endDateId} required>
							<Input
								id={endDateId}
								type="date"
								value={form.end_date}
								min={form.start_date || today()}
								onChange={(e) => {
									setSandwichAck(false);
									setForm((f) => ({ ...f, end_date: e.target.value }));
								}}
								required
							/>
						</FieldGroup>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<label className="inline-flex items-center gap-2 text-xs text-gray-600 cursor-pointer">
								<input
									type="checkbox"
									checked={form.half_day}
									disabled={!datesValid || form.start_date !== form.end_date}
									aria-describedby={
										form.start_date !== form.end_date
											? halfDayHintId
											: undefined
									}
									onChange={(e) => {
										setSandwichAck(false);
										setForm((f) => ({
											...f,
											half_day: e.target.checked,
										}));
									}}
									className="rounded border-gray-300 text-[#64126D] focus:ring-[#64126D]"
								/>
								Half day
							</label>
							{form.start_date !== form.end_date ? (
								<p
									id={halfDayHintId}
									className="mt-1 text-[11px] text-gray-500"
								>
									Half day applies only when From and To are the same date.
								</p>
							) : null}
						</div>
						<p
							role="status"
							aria-live="polite"
							className={cn(
								'text-xs font-semibold px-2 py-1 rounded-full tabular-nums',
								previewDuration !== null && previewDuration > 0
									? 'bg-purple-50 text-[#64126D]'
									: 'bg-gray-100 text-gray-400'
							)}
						>
							Duration:{' '}
							{previewQuery.isFetching
								? 'Checking…'
								: previewQuery.isError
									? '—'
									: previewDuration !== null
										? formatDuration(previewDuration)
										: '—'}
						</p>
					</div>

					{!datesValid ? (
						<p className="text-xs text-amber-700" role="alert">
							Choose a valid start and end date.
						</p>
					) : null}

					{previewQuery.isError ? (
						<ErrorNotice
							error={previewQuery.error}
							action="preview"
							onRetry={() => previewQuery.refetch()}
							retrying={previewQuery.isFetching}
							retryLabel="Check dates again"
						/>
					) : null}

					{previewQuery.isSuccess &&
					previewDuration !== null &&
					previewDuration <= 0 ? (
						<p className="text-xs text-amber-700" role="alert">
							This range has no billable working days (Weekly Off or Holiday
							only).
						</p>
					) : null}

					<FieldGroup label="Reason" htmlFor={reasonId} required>
						<Textarea
							id={reasonId}
							rows={3}
							value={form.reason}
							onChange={(e) =>
								setForm((f) => ({ ...f, reason: e.target.value }))
							}
							placeholder="Briefly describe the reason for your leave…"
							required
						/>
					</FieldGroup>

					{sandwichDates.length > 0 && (
						<div
							role="alert"
							className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800"
						>
							<p className="font-semibold">
								Sandwich applies: {sandwichDates.length} extra day
								{sandwichDates.length === 1 ? '' : 's'} (
								{sandwichDates.join(', ')}) will be deducted in addition to{' '}
								{previewDuration !== null
									? formatDuration(previewDuration)
									: 'the working days'}{' '}
								billed.
							</p>
							<label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
								<input
									id={sandwichAckId}
									type="checkbox"
									checked={sandwichAck}
									onChange={(e) => setSandwichAck(e.target.checked)}
									className="rounded border-amber-300 text-[#64126D] focus:ring-[#64126D]"
								/>
								I acknowledge {sandwichDates.length} extra day
								{sandwichDates.length === 1 ? '' : 's'} will be deducted
							</label>
						</div>
					)}

					{previewUnpaidDays > 0 && (
						<div
							role="alert"
							className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800"
						>
							<p className="font-semibold">
								{formatDays(previewUnpaidDays)} of these days{' '}
								{previewUnpaidDays === 1 ? 'is' : 'are'} more than your balance
								and will be unpaid if approved.
							</p>
							<p className="mt-1 text-xs">
								The estimate counts only leave approved so far.
							</p>
						</div>
					)}

					{applyMutation.isError ? (
						<div className="space-y-1">
							<ErrorNotice error={applyMutation.error} action="apply" />
							{applyPreviewConflict ? (
								<p className="text-xs text-amber-700">
									The server re-checked your dates. Review the Sandwich days and
									acknowledge them again before resubmitting.
								</p>
							) : null}
						</div>
					) : null}

					<div className="flex justify-end gap-2 pt-1">
						<Button
							type="button"
							variant="outline"
							onClick={resetAndClose}
							disabled={applyMutation.isPending}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!canSubmit}
							loading={applyMutation.isPending}
							className="bg-[#64126D] hover:bg-[#52105a] text-white disabled:opacity-50"
						>
							{applyMutation.isPending ? null : (
								<CalendarDaysIcon className="h-4 w-4" aria-hidden />
							)}
							Submit Application
						</Button>
					</div>
				</form>
			</Modal>

			{/* Withdraw confirmation */}
			<Modal
				open={withdrawTarget !== null}
				onClose={closeWithdraw}
				title="Withdraw Leave Application"
				size="sm"
				dismissible={!withdrawMutation.isPending}
			>
				<div className="space-y-3">
					<p className="text-sm text-gray-600">
						Withdraw{' '}
						<strong>
							{withdrawTarget?.leave_type_name ??
								withdrawTarget?.leave_type_code ??
								'this'}
						</strong>{' '}
						leave for{' '}
						<strong>
							{withdrawTarget
								? `${formatDate(withdrawTarget.start_date)}${
										withdrawTarget.start_date !== withdrawTarget.end_date
											? ` – ${formatDate(withdrawTarget.end_date)}`
											: ''
									}`
								: ''}
						</strong>
						? This cannot be undone.
					</p>
					{withdrawMutation.isError ? (
						<ErrorNotice error={withdrawMutation.error} action="withdraw" />
					) : null}
					<div className="flex justify-end gap-2">
						<Button
							ref={cancelWithdrawRef}
							variant="outline"
							onClick={closeWithdraw}
							disabled={withdrawMutation.isPending}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							disabled={withdrawMutation.isPending}
							loading={withdrawMutation.isPending}
							onClick={() => {
								if (withdrawTarget) {
									withdrawMutation.mutate(withdrawTarget.id);
								}
							}}
						>
							Withdraw Application
						</Button>
					</div>
				</div>
			</Modal>
		</div>
	);
}
