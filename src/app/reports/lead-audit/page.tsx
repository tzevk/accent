'use client';

import { Suspense, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import {
	usePathname,
	useSearchParams,
	type ReadonlyURLSearchParams,
} from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import {
	ArrowPathIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ExclamationTriangleIcon,
	MagnifyingGlassIcon,
} from '@heroicons/react/24/outline';
import Navbar from '@/components/Navbar';
import { useSessionRBAC } from '@/utils/client-rbac';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/cn';
import type {
	LeadAuditConversionEvidenceSection,
	LeadAuditConversionRow,
} from '@/server/reports/lead-audit/conversion-types';
import { isValidIsoDate } from '@/server/reports/lead-audit/period';
import { leadAuditGet } from './api';

const PAGE_SIZE = 25;

const OUTCOME_GROUPS = [
	{ value: 'project', label: 'Project' },
	{ value: 'proposal_only', label: 'Proposal only' },
	{ value: 'proposal_rejected', label: 'Proposal rejected' },
	{ value: 'disqualified', label: 'Disqualified' },
	{ value: 'still_lead', label: 'Still a Lead' },
	{ value: 'unknown', label: 'Unknown' },
] as const;

type OutcomeGroup = (typeof OUTCOME_GROUPS)[number]['value'];

type CohortRow = LeadAuditConversionRow;

interface EvidenceEnvelope {
	success: boolean;
	data?: LeadAuditConversionEvidenceSection;
	error?: string;
}

interface AppliedFilters {
	fromDate: string | null;
	toDate: string | null;
	search: string;
	outcomeGroup: OutcomeGroup | '';
	page: number;
}

function readAppliedFilters(
	searchParams: ReadonlyURLSearchParams
): AppliedFilters {
	const fromDate = searchParams.get('from_date');
	const toDate = searchParams.get('to_date');
	const hasValidDates =
		fromDate !== null &&
		toDate !== null &&
		isValidIsoDate(fromDate) &&
		isValidIsoDate(toDate) &&
		fromDate <= toDate;
	const rawOutcome = searchParams.get('outcome_group');
	const outcomeGroup = OUTCOME_GROUPS.find(
		(group) => group.value === rawOutcome
	)?.value;
	const rawPage = searchParams.get('page');
	const parsedPage =
		rawPage && /^[1-9]\d*$/.test(rawPage) ? Number(rawPage) : 1;

	return {
		fromDate: hasValidDates ? fromDate : null,
		toDate: hasValidDates ? toDate : null,
		search: searchParams.get('search')?.trim() ?? '',
		outcomeGroup: outcomeGroup ?? '',
		page: Number.isSafeInteger(parsedPage)
			? Math.min(parsedPage, 1_000_000)
			: 1,
	};
}

function pushReportUrl(pathname: string, params: URLSearchParams): void {
	const query = params.toString();
	const url = query ? `${pathname}?${query}` : pathname;
	if (url !== `${window.location.pathname}${window.location.search}`) {
		window.history.pushState(null, '', url);
	}
}

const inputClass =
	'h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-none outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
const labelClass = 'mb-1.5 block text-xs font-medium text-muted-foreground';
const linkClass =
	'font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';

function statusLabel(value: string | null | undefined): string {
	const status = value?.trim();
	if (!status) return 'Unknown status';
	return status
		.toLowerCase()
		.replace(/[_-]+/g, ' ')
		.replace(/\b\w/g, (character) => character.toUpperCase());
}

function RecordedStatus({ row }: { row: CohortRow }) {
	const outcome = row.outcome_group ?? 'unknown';
	const { downstream, stage } = row;
	const proposal = downstream.proposal;
	const project = proposal?.project;

	if (outcome === 'project') {
		return project ? <>Project: {statusLabel(project.status)}</> : <>Unknown</>;
	}
	if (outcome === 'disqualified') return <>Lead: Disqualified</>;
	if (outcome === 'still_lead') {
		return <>Lead: {stage.label?.trim() || 'Unknown stage'}</>;
	}
	if (downstream.proposal_state === 'restricted') return <>Restricted</>;
	if (downstream.proposal_state === 'unresolved') return <>Unknown</>;
	if (
		proposal &&
		(outcome === 'proposal_only' ||
			outcome === 'proposal_rejected' ||
			(outcome === 'unknown' && proposal.project_state === 'restricted'))
	) {
		return <>Proposal: {statusLabel(proposal.status)}</>;
	}
	return <>Unknown</>;
}

function RowDetail({ row }: { row: CohortRow }) {
	const outcome = row.outcome_group ?? 'unknown';
	const { downstream, stage } = row;
	const proposal = downstream.proposal;
	const project = proposal?.project;

	if (outcome === 'project') {
		return project ? (
			<Link href={`/projects/${project.id}`} className={linkClass}>
				Open Project
			</Link>
		) : (
			<span className="text-muted-foreground">Project record unavailable</span>
		);
	}

	if (
		proposal &&
		(outcome === 'proposal_only' ||
			outcome === 'proposal_rejected' ||
			(outcome === 'unknown' && proposal.project_state === 'restricted'))
	) {
		return (
			<div className="space-y-1">
				{outcome === 'proposal_rejected' ? (
					row.proposal_rejection_reason?.trim() ? (
						<span className="block whitespace-pre-wrap">
							{row.proposal_rejection_reason}
						</span>
					) : (
						<span className="block text-muted-foreground">
							No rejection reason recorded.
						</span>
					)
				) : null}
				<Link href={`/proposals/${proposal.id}`} className={linkClass}>
					Open Proposal
				</Link>
				{proposal.project_state === 'restricted' ? (
					<span className="block text-muted-foreground">
						Project details are restricted.
					</span>
				) : null}
			</div>
		);
	}

	if (outcome === 'disqualified') {
		return row.disqualification_reason?.trim() ? (
			<span className="whitespace-pre-wrap">{row.disqualification_reason}</span>
		) : (
			<span className="text-muted-foreground">No reason recorded.</span>
		);
	}
	if (outcome === 'still_lead') {
		return <span className="text-muted-foreground">—</span>;
	}
	if (
		outcome === 'unknown' &&
		proposal &&
		downstream.proposal_state === 'available' &&
		proposal.project_state !== 'restricted'
	) {
		return (
			<Link href={`/proposals/${proposal.id}`} className={linkClass}>
				Open Proposal
			</Link>
		);
	}
	if (downstream.proposal_state === 'restricted') {
		return (
			<span className="text-muted-foreground">
				Proposal details are restricted.
			</span>
		);
	}
	if (downstream.proposal_state === 'unresolved') {
		return (
			<span className="text-muted-foreground">
				The canonical Proposal link is unresolved.
			</span>
		);
	}
	if (row.evidence === 'conversion_event' && !proposal) {
		return (
			<span className="text-muted-foreground">
				Handoff evidence is retained; no current downstream record is linked.
			</span>
		);
	}
	if (outcome === 'unknown' && !proposal && stage.value === 'Disqualified') {
		return (
			<span className="text-muted-foreground">
				No recorded disqualification reason.
			</span>
		);
	}
	if (stage.value === 'Converted') {
		return (
			<span className="text-muted-foreground">
				The Converted stage has no verified handoff evidence.
			</span>
		);
	}
	if (!stage.value || !stage.label?.trim()) {
		return (
			<span className="text-muted-foreground">The Lead stage is unknown.</span>
		);
	}
	return (
		<span className="text-muted-foreground">
			The latest verified outcome is unknown.
		</span>
	);
}

function LeadAuditReport() {
	const searchParams = useSearchParams();
	const pathname = usePathname();

	return (
		<LeadAuditWorkspace
			key={searchParams.toString()}
			searchParams={searchParams}
			pathname={pathname}
		/>
	);
}

function LeadAuditWorkspace({
	searchParams,
	pathname,
}: {
	searchParams: ReadonlyURLSearchParams;
	pathname: string;
}) {
	const appliedFilters = useMemo(
		() => readAppliedFilters(searchParams),
		[searchParams]
	);
	const page = appliedFilters.page;
	const {
		loading: authLoading,
		user,
		can,
		RESOURCES,
		PERMISSIONS,
	} = useSessionRBAC();
	const [fromDate, setFromDate] = useState<string | null>(
		appliedFilters.fromDate
	);
	const [toDate, setToDate] = useState<string | null>(appliedFilters.toDate);
	const [search, setSearch] = useState(appliedFilters.search);
	const [outcomeGroup, setOutcomeGroup] = useState<OutcomeGroup | ''>(
		appliedFilters.outcomeGroup
	);
	const [validationMessage, setValidationMessage] = useState('');

	const isSuperAdmin =
		user?.is_super_admin === true || user?.is_super_admin === 1;
	const hasAccess =
		Boolean(user) &&
		(isSuperAdmin ||
			(can(RESOURCES.REPORTS, PERMISSIONS.READ) &&
				can(RESOURCES.LEADS, PERMISSIONS.READ)));

	const queryParams = useMemo(
		() => ({
			evidence: 'cohort',
			...(appliedFilters.fromDate
				? {
						from_date: appliedFilters.fromDate,
						to_date: appliedFilters.toDate,
					}
				: {}),
			...(appliedFilters.search ? { search: appliedFilters.search } : {}),
			...(appliedFilters.outcomeGroup
				? { outcome_group: appliedFilters.outcomeGroup }
				: {}),
			page,
			limit: PAGE_SIZE,
		}),
		[appliedFilters, page]
	);

	const evidenceQuery = useQuery<EvidenceEnvelope>({
		queryKey: ['reports', 'lead-audit', 'cohort-outcomes', queryParams],
		queryFn: () =>
			leadAuditGet<EvidenceEnvelope>(
				'/api/reports/lead-audit/conversion/evidence',
				queryParams
			),
		enabled: !authLoading && hasAccess,
		staleTime: 30_000,
		retry: 1,
		refetchOnWindowFocus: false,
	});

	const evidence = evidenceQuery.data?.data;
	const selectedFromDate = fromDate ?? evidence?.scope.from_date ?? '';
	const selectedToDate = toDate ?? evidence?.scope.to_date ?? '';
	const rows = evidence?.rows ?? [];
	const total = evidence?.pagination.total ?? 0;
	const totalPages = evidence?.pagination.total_pages ?? 1;
	const responseError =
		evidenceQuery.data?.success === false
			? evidenceQuery.data.error || 'Failed to load Lead outcomes.'
			: '';
	const loadError = evidenceQuery.error?.message || responseError;

	const applyFilters = (event: FormEvent<HTMLFormElement>): void => {
		event.preventDefault();
		if (!selectedFromDate || !selectedToDate) {
			setValidationMessage('Choose both a from date and a to date.');
			return;
		}
		if (!isValidIsoDate(selectedFromDate) || !isValidIsoDate(selectedToDate)) {
			setValidationMessage('Enter valid from and to dates.');
			return;
		}
		if (selectedFromDate > selectedToDate) {
			setValidationMessage('The from date must be on or before the to date.');
			return;
		}

		const appliedSearch = search.trim();
		const params = new URLSearchParams(searchParams.toString());
		params.set('from_date', selectedFromDate);
		params.set('to_date', selectedToDate);
		if (appliedSearch) params.set('search', appliedSearch);
		else params.delete('search');
		if (outcomeGroup) params.set('outcome_group', outcomeGroup);
		else params.delete('outcome_group');
		params.set('page', '1');

		setValidationMessage('');
		setSearch(appliedSearch);
		pushReportUrl(pathname, params);
	};

	const goToPage = (nextPage: number): void => {
		const params = new URLSearchParams(searchParams.toString());
		params.set('page', String(nextPage));
		pushReportUrl(pathname, params);
	};

	return (
		<div className="min-h-screen bg-background text-foreground">
			<main className="mx-auto w-full max-w-[1600px] px-4 pb-10 pt-6 sm:px-6 lg:px-8">
				<header className="mb-4 sm:mb-5">
					<h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
						Lead outcomes
					</h1>
					<p className="mt-1 text-sm text-muted-foreground">
						Leads recorded in the selected dates, with their latest outcome.
					</p>
				</header>

				<div className="mb-4 rounded-xl border border-border bg-card p-3 sm:p-4">
					<form
						aria-label="Lead outcome filters"
						role="search"
						onSubmit={applyFilters}
						className="flex flex-wrap items-end gap-3"
					>
						<div className="min-w-0 flex-1 basis-0 sm:flex-none sm:basis-36">
							<label htmlFor="lead-outcome-from" className={labelClass}>
								From
							</label>
							<input
								id="lead-outcome-from"
								name="from_date"
								type="date"
								required
								value={selectedFromDate}
								max={selectedToDate || undefined}
								onChange={(event) => setFromDate(event.target.value)}
								className={inputClass}
							/>
						</div>
						<div className="min-w-0 flex-1 basis-0 sm:flex-none sm:basis-36">
							<label htmlFor="lead-outcome-to" className={labelClass}>
								To
							</label>
							<input
								id="lead-outcome-to"
								name="to_date"
								type="date"
								required
								value={selectedToDate}
								min={selectedFromDate || undefined}
								onChange={(event) => setToDate(event.target.value)}
								className={inputClass}
							/>
						</div>
						<div className="min-w-0 flex-1 basis-full sm:basis-56">
							<label htmlFor="lead-outcome-search" className={labelClass}>
								Search
							</label>
							<div className="relative">
								<MagnifyingGlassIcon
									aria-hidden="true"
									className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
								/>
								<input
									id="lead-outcome-search"
									name="search"
									type="search"
									value={search}
									placeholder="Search company or reference"
									autoComplete="off"
									onChange={(event) => setSearch(event.target.value)}
									className={cn(inputClass, 'pl-9')}
								/>
							</div>
						</div>
						<div className="min-w-0 flex-1 basis-0 sm:flex-none sm:basis-44">
							<label htmlFor="lead-outcome-group" className={labelClass}>
								Outcome
							</label>
							<select
								id="lead-outcome-group"
								name="outcome_group"
								value={outcomeGroup}
								onChange={(event) =>
									setOutcomeGroup(event.target.value as OutcomeGroup | '')
								}
								className={inputClass}
							>
								<option value="">All outcomes</option>
								{OUTCOME_GROUPS.map((group) => (
									<option key={group.value} value={group.value}>
										{group.label}
									</option>
								))}
							</select>
						</div>
						<button
							type="submit"
							className="inline-flex h-10 shrink-0 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
						>
							Apply filters
						</button>
					</form>
					{validationMessage ? (
						<p role="alert" className="mt-3 text-sm text-destructive">
							{validationMessage}
						</p>
					) : null}
				</div>

				<section
					aria-labelledby="lead-outcome-results-heading"
					className="@container"
				>
					<div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
						<h2 id="lead-outcome-results-heading" className="sr-only">
							Lead outcomes
						</h2>
						{!authLoading && hasAccess && evidence ? (
							<p
								aria-live="polite"
								className="text-sm tabular-nums text-muted-foreground"
							>
								{total.toLocaleString('en-IN')} matching{' '}
								{total === 1 ? 'Lead' : 'Leads'}
								{evidenceQuery.isFetching ? ' · Updating…' : ''}
							</p>
						) : null}
					</div>

					{authLoading ? (
						<div
							role="status"
							className="rounded-xl border border-border bg-card px-4 py-10 text-center text-sm text-muted-foreground"
						>
							Checking access…
						</div>
					) : !hasAccess ? (
						<div
							role="alert"
							className="rounded-xl border border-border bg-card px-4 py-10 text-center"
						>
							<ExclamationTriangleIcon
								aria-hidden="true"
								className="mx-auto mb-2 size-6 text-muted-foreground"
							/>
							<p className="font-medium">
								You do not have access to Lead outcomes.
							</p>
							<p className="mt-1 text-sm text-muted-foreground">
								Report access requires both Reports read and Leads read
								permission.
							</p>
						</div>
					) : evidenceQuery.isPending ? (
						<div
							role="status"
							className="rounded-xl border border-border bg-card px-4 py-10 text-center text-sm text-muted-foreground"
						>
							Loading Lead outcomes…
						</div>
					) : loadError ? (
						<div
							role="alert"
							className="rounded-xl border border-border bg-card px-4 py-10 text-center"
						>
							<ExclamationTriangleIcon
								aria-hidden="true"
								className="mx-auto mb-2 size-6 text-destructive"
							/>
							<p className="font-medium">Could not load Lead outcomes.</p>
							<p className="mt-1 break-words text-sm text-muted-foreground">
								{loadError}
							</p>
							<button
								type="button"
								onClick={() => void evidenceQuery.refetch()}
								className="mt-4 inline-flex h-9 items-center gap-2 rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
							>
								<ArrowPathIcon aria-hidden="true" className="size-4" />
								Retry
							</button>
						</div>
					) : rows.length === 0 && total > 0 ? (
						<div className="rounded-xl border border-border bg-card px-4 py-5 text-center">
							<p className="font-medium">
								This page no longer has matching Leads.
							</p>
							<button
								type="button"
								onClick={() => goToPage(Math.max(1, totalPages))}
								className="mt-3 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
							>
								Go to last available page
							</button>
						</div>
					) : rows.length === 0 ? (
						<div className="rounded-xl border border-border bg-card px-4 py-10 text-center">
							<p className="font-medium">No Leads match these filters.</p>
							<p className="mt-1 text-sm text-muted-foreground">
								Try a wider date range, a different outcome, or a different
								search.
							</p>
						</div>
					) : (
						<div className="overflow-hidden rounded-xl border border-border bg-card">
							<div>
								<table
									role="table"
									className="block w-full border-collapse text-left text-sm @min-[48rem]:table"
								>
									<caption className="sr-only">
										Latest verified outcomes for Leads recorded from{' '}
										{appliedFilters.fromDate || evidence?.scope.from_date} to{' '}
										{appliedFilters.toDate || evidence?.scope.to_date}
									</caption>
									<thead
										role="rowgroup"
										className="sr-only border-b border-border bg-muted/60 text-xs uppercase tracking-wide text-muted-foreground @min-[48rem]:not-sr-only @min-[48rem]:table-header-group"
									>
										<tr role="row">
											<th
												role="columnheader"
												scope="col"
												className="px-4 py-3 font-semibold"
											>
												Lead
											</th>
											<th
												role="columnheader"
												scope="col"
												className="px-4 py-3 font-semibold"
											>
												Recorded
											</th>
											<th
												role="columnheader"
												scope="col"
												className="px-4 py-3 font-semibold"
											>
												Outcome
											</th>
											<th
												role="columnheader"
												scope="col"
												className="px-4 py-3 font-semibold"
											>
												Detail
											</th>
										</tr>
									</thead>
									<tbody
										role="rowgroup"
										className="block divide-y divide-border @min-[48rem]:table-row-group"
									>
										{rows.map((row) => (
											<tr
												role="row"
												key={row.id}
												className="grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] items-baseline gap-x-3 gap-y-2 px-3 py-3 align-top hover:bg-muted/40 sm:px-4 @min-[48rem]:table-row @min-[48rem]:p-0"
											>
												<th
													role="rowheader"
													scope="row"
													className="block min-w-0 p-0 font-normal @min-[48rem]:table-cell @min-[48rem]:max-w-[360px] @min-[48rem]:px-4 @min-[48rem]:py-3"
												>
													<Link
														href={`/leads/${row.id}`}
														className={cn(linkClass, 'block')}
													>
														<span className="block break-words">
															{row.company_name}
														</span>
														<span className="mt-0.5 block break-all text-xs font-normal text-muted-foreground">
															{row.lead_id?.trim() || `Lead #${row.id}`}
														</span>
													</Link>
												</th>
												<td
													role="cell"
													className="block min-w-0 p-0 text-end text-xs tabular-nums text-muted-foreground @min-[48rem]:table-cell @min-[48rem]:whitespace-nowrap @min-[48rem]:px-4 @min-[48rem]:py-3 @min-[48rem]:text-start @min-[48rem]:text-sm"
												>
													{formatDate(row.recorded_at)}
												</td>
												<td
													role="cell"
													className="block min-w-0 wrap-anywhere p-0 font-medium @min-[48rem]:table-cell @min-[48rem]:px-4 @min-[48rem]:py-3"
												>
													<RecordedStatus row={row} />
												</td>
												<td
													role="cell"
													className="block min-w-0 wrap-anywhere p-0 text-muted-foreground @min-[48rem]:table-cell @min-[48rem]:max-w-[420px] @min-[48rem]:px-4 @min-[48rem]:py-3"
												>
													<RowDetail row={row} />
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</div>
					)}

					{!authLoading && hasAccess && evidence && totalPages > 1 ? (
						<nav
							aria-label="Lead outcome pagination"
							className="mt-4 flex items-center justify-between gap-3"
						>
							<p className="text-sm tabular-nums text-muted-foreground">
								Page {page.toLocaleString('en-IN')} of{' '}
								{totalPages.toLocaleString('en-IN')}
							</p>
							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={() => goToPage(Math.max(1, page - 1))}
									disabled={page <= 1}
									className="inline-flex h-9 items-center gap-1 rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
								>
									<ChevronLeftIcon aria-hidden="true" className="size-4" />
									Previous
								</button>
								<button
									type="button"
									onClick={() => goToPage(Math.min(totalPages, page + 1))}
									disabled={page >= totalPages}
									className="inline-flex h-9 items-center gap-1 rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
								>
									Next
									<ChevronRightIcon aria-hidden="true" className="size-4" />
								</button>
							</div>
						</nav>
					) : null}
				</section>
			</main>
		</div>
	);
}

export default function LeadAuditPage() {
	return (
		<>
			<Navbar />
			<Suspense
				fallback={
					<main className="mx-auto w-full max-w-[1600px] px-4 pb-10 pt-6 sm:px-6 lg:px-8">
						<p role="status" className="text-sm text-muted-foreground">
							Loading Lead outcomes…
						</p>
					</main>
				}
			>
				<LeadAuditReport />
			</Suspense>
		</>
	);
}
