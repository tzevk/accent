'use client';

import { useEffect, useRef } from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import { formatDate } from '@/lib/format';
import { LEAD_AUDIT_EVIDENCE_TYPE_OPTIONS } from '@/server/reports/lead-audit/audit-types';
import { HelpTip } from './help-tip';
import type {
	LeadAuditIntakeSection,
	LeadAuditFilterDraft,
	LeadAuditViewTab,
} from './types';

interface ReportHeaderProps {
	report: LeadAuditIntakeSection;
	tabs: ReadonlyArray<LeadAuditViewTab>;
	activeView: string;
	onSelectView: (key: string) => void;
	onRefresh: () => void;
	refreshing: boolean;
	evidenceFilters?: LeadAuditFilterDraft;
}

function calendarDate(value: string): string {
	return value ? formatDate(`${value}T00:00:00`) : '—';
}

export default function ReportHeader({
	report,
	tabs,
	activeView,
	onSelectView,
	onRefresh,
	refreshing,
	evidenceFilters,
}: ReportHeaderProps) {
	const filters = report.scope.effective_filters;
	const navRef = useRef<HTMLElement | null>(null);
	useEffect(() => {
		const nav = navRef.current;
		const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!nav || !active) return;
		nav.scrollTo({
			left: Math.max(
				0,
				active.offsetLeft - (nav.clientWidth - active.clientWidth) / 2
			),
			behavior: 'auto',
		});
	}, [activeView]);
	const chips = [
		`${calendarDate(report.scope.from_date)} – ${calendarDate(report.scope.to_date)}`,
		...(filters.owner.label !== 'All owners'
			? [`Owner: ${filters.owner.label}`]
			: []),
		...(filters.source.label !== 'All sources'
			? [`Source: ${filters.source.label}`]
			: []),
		...(filters.stage.label !== 'All stages'
			? [`Stage: ${filters.stage.label}`]
			: []),
		...(filters.priority ? [`Priority: ${filters.priority}`] : []),
		...(filters.search ? [`Search: “${filters.search}”`] : []),
		...(evidenceFilters?.actor
			? [
					`Actor: ${
						evidenceFilters.actor === 'unknown'
							? 'Unknown'
							: (report.filter_options.actors?.find(
									(actor) => String(actor.id) === evidenceFilters.actor
								)?.name ?? `User #${evidenceFilters.actor}`)
					}`,
				]
			: []),
		...(evidenceFilters?.activityType
			? [`Activity: ${evidenceFilters.activityType}`]
			: []),
		...(evidenceFilters?.outcome
			? [`Outcome: ${evidenceFilters.outcome}`]
			: []),
		...(evidenceFilters?.eventType
			? [
					`Event: ${
						LEAD_AUDIT_EVIDENCE_TYPE_OPTIONS.find(
							(event) => event.value === evidenceFilters.eventType
						)?.label ?? evidenceFilters.eventType
					}`,
				]
			: []),
		...(evidenceFilters?.undated ? ['Undated evidence'] : []),
	];

	return (
		<header className="min-w-0 space-y-3">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<div className="flex items-start gap-1.5">
						<h1 className="break-words text-xl font-bold tracking-tight sm:text-2xl">
							Lead Audit and Performance
						</h1>
						<HelpTip label="About this report" className="mt-1.5">
							Lead intake, completed work, evidenced handoffs, and current
							operational risks. {report.scope.date_basis}{' '}
							{report.meta.live_data_warning}
						</HelpTip>
					</div>
					<p className="mt-1 text-xs text-muted-foreground">
						Generated {report.meta.generated_at} · {report.meta.time_zone.label}
					</p>
				</div>
				<button
					type="button"
					onClick={() => {
						if (!refreshing) onRefresh();
					}}
					aria-disabled={refreshing}
					aria-label="Refresh the report"
					title="Refresh the report"
					className="inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-card text-primary hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-disabled:opacity-60"
				>
					<ArrowPathIcon
						className={`h-4 w-4 ${refreshing ? 'motion-safe:animate-spin' : ''}`}
						aria-hidden="true"
					/>
				</button>
			</div>

			<nav
				ref={navRef}
				aria-label="Lead Audit views"
				className="relative flex gap-1 overflow-x-auto border-b border-border pb-2 sm:flex-wrap sm:overflow-visible"
			>
				{tabs.map((tab) => {
					const selected = tab.key === activeView;
					return (
						<button
							key={tab.key}
							type="button"
							onClick={() => onSelectView(tab.key)}
							aria-current={selected ? 'page' : undefined}
							className={`min-h-9 shrink-0 rounded-md px-3 py-1.5 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
								selected
									? 'bg-accent text-accent-foreground'
									: 'text-muted-foreground hover:bg-muted hover:text-foreground'
							}`}
						>
							{tab.label}
						</button>
					);
				})}
			</nav>

			{chips.length > 0 ? (
				<ul
					className="flex flex-wrap gap-1.5 text-xs"
					aria-label="Applied filters"
				>
					{chips.map((chip) => (
						<li
							key={chip}
							className="min-w-0 break-words rounded-md border border-border bg-card px-2.5 py-1 text-muted-foreground"
						>
							{chip}
						</li>
					))}
				</ul>
			) : null}
		</header>
	);
}
