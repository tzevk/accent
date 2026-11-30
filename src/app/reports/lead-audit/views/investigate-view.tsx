'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ChevronRightIcon } from '@heroicons/react/24/outline';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { formatDateTime } from '@/lib/format';
import type {
	InvestigationCase,
	InvestigationDetail,
	InvestigationList,
	InvestigationMode,
	InvestigationSignal,
} from '@/server/reports/lead-audit/investigation-types';
import { leadAuditGet } from '../api';
import { formatCount, formatDuration } from '../figures';

const path = '/api/reports/lead-audit/investigate';
const signalLabels: Record<InvestigationSignal, string> = {
	overdue: 'Overdue work',
	no_next_action: 'No next action',
	untouched: 'No recorded outreach',
	unassigned: 'No owner',
};
type Query = NonNullable<Parameters<typeof leadAuditGet>[1]>;

function CaseDetail({
	params,
	row,
}: {
	params: Query;
	row: InvestigationCase;
}) {
	const query = useQuery({
		queryKey: ['reports', 'lead-audit', 'investigate', 'case', params, row.id],
		queryFn: () =>
			leadAuditGet<{ data: InvestigationDetail }>(path, {
				...params,
				case_id: row.id,
			}),
	});
	const data = query.data?.data;
	if (query.isError) {
		return (
			<div className="px-4 py-3">
				<p role="alert">{query.error.message}</p>
				<Button size="sm" variant="outline" onClick={() => query.refetch()}>
					Retry case
				</Button>
			</div>
		);
	}
	if (!data)
		return (
			<p role="status" className="px-4 py-3 text-sm text-muted-foreground">
				Loading case evidence…
			</p>
		);
	const { decision, events } = data;
	const heading = decision
		? 'Recorded signals before the decision'
		: 'Recorded outreach and stage changes';
	const facts = [
		['Dated outreach', formatCount(data.outreach_count)],
		[
			'Last successful contact',
			data.last_contact_at
				? formatDateTime(data.last_contact_at)
				: 'Not evidenced',
		],
		['Time to first outreach', formatDuration(data.first_outreach_seconds)],
	];
	return (
		<div className="grid gap-5 border-t border-border bg-muted/30 p-4 sm:p-5">
			{decision && (
				<section aria-label="Recorded decision">
					<h3 className="text-sm font-semibold">Recorded decision</h3>
					<p className="my-1 max-w-prose whitespace-pre-wrap break-words text-base font-medium">
						{decision.reason?.trim() || 'No reason recorded'}
					</p>
					<dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
						<div>
							<dt className="inline">Recorded by: </dt>
							<dd className="inline">{decision.actor || 'Unknown'}</dd>
						</div>
						<div>
							<dt className="inline">Decision: </dt>
							<dd className="inline">{formatDateTime(decision.decided_at)}</dd>
						</div>
						<div>
							<dt className="inline">Previous stage: </dt>
							<dd className="inline">{decision.from_stage || 'Unknown'}</dd>
						</div>
						{decision.reopened_at && (
							<div>
								<dt className="inline">Later reopened: </dt>
								<dd className="inline">
									{formatDateTime(decision.reopened_at)}
								</dd>
							</div>
						)}
					</dl>
				</section>
			)}
			<section
				aria-label={heading}
				className={cn(decision && 'border-t border-border pt-4')}
			>
				<h3 className="text-sm font-semibold">{heading}</h3>
				{decision && (
					<p className="mt-1 text-xs text-muted-foreground">
						These facts give context. They do not explain why the Lead closed.
					</p>
				)}
				<dl className="mt-3 grid gap-2 sm:grid-cols-3">
					{facts.map(([label, value]) => (
						<div key={label}>
							<dt className="text-xs text-muted-foreground">{label}</dt>
							<dd className="text-sm font-medium tabular-nums">{value}</dd>
						</div>
					))}
				</dl>
				{data.undated_outreach > 0 && (
					<p className="mt-2 text-xs text-muted-foreground">
						Undated outreach: {formatCount(data.undated_outreach)}. Its place in
						the timeline is unknown.
					</p>
				)}
				{events.length ? (
					<ol
						aria-label="Recent evidence, newest first"
						className="mt-3 divide-y divide-border border-y border-border text-sm"
					>
						{events.map((event) => (
							<li
								key={`${event.kind}-${event.id}`}
								className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2"
							>
								<span>
									{event.kind === 'stage'
										? `Stage changed to ${event.label}`
										: event.label}
									{event.outcome ? (
										<>
											{' '}
											· <span>{event.outcome}</span>
										</>
									) : event.kind === 'outreach' && event.label !== 'Meeting' ? (
										' · Outcome unknown'
									) : null}
								</span>
								<span className="text-xs tabular-nums text-muted-foreground">
									{formatDateTime(event.at)}
								</span>
							</li>
						))}
					</ol>
				) : (
					<p className="mt-3 text-sm text-muted-foreground">
						No dated outreach or stage changes are available for this case.
					</p>
				)}
			</section>
			<Link
				href={`/leads/${row.lead_id}`}
				className="w-fit text-sm font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
			>
				Open Lead timeline
			</Link>
		</div>
	);
}

function CaseRow({ params, row }: { params: Query; row: InvestigationCase }) {
	const [open, setOpen] = useState(false);
	return (
		<details
			className="group"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="flex min-h-14 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden sm:flex-nowrap sm:px-5">
				<ChevronRightIcon
					aria-hidden="true"
					className="size-4 shrink-0 text-primary group-open:rotate-90"
				/>
				<span className="min-w-0 flex-1 break-words text-sm font-semibold">
					{row.company}{' '}
					<span className="block text-xs font-normal text-muted-foreground">
						{row.reference ?? `Lead #${row.lead_id}`} · Current stage:{' '}
						{row.stage ?? 'Unknown'}
					</span>
				</span>
				<span className="ml-7 flex w-full flex-wrap items-center gap-2 text-xs sm:ml-0 sm:w-auto sm:justify-end">
					{row.kind === 'decision' ? (
						<>
							{row.reopened_at && (
								<span className="rounded-md bg-accent px-2 py-1 text-accent-foreground">
									Later reopened
								</span>
							)}
							<span className="tabular-nums text-muted-foreground">
								{formatDateTime(row.decided_at)}
							</span>
						</>
					) : (
						row.signals.map((signal) => (
							<span
								key={signal}
								className="rounded-md border border-border px-2 py-1 text-foreground"
							>
								{signalLabels[signal]}
							</span>
						))
					)}
				</span>
			</summary>
			{open && <CaseDetail params={params} row={row} />}
		</details>
	);
}

function CaseList({
	appliedQuery,
	mode,
}: {
	appliedQuery: Query;
	mode: InvestigationMode;
}) {
	const [page, setPage] = useState(1);
	const params = { ...appliedQuery, mode };
	const query = useQuery({
		queryKey: ['reports', 'lead-audit', 'investigate', 'list', params, page],
		queryFn: () =>
			leadAuditGet<{ data: InvestigationList }>(path, {
				...params,
				page,
				limit: 25,
			}),
	});
	const data = query.data?.data;
	return (
		<>
			<div className="flex flex-wrap items-baseline justify-between gap-1 border-b border-border px-4 py-3 sm:px-5">
				<h3 className="text-sm font-semibold">
					{mode === 'decisions'
						? 'Disqualify decisions'
						: 'Open Leads needing attention'}
				</h3>
				{data && (
					<p className="text-xs text-muted-foreground">
						As of {formatDateTime(data.observed_at)} · {data.time_zone}
					</p>
				)}
			</div>
			<div role="status" className="sr-only">
				{query.isPending
					? 'Loading cases'
					: data
						? `${formatCount(data.rows.length)} cases on page ${page}`
						: ''}
			</div>
			{query.isError ? (
				<div className="space-y-2 p-5">
					<p role="alert" className="text-sm">
						{query.error.message}
					</p>
					<Button size="sm" variant="outline" onClick={() => query.refetch()}>
						Retry list
					</Button>
				</div>
			) : query.isPending ? (
				<p className="p-5 text-sm text-muted-foreground">Loading cases…</p>
			) : !data?.rows.length ? (
				<p className="p-5 text-sm text-muted-foreground">
					{mode === 'decisions'
						? 'No dated Disqualify decisions match these filters.'
						: 'No open Leads match these filters and risk signals.'}
				</p>
			) : (
				<div className="divide-y divide-border">
					{data.rows.map((row) => (
						<CaseRow key={row.id} params={params} row={row} />
					))}
				</div>
			)}
			{(page > 1 || data?.has_more) && (
				<div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3 sm:px-5">
					<Button
						variant="outline"
						size="sm"
						disabled={page === 1 || query.isFetching}
						onClick={() => setPage(page - 1)}
					>
						Previous
					</Button>
					<span className="px-1 text-xs tabular-nums text-muted-foreground">
						Page {page}
					</span>
					<Button
						variant="outline"
						size="sm"
						disabled={!data?.has_more || query.isFetching}
						onClick={() => setPage(page + 1)}
					>
						Next
					</Button>
				</div>
			)}
		</>
	);
}

export default function InvestigateView({
	appliedQuery,
	mode,
	onModeChange,
}: {
	appliedQuery: Query;
	mode: InvestigationMode;
	onModeChange: (mode: InvestigationMode) => void;
}) {
	return (
		<section
			aria-labelledby="investigate-heading"
			className="min-w-0 space-y-3"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<h2 id="investigate-heading" className="text-lg font-semibold">
						Investigate Leads
					</h2>
					<p className="mt-1 max-w-prose text-sm text-muted-foreground">
						{mode === 'decisions'
							? 'Decisions recorded in the selected period. Open a case for the reason and earlier evidence.'
							: 'Current risks, regardless of the report dates. One row per Lead.'}
					</p>
					{(appliedQuery.actor ||
						appliedQuery.activity_type ||
						appliedQuery.outcome ||
						appliedQuery.event_type ||
						appliedQuery.undated) && (
						<p className="mt-1 text-xs text-muted-foreground">
							Work and audit evidence filters do not apply here.
						</p>
					)}
				</div>
				<div
					role="group"
					aria-label="Investigation queues"
					className="flex flex-wrap gap-1 rounded-lg border border-border bg-card p-1"
				>
					{(
						[
							['decisions', 'Disqualify decisions'],
							['open', 'Open Leads'],
						] as const
					).map(([key, label]) => (
						<Button
							key={key}
							variant="ghost"
							size="sm"
							aria-pressed={mode === key}
							className={cn(mode === key && 'bg-accent text-accent-foreground')}
							onClick={() => onModeChange(key)}
						>
							{label}
						</Button>
					))}
				</div>
			</div>
			<div className="rounded-xl border border-border bg-card text-card-foreground">
				<CaseList
					key={JSON.stringify([mode, appliedQuery])}
					appliedQuery={appliedQuery}
					mode={mode}
				/>
			</div>
		</section>
	);
}
