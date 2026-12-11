'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import {
	ArrowPathIcon,
	ExclamationCircleIcon,
	UserCircleIcon,
} from '@heroicons/react/24/outline';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import { mul, toNumber } from '@/lib/money';
import type { SalaryTimelineAgreementDto } from '@/lib/salary-profile-commands';
import {
	SalaryProfileRequestError,
	useSalaryCommand,
	useSalaryProfileTimeline,
} from '@/hooks/useSalaryProfiles';
import { SalaryProfileFields } from '@/components/salary-profiles/SalaryProfileFields';
import { SalaryProfileHistory } from '@/components/salary-profiles/SalaryProfileHistory';
import { PayrollAgreementsPanel } from '@/components/salary-profiles/PayrollAgreementsPanel';
import { StatutoryPayrollEvidencePanel } from '@/components/salary-profiles/StatutoryPayrollEvidencePanel';
import { useUnsavedNavigationGuard } from '@/components/salary-profiles/useUnsavedNavigationGuard';
import {
	UNSAVED_SALARY_MESSAGE,
	agreementKey,
	buildCancelCommandInput,
	buildSalaryCommandInput,
	canCreateInitial,
	createEmptyDraft,
	createStartFor,
	defaultViewedKey,
	draftFromAgreement,
	draftIsDirty,
	durationLabel,
	findAgreement,
	displayDate,
	displayMonth,
	mergeReloadedDraft,
	revisionStartFor,
	reviewRows,
	statusLabel,
	todayInput,
	validateSalaryDraft,
	type SalaryDraft,
	type SalaryOperation,
} from '@/components/salary-profiles/salary-profile-form';

interface EditingState {
	operation: SalaryOperation;
	agreementId: number | null;
	expectedVersion: number;
	baseDraft: SalaryDraft;
}

const DEFAULT_DIRECTORY_HREF = '/admin/payroll/salary-profiles';

const FIELD_CLASS =
	'rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60';

const PRIMARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

const SECONDARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg border border-input bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

const DANGER_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

function DetailRow({ label, value }: { label: ReactNode; value: ReactNode }) {
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
			<dt className="min-w-0 text-muted-foreground">{label}</dt>
			<dd className="min-w-0 break-words text-right font-medium text-foreground">
				{value}
			</dd>
		</div>
	);
}

const OPERATION_LABELS: Record<SalaryOperation, string> = {
	'create-initial': 'new agreement',
	correct: 'correction',
	revise: 'revision',
};

function operationCopy(operation: SalaryOperation, agreementId: number | null) {
	switch (operation) {
		case 'create-initial':
			return 'This creates the first dated salary agreement. It does not convert recorded legacy terms.';
		case 'revise':
			return 'This revision keeps the previous agreement and creates a dated successor. The previous terms remain readable.';
		default:
			return `This correction keeps agreement #${agreementId ?? ''} and records the before and after terms in the audit log.`;
	}
}

function useUnsavedSalaryGuard(
	dirty: boolean,
	message: string,
	confirmedLeave: (href: string) => void
) {
	useEffect(() => {
		if (!dirty) return;

		const handleBeforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = message;
			return message;
		};

		// App leave controls live outside this component (Navbar, Sidebar and
		// ordinary Links). A capture-phase click listener covers them without
		// editing those owners' files. Browser reload/close/address-bar
		// navigation is covered by beforeunload; the SPA Back gesture is covered
		// by the unsaved-navigation guard's sentinel.
		const handleDocumentClick = (event: MouseEvent) => {
			if (
				event.defaultPrevented ||
				event.button !== 0 ||
				event.metaKey ||
				event.ctrlKey ||
				event.shiftKey ||
				event.altKey
			) {
				return;
			}
			const target = event.target;
			if (!(target instanceof Element)) return;
			const anchor = target.closest('a[href]');
			if (!(anchor instanceof HTMLAnchorElement)) return;
			if (anchor.target && anchor.target !== '_self') return;
			if (anchor.hasAttribute('download')) return;
			const url = new URL(anchor.href, window.location.href);
			if (url.origin !== window.location.origin) return;
			if (
				url.pathname === window.location.pathname &&
				url.search === window.location.search
			) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			if (window.confirm(message)) {
				confirmedLeave(`${url.pathname}${url.search}${url.hash}`);
			}
		};

		window.addEventListener('beforeunload', handleBeforeUnload);
		document.addEventListener('click', handleDocumentClick, true);
		return () => {
			window.removeEventListener('beforeunload', handleBeforeUnload);
			document.removeEventListener('click', handleDocumentClick, true);
		};
	}, [dirty, message, confirmedLeave]);
}

export interface SalaryProfileEditorProps {
	employeeId: number;
	initialDate?: string;
	directoryHref?: string;
}

/**
 * Full-page Salary Profile editor (#444).
 *
 * The draft is separate from Timestamp query data: a background timeline read
 * never resets edited values, and a failed save keeps every entered value. The
 * expected timeline version is captured when an edit starts, so a conflict is
 * reported instead of silently overwriting another operator's change.
 */
export function SalaryProfileEditor({
	employeeId,
	initialDate,
	directoryHref = DEFAULT_DIRECTORY_HREF,
}: SalaryProfileEditorProps) {
	const validEmployeeId = Number.isInteger(employeeId) && employeeId > 0;
	const [asOf, setAsOf] = useState(() => initialDate ?? todayInput());
	const [dateInput, setDateInput] = useState(asOf);
	const [viewedKey, setViewedKey] = useState<string | null>(null);
	const [editing, setEditing] = useState<EditingState | null>(null);
	const [draft, setDraft] = useState<SalaryDraft | null>(null);
	const [reviewing, setReviewing] = useState(false);
	const [reloading, setReloading] = useState(false);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [submitError, setSubmitError] =
		useState<SalaryProfileRequestError | null>(null);
	const [status, setStatus] = useState('');
	const [cancelTarget, setCancelTarget] =
		useState<SalaryTimelineAgreementDto | null>(null);
	const [cancelReason, setCancelReason] = useState('');
	const [cancelValidation, setCancelValidation] = useState('');
	const [cancelError, setCancelError] = useState('');
	const formRef = useRef<HTMLDivElement>(null);
	const reviewRef = useRef<HTMLElement>(null);
	const termsHeadingRef = useRef<HTMLHeadingElement>(null);

	const timelineQuery = useSalaryProfileTimeline(
		employeeId,
		asOf,
		validEmployeeId && Boolean(asOf)
	);
	const timeline = timelineQuery.data?.data ?? null;
	const command = useSalaryCommand();

	const defaultKey = timeline ? defaultViewedKey(timeline) : null;
	const viewedAgreement = timeline
		? (findAgreement(timeline, viewedKey) ??
			findAgreement(timeline, defaultKey))
		: null;
	const viewDraft = useMemo(
		() =>
			timeline
				? viewedAgreement
					? draftFromAgreement(viewedAgreement)
					: createEmptyDraft(createStartFor(timeline))
				: null,
		[timeline, viewedAgreement]
	);
	const activeDraft = editing ? draft : viewDraft;
	const canUpdate = timeline?.permissions.can_update ?? false;
	const canCreate = Boolean(
		timeline &&
		canUpdate &&
		!timeline.use.unknown_history &&
		canCreateInitial(timeline)
	);
	const isDirty = Boolean(
		editing && draft && draftIsDirty(draft, editing.baseDraft)
	);
	const busy = command.isPending;
	const reviewLocked = reviewing || busy || reloading;
	const leaveGuard = useUnsavedNavigationGuard(isDirty, directoryHref);
	const leaveStayRef = useRef<HTMLButtonElement>(null);
	const leaveReturnFocusRef = useRef<HTMLElement | null>(null);

	useUnsavedSalaryGuard(isDirty, UNSAVED_SALARY_MESSAGE, leaveGuard.leaveFor);

	useEffect(() => {
		if (reviewing) reviewRef.current?.focus();
	}, [reviewing]);

	useEffect(() => {
		if (leaveGuard.promptOpen) {
			leaveReturnFocusRef.current =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			leaveStayRef.current?.focus();
			return;
		}
		const previous = leaveReturnFocusRef.current;
		leaveReturnFocusRef.current = null;
		previous?.focus();
	}, [leaveGuard.promptOpen]);

	const updateDraft = useCallback(
		(patch: Partial<SalaryDraft>) => {
			if (reviewLocked) return;
			setDraft((previous) => {
				if (!previous) return previous;
				const next = { ...previous, ...patch };
				if ('loan_amount_per_month' in patch || 'loan_no_of_months' in patch) {
					const emi = next.loan_amount_per_month.trim();
					const months = next.loan_no_of_months.trim();
					next.loan_total_amount =
						/^\d+(\.\d{1,4})?$/.test(emi) && /^\d+$/.test(months)
							? String(toNumber(mul(emi, months)))
							: '';
				}
				return next;
			});
			setErrors((previous) => {
				if (Object.keys(previous).length === 0) return previous;
				const next = { ...previous };
				for (const key of Object.keys(patch)) delete next[key];
				return next;
			});
		},
		[reviewLocked]
	);

	const updateOverride = useCallback(
		(key: string, value: string) => {
			if (reviewLocked) return;
			setDraft((previous) => {
				if (!previous) return previous;
				const overrides = { ...previous.overrides };
				if (value === '') delete overrides[key];
				else overrides[key] = value;
				return { ...previous, overrides };
			});
			setErrors((previous) => {
				const errorKey = `override_${key}`;
				if (!(errorKey in previous) && !('overrides' in previous))
					return previous;
				const next = { ...previous };
				delete next[errorKey];
				delete next.overrides;
				return next;
			});
		},
		[reviewLocked]
	);

	const resetEditing = useCallback(() => {
		setEditing(null);
		setDraft(null);
		setReviewing(false);
		setErrors({});
		setSubmitError(null);
	}, []);

	const attemptLeave = useCallback(
		(href: string) => {
			if (isDirty && !window.confirm(UNSAVED_SALARY_MESSAGE)) return;
			leaveGuard.leaveFor(href);
		},
		[isDirty, leaveGuard]
	);

	const begin = useCallback(
		(operation: SalaryOperation, agreement?: SalaryTimelineAgreementDto) => {
			if (!timeline) return;
			const base = agreement
				? draftFromAgreement(agreement)
				: createEmptyDraft(createStartFor(timeline));
			const startDate =
				operation === 'revise' && agreement
					? revisionStartFor(agreement, timeline.server_date)
					: base.effective_from;
			setEditing({
				operation,
				agreementId: agreement?.agreement_id ?? null,
				expectedVersion: timeline.timeline_version,
				baseDraft: base,
			});
			setDraft({ ...base, effective_from: startDate });
			setReviewing(false);
			setErrors({});
			setSubmitError(null);
			setStatus('');
			setCancelTarget(null);
			setCancelError('');
			setCancelValidation('');
			if (agreement) setViewedKey(agreementKey(agreement));
		},
		[timeline]
	);

	const requestBegin = useCallback(
		(operation: SalaryOperation, agreement?: SalaryTimelineAgreementDto) => {
			if (reviewLocked) return;
			if (editing && isDirty && !window.confirm(UNSAVED_SALARY_MESSAGE)) {
				return;
			}
			begin(operation, agreement);
		},
		[begin, editing, isDirty, reviewLocked]
	);

	const requestView = useCallback(
		(agreement: SalaryTimelineAgreementDto) => {
			if (reviewLocked) return;
			if (editing) {
				if (isDirty && !window.confirm(UNSAVED_SALARY_MESSAGE)) return;
				resetEditing();
			}
			setViewedKey(agreementKey(agreement));
			window.requestAnimationFrame(() => {
				const heading = termsHeadingRef.current;
				if (!heading) return;
				heading.focus({ preventScroll: true });
				heading.scrollIntoView({ block: 'start' });
			});
		},
		[editing, isDirty, resetEditing, reviewLocked]
	);

	const requestCancel = useCallback(
		(agreement: SalaryTimelineAgreementDto) => {
			if (reviewLocked) return;
			if (editing) {
				if (isDirty && !window.confirm(UNSAVED_SALARY_MESSAGE)) return;
				resetEditing();
			}
			setCancelTarget(agreement);
			setCancelReason('');
			setCancelValidation('');
			setCancelError('');
			setStatus('');
		},
		[editing, isDirty, resetEditing, reviewLocked]
	);

	const requestReview = useCallback(() => {
		if (!editing || !draft || reviewLocked) return;
		const validation = validateSalaryDraft(draft, editing.operation);
		setErrors(validation.errors);
		setSubmitError(null);
		if (!validation.ok) {
			setReviewing(false);
			window.setTimeout(() => {
				formRef.current
					?.querySelector<HTMLElement>('[aria-invalid="true"]')
					?.focus();
			}, 0);
			return;
		}
		setReviewing(true);
	}, [draft, editing, reviewLocked]);

	const successMessage = useCallback((operation: SalaryOperation) => {
		switch (operation) {
			case 'create-initial':
				return 'Salary Profile created.';
			case 'revise':
				return 'Salary revision saved. The previous agreement is retained and remains readable.';
			default:
				return 'Agreement corrected. The same agreement identity now holds the corrected terms.';
		}
	}, []);

	const save = useCallback(async () => {
		if (!editing || !draft || command.isPending || reloading) return;
		const validation = validateSalaryDraft(draft, editing.operation);
		if (!validation.ok) {
			setErrors(validation.errors);
			setReviewing(false);
			return;
		}
		setErrors({});
		setSubmitError(null);
		setStatus('');
		const input = buildSalaryCommandInput({
			operation: editing.operation,
			employeeId,
			agreementId: editing.agreementId,
			expectedVersion: editing.expectedVersion,
			draft,
			baseDraft: editing.baseDraft,
		});
		try {
			const result = await command.mutateAsync(input);
			setStatus(successMessage(input.operation));
			setViewedKey(`employee_salary_profile:${result.agreement_id}`);
			resetEditing();
		} catch (error) {
			setSubmitError(
				error instanceof SalaryProfileRequestError
					? error
					: new SalaryProfileRequestError(
							error instanceof Error ? error.message : 'Salary save failed',
							0,
							null,
							null
						)
			);
		}
	}, [
		command,
		draft,
		editing,
		employeeId,
		reloading,
		resetEditing,
		successMessage,
	]);

	const reloadLatest = useCallback(async () => {
		if (!editing || !draft || command.isPending || reloading) return;
		setReloading(true);
		try {
			const result = await timelineQuery.refetch();
			if (result.error) {
				setSubmitError(
					new SalaryProfileRequestError(
						result.error.message,
						0,
						'reload_failed',
						null
					)
				);
				return;
			}
			const fresh = result.data?.data;
			if (!fresh) {
				setSubmitError(
					new SalaryProfileRequestError(
						'The latest salary terms could not be loaded.',
						0,
						'reload_failed',
						null
					)
				);
				return;
			}
			if (fresh.timeline_version < editing.expectedVersion) {
				setSubmitError(
					new SalaryProfileRequestError(
						'The read returned an older timeline version. Nothing was replaced; try again.',
						0,
						'reload_failed',
						null
					)
				);
				return;
			}

			const operation = editing.operation;
			const latest =
				editing.agreementId !== null
					? (fresh.agreements.find(
							(agreement) =>
								agreement.agreement_source === 'employee_salary_profile' &&
								agreement.agreement_id === editing.agreementId
						) ?? null)
					: null;
			let actionAllowed: boolean;
			if (operation === 'create-initial') {
				actionAllowed =
					fresh.permissions.can_update &&
					!fresh.use.unknown_history &&
					canCreateInitial(fresh);
			} else {
				actionAllowed = Boolean(
					latest &&
					fresh.permissions.can_update &&
					latest.actions.includes(operation)
				);
			}
			if (!actionAllowed) {
				setReviewing(false);
				setSubmitError(
					new SalaryProfileRequestError(
						`The latest timeline no longer allows this ${OPERATION_LABELS[operation]}. Your draft is kept; nothing was overwritten.`,
						409,
						'action_unavailable',
						null
					)
				);
				return;
			}

			const latestDraft = latest
				? draftFromAgreement(latest)
				: createEmptyDraft(createStartFor(fresh));
			const merged = mergeReloadedDraft(editing.baseDraft, draft, latestDraft);
			setDraft(merged);
			setEditing({
				...editing,
				expectedVersion: fresh.timeline_version,
				baseDraft: latestDraft,
			});
			setReviewing(false);
			setErrors({});
			setSubmitError(null);
			setStatus(
				'Latest terms loaded. Your edits were kept; untouched fields now show the latest server values. Review before saving.'
			);
		} catch (error) {
			setSubmitError(
				new SalaryProfileRequestError(
					error instanceof Error
						? error.message
						: 'The latest salary terms could not be loaded.',
					0,
					'reload_failed',
					null
				)
			);
		} finally {
			setReloading(false);
		}
	}, [command.isPending, draft, editing, reloading, timelineQuery]);

	const confirmCancellation = useCallback(async () => {
		if (!cancelTarget || !timeline || command.isPending) return;
		if (cancelReason.trim() === '') {
			setCancelValidation('Enter a cancellation reason');
			return;
		}
		setCancelValidation('');
		setCancelError('');
		try {
			const result = await command.mutateAsync(
				buildCancelCommandInput({
					employeeId,
					agreementId: cancelTarget.agreement_id,
					expectedVersion: timeline.timeline_version,
					reason: cancelReason,
				})
			);
			setStatus(
				`Scheduled agreement #${result.agreement_id} cancelled. The predecessor coverage is restored and the cancelled row is retained.`
			);
			setCancelTarget(null);
			setCancelReason('');
			setViewedKey(null);
			await timelineQuery.refetch();
		} catch (error) {
			setCancelError(
				error instanceof Error ? error.message : 'Cancellation failed'
			);
		}
	}, [
		cancelReason,
		cancelTarget,
		command,
		employeeId,
		timeline,
		timelineQuery,
	]);

	if (!validEmployeeId) {
		return (
			<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
				<section
					role="alert"
					className="max-w-xl rounded-xl border border-red-200 bg-card p-6"
				>
					<h1 className="text-lg font-semibold text-foreground">
						This salary profile link is invalid
					</h1>
					<p className="mt-2 text-sm text-muted-foreground">
						The Employee identifier in the address is not a valid Employee id.
					</p>
					<Link
						href={directoryHref}
						className="mt-4 inline-block text-sm font-medium text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						Back to Salary Profiles
					</Link>
				</section>
			</div>
		);
	}

	if (timelineQuery.isPending) {
		return (
			<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
				<p role="status" className="text-sm text-muted-foreground">
					Loading salary profile…
				</p>
			</div>
		);
	}

	if (!timeline) {
		return (
			<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
				<section
					role="alert"
					className="max-w-xl rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"
				>
					<div className="flex items-start gap-2">
						<ExclamationCircleIcon className="mt-0.5 h-5 w-5 flex-shrink-0" />
						<div>
							<p>Unable to load this salary profile.</p>
							{timelineQuery.isError && (
								<p className="mt-1">{timelineQuery.error?.message}</p>
							)}
						</div>
					</div>
					<div className="mt-3 flex flex-wrap gap-2">
						<button
							type="button"
							onClick={() => void timelineQuery.refetch()}
							className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-red-300 bg-card px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
						>
							<ArrowPathIcon className="h-4 w-4" />
							Retry
						</button>
						<Link
							href={directoryHref}
							className={cn(
								'inline-flex min-h-10 items-center',
								SECONDARY_BUTTON
							)}
						>
							Back to Salary Profiles
						</Link>
					</div>
				</section>
			</div>
		);
	}

	const employee = timeline.employee;
	const reviewLabel =
		editing?.operation === 'create-initial'
			? 'Review new salary agreement'
			: editing?.operation === 'revise'
				? 'Review salary revision'
				: 'Review salary correction';
	const rows = editing && draft ? reviewRows(editing.baseDraft, draft) : [];
	const hasChanges =
		!editing || editing.operation !== 'correct' || isDirty || rows.length > 0;
	const termsStatus = editing
		? `Editing: ${OPERATION_LABELS[editing.operation]}`
		: viewedAgreement
			? `Viewing agreement #${viewedAgreement.agreement_id} · read-only`
			: 'Read-only.';

	const referenceRows: Array<{ label: string; value: string }> = [];
	if (viewedAgreement) {
		const amounts = viewedAgreement.legacy_amounts;
		const settings = viewedAgreement.settings;
		if (amounts.gross_salary !== null) {
			referenceRows.push({
				label: 'Recorded gross salary',
				value: formatCurrency(amounts.gross_salary),
			});
		}
		if (amounts.gross !== null) {
			referenceRows.push({
				label: 'Recorded gross',
				value: formatCurrency(amounts.gross),
			});
		}
		if (amounts.contract_amount !== null) {
			referenceRows.push({
				label: 'Recorded Contract amount',
				value: formatCurrency(amounts.contract_amount),
			});
		}
		if (amounts.contract_duration) {
			referenceRows.push({
				label: 'Recorded Contract duration',
				value: durationLabel(amounts.contract_duration),
			});
		}
		if (amounts.contract_end_date) {
			referenceRows.push({
				label: 'Recorded Contract end date',
				value: displayDate(amounts.contract_end_date),
			});
		}
		for (const [key, label] of [
			['hourly_rate', 'Stored hourly rate (reference only)'],
			['daily_rate', 'Stored daily rate (reference only)'],
			['basic_plus_da', 'Stored Basic + DA (legacy combined)'],
			['lumpsum_amount', 'Stored Lumpsum amount (reference only)'],
		] as const) {
			if (settings[key] !== undefined && settings[key] !== null) {
				referenceRows.push({
					label,
					value: formatCurrency(settings[key]),
				});
			}
		}
		if (
			typeof settings.lumpsum_description === 'string' &&
			settings.lumpsum_description
		) {
			referenceRows.push({
				label: 'Stored Lumpsum description',
				value: settings.lumpsum_description,
			});
		}
	}

	return (
		<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
			<button
				type="button"
				onClick={() => attemptLeave(directoryHref)}
				className="mb-3 inline-flex min-h-10 items-center gap-1 rounded text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
			>
				<span aria-hidden="true">←</span> Back to Salary Profiles
			</button>

			<header className="mb-5">
				<div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
					<div className="min-w-0">
						<h1 className="flex min-w-0 flex-wrap items-center gap-2 text-2xl font-bold text-foreground">
							<UserCircleIcon className="h-7 w-7 flex-shrink-0 text-primary" />
							{employee.full_name}
						</h1>
						<p className="mt-1 text-sm text-muted-foreground">
							{employee.employee_code}
							{employee.department ? ` · ${employee.department}` : ''}
							{employee.position ? ` · ${employee.position}` : ''}
						</p>
						<p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
							<span>
								Employee Type (directory category):{' '}
								<span>{employee.employee_type || 'Not set'}</span>
							</span>
							<span>
								Status: <span>{statusLabel(employee.status)}</span>
							</span>
							<span>
								Employment start:{' '}
								{displayDate(
									employee.employment_start ??
										employee.joining_date ??
										employee.hire_date
								)}
							</span>
						</p>
					</div>

					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (!reviewLocked && dateInput && dateInput !== asOf) {
								setAsOf(dateInput);
								if (!editing) setViewedKey(null);
							}
						}}
					>
						<label
							htmlFor="salary-timeline-date"
							className="mb-1 block text-sm font-medium text-foreground"
						>
							Agreements as of
						</label>
						<div className="flex flex-wrap items-end gap-2">
							<input
								id="salary-timeline-date"
								type="date"
								required
								disabled={reviewLocked}
								value={dateInput}
								onChange={(event) => setDateInput(event.target.value)}
								className={FIELD_CLASS}
							/>
							<button
								type="submit"
								className={SECONDARY_BUTTON}
								disabled={reviewLocked || !dateInput || dateInput === asOf}
							>
								Apply date
							</button>
						</div>
					</form>
				</div>

				{timelineQuery.isFetching && (
					<p role="status" className="mt-2 text-xs text-muted-foreground">
						Refreshing latest terms…
					</p>
				)}
				{timelineQuery.isError && !submitError && (
					<p
						role="alert"
						className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
					>
						The latest terms could not be refreshed. The last loaded terms stay
						visible and your draft is kept.
					</p>
				)}
				{!canUpdate && (
					<p className="mt-2 text-sm text-muted-foreground">
						Your role can read salary profiles but cannot change them.
					</p>
				)}
				{timeline.use.unknown_history && (
					<p
						role="alert"
						className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
					>
						Known prior payroll use has no provable month or agreement. Timeline
						writes are blocked until that history is reviewed; recorded terms
						are shown read-only.
					</p>
				)}
				{timeline.use.ambiguous && !timeline.use.unknown_history && (
					<p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
						Some prior payroll use is ambiguous. Writes that would change the
						protected month are rejected; review the agreement history below.
					</p>
				)}
			</header>

			{status && (
				<p
					role="status"
					className="mb-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800"
				>
					{status}
				</p>
			)}

			{leaveGuard.promptOpen && (
				<section
					role="dialog"
					aria-labelledby="salary-unsaved-heading"
					aria-describedby="salary-leave-description"
					onKeyDown={(event) => {
						if (event.key === 'Escape') {
							event.preventDefault();
							leaveGuard.stay();
						}
					}}
					className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4"
				>
					<h2
						id="salary-unsaved-heading"
						className="text-lg font-semibold text-foreground"
					>
						Unsaved salary changes
					</h2>
					<p
						id="salary-leave-description"
						className="mt-1 text-sm text-foreground"
					>
						The browser Back button would discard this draft. Stay to keep
						editing, or discard the draft and return to the previous page.
					</p>
					<div className="mt-3 flex flex-wrap gap-2">
						<button
							ref={leaveStayRef}
							type="button"
							onClick={leaveGuard.stay}
							className={PRIMARY_BUTTON}
						>
							Stay
						</button>
						<button
							type="button"
							onClick={leaveGuard.discard}
							className={SECONDARY_BUTTON}
						>
							Discard
						</button>
					</div>
				</section>
			)}

			{cancelTarget && (
				<section
					aria-labelledby="salary-cancel-heading"
					className="mb-4 rounded-xl border border-red-200 bg-card p-4"
				>
					<h2
						id="salary-cancel-heading"
						className="text-lg font-semibold text-foreground"
					>
						Cancel scheduled agreement
					</h2>
					<p className="mt-1 text-sm text-muted-foreground">
						This retains the scheduled agreement as Cancelled, records the
						reason in the audit log, and reconnects the predecessor&apos;s
						coverage. It is not a hard delete.
					</p>
					<div className="mt-3 max-w-xl">
						<label
							htmlFor="salary-cancel-reason"
							className="mb-1 block text-sm font-medium text-foreground"
						>
							Cancellation reason
						</label>
						<textarea
							id="salary-cancel-reason"
							rows={3}
							maxLength={255}
							value={cancelReason}
							disabled={busy}
							onChange={(event) => setCancelReason(event.target.value)}
							aria-invalid={Boolean(cancelValidation)}
							aria-describedby={
								cancelValidation ? 'salary-cancel-error' : undefined
							}
							className={cn('w-full', FIELD_CLASS)}
						/>
						{cancelValidation && (
							<p
								id="salary-cancel-error"
								className="mt-1 text-xs font-medium text-red-700"
							>
								{cancelValidation}
							</p>
						)}
						{cancelError && (
							<p role="alert" className="mt-1 text-xs text-red-800">
								{cancelError}
							</p>
						)}
					</div>
					<div className="mt-3 flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() => void confirmCancellation()}
							className={DANGER_BUTTON}
						>
							{busy ? 'Cancelling…' : 'Confirm cancellation'}
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => {
								setCancelTarget(null);
								setCancelReason('');
								setCancelValidation('');
								setCancelError('');
							}}
							className={SECONDARY_BUTTON}
						>
							Keep agreement
						</button>
					</div>
				</section>
			)}

			<div className="mb-4 flex flex-wrap items-center gap-2">
				{canCreate && (
					<button
						type="button"
						disabled={reviewLocked}
						onClick={() => requestBegin('create-initial')}
						className={PRIMARY_BUTTON}
					>
						Create Salary Profile
					</button>
				)}
				{canCreate &&
					timeline.agreements.some(
						(agreement) => agreement.agreement_source === 'salary_structures'
					) && (
						<p className="text-xs text-amber-800">
							Legacy terms stay read-only. A new Salary Profile starts at the
							selected monthly boundary; earlier periods keep the recorded
							legacy terms. The joining-date exception does not apply once
							legacy or payroll history exists.
						</p>
					)}
			</div>

			<div className="space-y-4">
				<SalaryProfileHistory
					timeline={timeline}
					selectedKey={viewedAgreement ? agreementKey(viewedAgreement) : null}
					busy={reviewLocked}
					onView={requestView}
					onCorrect={(agreement) => requestBegin('correct', agreement)}
					onRevise={(agreement) => requestBegin('revise', agreement)}
					onCancel={requestCancel}
				/>

				<PayrollAgreementsPanel employeeId={employeeId} />

				<StatutoryPayrollEvidencePanel employeeId={employeeId} />

				{timeline.agreements.length === 0 && (
					<section className="rounded-xl border border-amber-200 bg-amber-50 p-4">
						<h2 className="text-lg font-semibold text-foreground">
							No salary agreement
						</h2>
						<p className="mt-1 text-sm text-foreground">
							No agreement covers {displayDate(timeline.as_of)}. Payroll cannot
							price this month until a Salary Profile exists. A first agreement
							may start on the verified joining date.
						</p>
					</section>
				)}
			</div>

			<div className="mt-4">
				<div ref={formRef} className="min-w-0">
					<section aria-labelledby="salary-terms-heading" className="min-w-0">
						<div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
							<h2
								ref={termsHeadingRef}
								id="salary-terms-heading"
								tabIndex={-1}
								aria-describedby="salary-terms-status"
								className="scroll-mt-4 text-lg font-semibold text-foreground"
							>
								Agreement terms
							</h2>
							<p
								id="salary-terms-status"
								className="min-w-0 break-words text-xs text-muted-foreground"
							>
								{termsStatus}
							</p>
						</div>

						{activeDraft && (
							<SalaryProfileFields
								draft={activeDraft}
								errors={editing ? errors : {}}
								disabled={!editing || reviewLocked}
								effectiveKind={
									editing?.operation === 'revise' ? 'month' : 'date'
								}
								effectiveLabel={
									editing?.operation === 'revise'
										? 'Revisions start month'
										: 'Effective from'
								}
								onChange={updateDraft}
								onOverrideChange={updateOverride}
							/>
						)}

						{submitError && (
							<div
								role="alert"
								className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
							>
								<p className="font-semibold">
									{submitError.code === 'stale_version'
										? 'This salary timeline changed since you opened it.'
										: submitError.code === 'used' ||
											  submitError.code === 'protected'
											? 'Payroll use protects these terms.'
											: submitError.code === 'ambiguous_history'
												? 'Prior payroll use is ambiguous.'
												: submitError.code === 'action_unavailable'
													? 'This action is no longer available on the latest timeline.'
													: submitError.code === 'reload_failed'
														? 'The latest salary terms could not be loaded.'
														: 'The salary change was not saved.'}
								</p>
								<p className="mt-1">{submitError.message}</p>
								{submitError.details?.actual_version !== undefined && (
									<p className="mt-1 text-xs">
										Expected version{' '}
										{String(submitError.details?.expected_version ?? '')},
										latest version {String(submitError.details?.actual_version)}
										.
									</p>
								)}
								<p className="mt-1 text-xs">
									Your entered values are kept. Nothing was overwritten.
								</p>
								<button
									type="button"
									disabled={busy || reloading}
									onClick={() => void reloadLatest()}
									className="mt-2 inline-flex min-h-10 items-center gap-2 rounded-lg border border-red-300 bg-card px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50"
								>
									<ArrowPathIcon className="h-4 w-4" />
									{reloading ? 'Reloading…' : 'Reload latest terms'}
								</button>
							</div>
						)}

						{editing && (
							<div className="mt-4 border-t border-border pt-4">
								{reviewing ? (
									<section
										ref={reviewRef}
										tabIndex={-1}
										role="region"
										aria-label={reviewLabel}
										className="rounded-xl border border-primary/30 bg-primary/5 p-4 focus:outline-none focus:ring-2 focus:ring-ring"
									>
										<h3 className="text-base font-semibold text-foreground">
											{reviewLabel}
										</h3>
										<p className="mt-1 text-sm text-foreground">
											{operationCopy(editing.operation, editing.agreementId)}
										</p>
										{editing.operation === 'revise' && activeDraft && (
											<p className="mt-1 text-sm font-medium text-primary">
												The previous agreement ends the day before{' '}
												{displayMonth(activeDraft.effective_from)} and the new
												terms start on{' '}
												{displayMonth(activeDraft.effective_from)}.
											</p>
										)}
										{rows.length === 0 ? (
											<p className="mt-2 text-sm text-muted-foreground">
												No terms changed. Update a value before saving.
											</p>
										) : (
											<dl className="mt-3 space-y-2">
												{rows.map((row) => (
													<div
														key={row.label}
														className="grid grid-cols-1 gap-x-3 gap-y-1 border-b border-primary/15 pb-2 sm:grid-cols-3"
													>
														<dt className="min-w-0 break-words text-sm font-medium text-foreground">
															{row.label}
														</dt>
														<dd className="min-w-0 break-words text-sm text-muted-foreground">
															<span className="font-semibold text-muted-foreground">
																Before:
															</span>{' '}
															{row.before}
														</dd>
														<dd className="min-w-0 break-words text-sm text-foreground">
															<span className="font-semibold text-muted-foreground">
																After:
															</span>{' '}
															{row.after}
														</dd>
													</div>
												))}
											</dl>
										)}
										<div className="mt-4 flex flex-wrap gap-2">
											<button
												type="button"
												disabled={busy || reloading || !hasChanges}
												onClick={() => void save()}
												className={PRIMARY_BUTTON}
											>
												{busy
													? 'Saving…'
													: editing.operation === 'create-initial'
														? 'Save new agreement'
														: editing.operation === 'revise'
															? 'Save revision'
															: 'Save correction'}
											</button>
											<button
												type="button"
												disabled={busy || reloading}
												onClick={() => {
													setReviewing(false);
													setSubmitError(null);
												}}
												className={SECONDARY_BUTTON}
											>
												Back to terms
											</button>
										</div>
									</section>
								) : (
									<div className="flex flex-wrap items-center justify-end gap-2">
										<button
											type="button"
											disabled={reviewLocked}
											onClick={() => {
												if (!isDirty) {
													resetEditing();
													return;
												}
												if (window.confirm(UNSAVED_SALARY_MESSAGE)) {
													resetEditing();
												}
											}}
											className={SECONDARY_BUTTON}
										>
											Discard changes
										</button>
										<button
											type="button"
											disabled={reviewLocked}
											onClick={requestReview}
											className={PRIMARY_BUTTON}
										>
											{editing.operation === 'create-initial'
												? 'Review new agreement'
												: editing.operation === 'revise'
													? 'Review revision'
													: 'Review correction'}
										</button>
									</div>
								)}
							</div>
						)}
					</section>
				</div>

				{referenceRows.length > 0 && (
					<section
						aria-labelledby="salary-references-heading"
						className="mt-6 border-t border-border pt-4"
					>
						<h2
							id="salary-references-heading"
							className="text-base font-semibold text-foreground"
						>
							Recorded references
						</h2>
						<dl className="mt-2 max-w-xl space-y-1 text-sm">
							{referenceRows.map((row) => (
								<DetailRow
									key={row.label}
									label={row.label}
									value={row.value}
								/>
							))}
						</dl>
					</section>
				)}
			</div>
		</div>
	);
}
