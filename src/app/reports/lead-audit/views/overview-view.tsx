'use client';

import { ArrowRightIcon } from '@heroicons/react/24/outline';
import { Button } from '@/components/ui/button';
import type { InvestigationMode } from '@/server/reports/lead-audit/investigation-types';
import { formatCount, formatRate } from '../figures';
import type { LeadAuditReport } from '../types';

interface OverviewViewProps {
	report: LeadAuditReport;
	onIntake: () => void;
	onOutreach: () => void;
	onHandoffs: () => void;
	onInvestigate: (mode: InvestigationMode) => void;
}

export default function OverviewView({
	report,
	onIntake,
	onOutreach,
	onHandoffs,
	onInvestigate,
}: OverviewViewProps) {
	const metrics = [
		{
			label: 'Leads recorded',
			value: formatCount(report.summary.leads_recorded),
			detail: 'Entered during the period',
			open: onIntake,
		},
		{
			label: 'Outreach completed',
			value: formatCount(report.work.summary.outreach_total),
			detail: 'Calls, emails and meetings',
			open: onOutreach,
		},
		{
			label: 'Proposal handoffs',
			value: formatCount(report.conversion.period.handoffs),
			detail: 'Handoffs recorded in the period',
			open: onHandoffs,
		},
	];
	const risks = report.current_state.risks.filter(
		({ key }) => key !== 'due_today'
	);
	return (
		<div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
			<section
				aria-labelledby="period-performance"
				className="rounded-xl border border-border bg-card text-card-foreground"
			>
				<div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
					<h2 id="period-performance" className="text-base font-semibold">
						Selected period
					</h2>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => onInvestigate('decisions')}
						className="text-primary"
					>
						Review Disqualify decisions
						<ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
					</Button>
				</div>
				<ul className="divide-y divide-border">
					{metrics.map(({ label, value, detail, open }) => (
						<li key={label}>
							<button
								type="button"
								onClick={open}
								className="flex min-h-16 w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5"
							>
								<span>
									<span className="block text-sm font-semibold">{label}</span>
									<span className="block text-xs text-muted-foreground">
										{detail}
									</span>
								</span>
								<span className="flex items-center gap-3">
									<span className="text-xl font-semibold tabular-nums">
										{value}
									</span>
									<ArrowRightIcon
										className="size-4 shrink-0 text-primary"
										aria-hidden="true"
									/>
								</span>
							</button>
						</li>
					))}
				</ul>
				<p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-5">
					Intake Cohort Conversion Rate:{' '}
					<strong className="font-semibold text-foreground">
						{formatRate(report.conversion.cohort.conversion_rate)}
					</strong>
					. This is not the sales win rate.
				</p>
			</section>
			<section
				aria-labelledby="performance-current-risks"
				className="rounded-xl border border-border bg-card text-card-foreground"
			>
				<div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
					<h2
						id="performance-current-risks"
						className="text-base font-semibold"
					>
						Current risks
					</h2>
				</div>
				<dl className="divide-y divide-border px-4 text-sm sm:px-5">
					{risks.map(({ key, label, count }) => (
						<div
							key={key}
							className="flex items-center justify-between gap-3 py-2.5"
						>
							<dt>{label}</dt>
							<dd className="font-semibold tabular-nums">
								{formatCount(count)}
							</dd>
						</div>
					))}
				</dl>
				<div className="space-y-1 border-t border-border px-4 py-2 sm:px-5">
					<p className="text-xs text-muted-foreground">
						Across all matching Leads, as of now. Counts can overlap.
					</p>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => onInvestigate('open')}
						className="-ml-2 text-primary"
					>
						Investigate open Leads
						<ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
					</Button>
				</div>
			</section>
		</div>
	);
}
