'use client';

import { useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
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

type CohortRow = LeadAuditConversionRow & {
	outcome_group?: OutcomeGroup;
	disqualification_reason?: string | null;
};

interface EvidenceEnvelope {
	success: boolean;
	data?: Omit<LeadAuditConversionEvidenceSection, 'rows'> & {
		rows: CohortRow[];
	};
	error?: string;
}

interface AppliedFilters {
	fromDate: string;
	toDate: string;
	search: string;
	outcomeGroup: OutcomeGroup | '';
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

export default function LeadAuditPage() {
	const {
		loading: authLoading,
		user,
		can,
		RESOURCES,
		PERMISSIONS,
	} = useSessionRBAC();
	const [fromDate, setFromDate] = useState<string | null>(null);
	const [toDate, setToDate] = useState<string | null>(null);
	const [search, setSearch] = useState('');
	const [outcomeGroup, setOutcomeGroup] = useState<OutcomeGroup | ''>('');
	const [appliedFilters, setAppliedFilters] = useState<AppliedFilters>({
		fromDate: '',
		toDate: '',
		search: '',
		outcomeGroup: '',
	});
	const [page, setPage] = useState(1);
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
		const hasCustomDates = fromDate !== null || toDate !== null;
		if (hasCustomDates) {
			if (!selectedFromDate || !selectedToDate) {
				setValidationMessage('Choose both a from date and a to date.');
				return;
			}
			if (selectedFromDate > selectedToDate) {
				setValidationMessage('The from date must be on or before the to date.');
				return;
			}
		}
		setValidationMessage('');
		setAppliedFilters({
			fromDate: hasCustomDates ? selectedFromDate : '',
			toDate: hasCustomDates ? selectedToDate : '',
			search: search.trim(),
			outcomeGroup,
		});
		setPage(1);
	};

	return (
		<div className="min-h-screen bg-background text-foreground">
			<Navbar />
			<main className="mx-auto w-full max-w-[1600px] px-4 pb-10 pt-6 sm:px-6 lg:px-8">
				<header className="mb-6">
					<h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
						Lead outcomes
					</h1>
					<p className="mt-1 text-sm text-muted-foreground">
						Leads recorded in the selected dates, with their latest outcome.
					</p>
				</header>

				<div className="mb-5 block rounded-xl border border-border bg-card p-4">
					<form
						aria-label="Lead outcome filters"
						role="search"
						onSubmit={applyFilters}
						className="flex flex-wrap items-end gap-3"
					>
						<div className="w-[148px] min-w-0">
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
						<div className="w-[148px] min-w-0">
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
						<div className="min-w-[220px] flex-1 basis-64">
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
						<div className="w-[180px] min-w-0">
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

				<section aria-labelledby="lead-outcome-results-heading">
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
								You do not have access to Lead Audit.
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
								onClick={() => setPage(Math.max(1, totalPages))}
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
							<div
								className="overflow-x-auto overscroll-x-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
								role="region"
								aria-label="Lead outcome results"
								tabIndex={0}
							>
								<table
									role="table"
									className="block w-full border-collapse text-left text-sm md:table md:min-w-[760px]"
								>
									<caption className="sr-only">
										Latest verified outcomes for Leads recorded from{' '}
										{appliedFilters.fromDate || evidence?.scope.from_date} to{' '}
										{appliedFilters.toDate || evidence?.scope.to_date}
									</caption>
									<thead
										role="rowgroup"
										className="sr-only border-b border-border bg-muted/60 text-xs uppercase tracking-wide text-muted-foreground md:not-sr-only md:table-header-group"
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
												Recorded status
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
										className="block divide-y divide-border md:table-row-group"
									>
										{rows.map((row) => (
											<tr
												role="row"
												key={row.id}
												className="grid grid-cols-2 gap-x-4 gap-y-4 p-4 align-top hover:bg-muted/40 md:table-row md:gap-0 md:p-0"
											>
												<th
													role="rowheader"
													scope="row"
													className="block min-w-0 p-0 font-normal md:table-cell md:max-w-[360px] md:px-4 md:py-3"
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
													className="block min-w-0 p-0 tabular-nums text-muted-foreground md:table-cell md:whitespace-nowrap md:px-4 md:py-3"
												>
													<span
														aria-hidden="true"
														className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground md:hidden"
													>
														Recorded
													</span>
													{formatDate(row.recorded_at)}
												</td>
												<td
													role="cell"
													className="block min-w-0 break-words p-0 md:table-cell md:px-4 md:py-3"
												>
													<span
														aria-hidden="true"
														className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground md:hidden"
													>
														Outcome
													</span>
													<RecordedStatus row={row} />
												</td>
												<td
													role="cell"
													className="block min-w-0 break-words p-0 text-muted-foreground md:table-cell md:max-w-[420px] md:px-4 md:py-3"
												>
													<span
														aria-hidden="true"
														className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground md:hidden"
													>
														Detail
													</span>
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
									onClick={() => setPage((current) => Math.max(1, current - 1))}
									disabled={page <= 1}
									className="inline-flex h-9 items-center gap-1 rounded-md border border-input bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
								>
									<ChevronLeftIcon aria-hidden="true" className="size-4" />
									Previous
								</button>
								<button
									type="button"
									onClick={() =>
										setPage((current) => Math.min(totalPages, current + 1))
									}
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
