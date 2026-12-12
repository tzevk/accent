'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import type { SalaryPayTerms } from '@/lib/salary-pay-terms';
import type {
	SalaryCtcProjection,
	SalaryDirectoryCounts,
	SalaryDirectoryRow,
} from '@/lib/salary-profile-directory';
import { useSalaryProfileDirectory } from '@/hooks/useSalaryProfiles';
import {
	displayDate,
	payBasisLabel,
	payTermAmountLabel,
	statusLabel,
} from '@/components/salary-profiles/salary-profile-form';
import {
	salaryWorkspaceHref,
	type SalaryWorkspaceStream,
} from '@/components/salary-profiles/salary-workspace-url';

const PAGE_SIZE = 25;

const STREAM_TABS: ReadonlyArray<{
	value: SalaryWorkspaceStream;
	label: string;
}> = [
	{ value: 'all', label: 'All' },
	{ value: 'payroll', label: 'Payroll' },
	{ value: 'contract', label: 'Contract' },
	{ value: 'missing', label: 'Missing Profile' },
];

const CLASSIFICATION_TONES: Record<string, string> = {
	current: 'bg-emerald-50 text-emerald-800',
	scheduled: 'bg-blue-50 text-blue-800',
	previous: 'bg-muted text-muted-foreground',
	cancelled: 'bg-amber-50 text-amber-900',
};

const LABEL_CLASS = 'mb-1.5 block text-xs font-medium text-muted-foreground';
const INPUT_CLASS =
	'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40';
const LINK_CLASS =
	'font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';
const PAGE_BUTTON_CLASS =
	'inline-flex h-8 items-center rounded-md border border-input bg-background px-2.5 text-sm font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

function Badge({
	children,
	tone = 'bg-muted text-muted-foreground',
}: {
	children: ReactNode;
	tone?: string;
}) {
	return (
		<span
			className={cn(
				'inline-flex items-center whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-medium leading-5',
				tone
			)}
		>
			{children}
		</span>
	);
}

function CtcText({ ctc }: { ctc: SalaryCtcProjection | null | undefined }) {
	if (!ctc || ctc.status === 'missing' || ctc.amount === null) {
		return (
			<span className="text-sm text-muted-foreground">
				{ctc?.status === 'invalid' ? 'Invalid CTC' : 'CTC not recorded'}
			</span>
		);
	}
	return (
		<span className="text-sm text-foreground">
			<span className="font-semibold tabular-nums">
				{formatCurrency(ctc.amount)}
			</span>
			<span className="ml-1 text-xs text-muted-foreground">monthly CTC</span>
			{ctc.legacy_fallback && (
				<span className="ml-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-900">
					legacy {ctc.source === 'gross' ? 'gross' : 'gross salary'}
				</span>
			)}
		</span>
	);
}

function PayTermsText({ terms }: { terms: SalaryPayTerms }) {
	if (!terms || terms.pay_basis === null) {
		return (
			<span className="text-xs text-muted-foreground">Legacy pay terms</span>
		);
	}
	const amount =
		terms.pay_basis === 'monthly'
			? terms.agreed_monthly_gross
			: terms.agreed_hourly_wage;
	return (
		<span className="text-xs text-muted-foreground">
			<span>{payBasisLabel(terms.pay_basis)}</span> ·{' '}
			<span>{payTermAmountLabel(terms.pay_basis)}</span>{' '}
			<span className="font-semibold tabular-nums text-foreground">
				{amount === null ? 'Not recorded' : formatCurrency(amount)}
			</span>
		</span>
	);
}

function AgreementCell({ row }: { row: SalaryDirectoryRow }) {
	if (row.state === 'ambiguous') {
		return (
			<div className="space-y-1">
				<Badge tone="bg-amber-50 text-amber-900">Ambiguous agreement</Badge>
				<p className="text-xs text-muted-foreground">
					{row.conflict_ids.length > 1
						? `${row.conflict_ids.length} agreements cover ${displayDate(
								row.anchor
							)}. Review before relying on it.`
						: `Agreement history conflicts at ${displayDate(
								row.anchor
							)}. Review before relying on it.`}
				</p>
			</div>
		);
	}
	if (row.state === 'unavailable' || !row.agreement) {
		return (
			<div className="space-y-1">
				<Badge tone="bg-destructive/10 text-destructive">
					No salary profile
				</Badge>
				<p className="text-xs text-muted-foreground">
					No agreement covers {displayDate(row.anchor)}.
				</p>
			</div>
		);
	}
	const agreement = row.agreement;
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge
					tone={
						agreement.pay_stream === 'contract'
							? 'bg-muted text-foreground'
							: 'bg-secondary text-secondary-foreground'
					}
				>
					{agreement.pay_stream === 'contract' ? 'Contract' : 'Payroll'}
				</Badge>
				<Badge
					tone={
						CLASSIFICATION_TONES[agreement.classification] ??
						'bg-muted text-muted-foreground'
					}
				>
					{agreement.classification.charAt(0).toUpperCase() +
						agreement.classification.slice(1)}
				</Badge>
				{agreement.used && (
					<Badge tone="bg-emerald-50 text-emerald-800">Used by payroll</Badge>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				{displayDate(agreement.effective_from)} –{' '}
				{agreement.effective_to
					? displayDate(agreement.effective_to)
					: 'Open-ended'}
				{' · '}
				{agreement.salary_type}
			</p>
			<CtcText ctc={agreement.ctc} />
			<PayTermsText terms={agreement.pay_terms} />
		</div>
	);
}

function streamCount(
	counts: SalaryDirectoryCounts | undefined,
	stream: SalaryWorkspaceStream
): number | null {
	if (!counts) return null;
	return stream === 'all' ? counts.total : counts[stream];
}

export interface SalaryProfileListProps {
	date: string;
	stream: SalaryWorkspaceStream;
	includeInactive: boolean;
	onFiltersChange: (filters: {
		date: string;
		stream: SalaryWorkspaceStream;
		includeInactive: boolean;
	}) => void;
}

/**
 * The Payroll → Salary Profiles directory (#444).
 *
 * Salary Type, not Employee Type, decides the Payroll/Contract stream.
 * Date, stream and inactive visibility come from the route; search and
 * pagination are local to this view.
 */
export function SalaryProfileList({
	date,
	stream,
	includeInactive,
	onFiltersChange,
}: SalaryProfileListProps) {
	const [searchInput, setSearchInput] = useState('');
	const [search, setSearch] = useState('');
	const criteriaKey = `${date}\u0000${stream}\u0000${includeInactive}`;
	// Pagination belongs to the criteria it was chosen under. Filter changes
	// start at page 1 on the first render, including external deep links.
	const [pagination, setPagination] = useState({
		criteria: criteriaKey,
		page: 1,
	});
	const page = pagination.criteria === criteriaKey ? pagination.page : 1;

	function changePage(nextPage: number) {
		setPagination({ criteria: criteriaKey, page: Math.max(1, nextPage) });
	}

	useEffect(() => {
		const nextSearch = searchInput.trim();
		if (nextSearch === search) return;
		const timer = window.setTimeout(() => {
			setSearch(nextSearch);
			setPagination({ criteria: criteriaKey, page: 1 });
		}, 300);
		return () => window.clearTimeout(timer);
	}, [searchInput, search, criteriaKey]);

	const request = useMemo(
		() => ({ date, search, stream, includeInactive, page, limit: PAGE_SIZE }),
		[date, search, stream, includeInactive, page]
	);
	const directoryQuery = useSalaryProfileDirectory(request, Boolean(date));

	const payload = directoryQuery.data;
	const rows = payload?.data ?? [];
	const counts = payload?.counts;
	const currentPage = payload?.page ?? page;
	const totalPages =
		payload && payload.total > 0 ? Math.ceil(payload.total / payload.limit) : 1;
	const hasNextPage = payload !== undefined && currentPage < totalPages;
	const showEmptyNavigation =
		rows.length === 0 && (currentPage > 1 || hasNextPage);

	return (
		<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
			<header className="mb-5">
				<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
					<div className="min-w-0">
						<h1 className="text-xl font-semibold tracking-tight text-foreground">
							Salary Profiles
						</h1>
						<p className="mt-1 max-w-2xl text-sm text-muted-foreground">
							Salary Type decides the pay stream; Employee Type is only a
							directory category. Active employees without an agreement stay
							listed.
						</p>
					</div>
					<div className="flex shrink-0 items-center gap-3 text-sm">
						<Link href="/admin/payroll" className={LINK_CLASS}>
							Payroll Run
						</Link>
						<Link href="/admin/payroll/rates" className={LINK_CLASS}>
							Component Rates
						</Link>
					</div>
				</div>
			</header>

			<div className="mb-4 flex flex-wrap items-end gap-4 border-b border-border pb-4">
				<div className="shrink-0">
					<label htmlFor="salary-directory-date" className={LABEL_CLASS}>
						Agreements as of
					</label>
					<input
						id="salary-directory-date"
						type="date"
						value={date}
						onChange={(event) =>
							onFiltersChange({
								date: event.target.value,
								stream,
								includeInactive,
							})
						}
						className={cn(INPUT_CLASS, 'w-40')}
					/>
				</div>
				<div className="min-w-0 flex-1 basis-60 sm:max-w-sm">
					<label htmlFor="salary-directory-search" className={LABEL_CLASS}>
						Search employees
					</label>
					<input
						id="salary-directory-search"
						type="search"
						value={searchInput}
						onChange={(event) => setSearchInput(event.target.value)}
						placeholder="Name, employee code or department"
						autoComplete="off"
						className={cn(INPUT_CLASS, 'w-full')}
					/>
				</div>
				<label className="flex min-h-9 shrink-0 items-center gap-2 text-sm text-foreground">
					<input
						type="checkbox"
						checked={includeInactive}
						onChange={(event) =>
							onFiltersChange({
								date,
								stream,
								includeInactive: event.target.checked,
							})
						}
						className="h-4 w-4 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					/>
					Show inactive employees
				</label>

				<fieldset className="min-w-0 sm:ml-auto">
					<legend className={LABEL_CLASS}>Pay stream</legend>
					<div className="flex flex-wrap items-center gap-1">
						{STREAM_TABS.map((tab) => {
							const count = streamCount(counts, tab.value);
							return (
								<button
									key={tab.value}
									type="button"
									aria-pressed={stream === tab.value}
									onClick={() =>
										onFiltersChange({
											date,
											stream: tab.value,
											includeInactive,
										})
									}
									className={cn(
										'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
										stream === tab.value
											? 'bg-secondary font-medium text-secondary-foreground'
											: 'text-muted-foreground hover:bg-muted hover:text-foreground'
									)}
								>
									{tab.label}
									{count !== null && (
										<span
											aria-hidden="true"
											className="min-w-4 text-center text-xs tabular-nums"
										>
											{count}
										</span>
									)}
								</button>
							);
						})}
					</div>
				</fieldset>

				{counts && counts.ambiguous > 0 && (
					<p className="basis-full rounded-md bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
						{counts.ambiguous} Employee
						{counts.ambiguous === 1 ? '' : 's'} with conflicting agreement
						history. Conflicts are not counted as Payroll, Contract or Missing;
						open the profile to review.
					</p>
				)}
			</div>

			{!date ? (
				<p
					role="status"
					className="border-b border-border py-6 text-sm text-muted-foreground"
				>
					Choose an as-of date to list salary profiles.
				</p>
			) : directoryQuery.isPending ? (
				<p
					role="status"
					className="border-b border-border py-6 text-sm text-muted-foreground"
				>
					Loading salary profiles…
				</p>
			) : directoryQuery.isError ? (
				<div
					role="alert"
					className="flex flex-col gap-3 border-b border-border py-4 text-sm sm:flex-row sm:items-center sm:justify-between"
				>
					<p className="text-destructive">
						Unable to load salary profiles: {directoryQuery.error?.message}
					</p>
					<div className="flex shrink-0 items-center gap-2">
						{page > 1 && (
							<button
								type="button"
								onClick={() => changePage(Math.max(1, page - 1))}
								className={PAGE_BUTTON_CLASS}
							>
								Previous page
							</button>
						)}
						<button
							type="button"
							onClick={() => void directoryQuery.refetch()}
							className={PAGE_BUTTON_CLASS}
						>
							Retry
						</button>
					</div>
				</div>
			) : rows.length === 0 ? (
				<>
					<p
						role="status"
						className="border-b border-border py-6 text-sm text-muted-foreground"
					>
						No Employees match the selected date and filters.
						{payload && payload.total > 0
							? ' This page is past the end of the results; use Previous page.'
							: ''}
					</p>
					{showEmptyNavigation && (
						<nav
							aria-label="Salary profile pages"
							className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
						>
							<p className="text-sm tabular-nums text-muted-foreground">
								Page {currentPage}
							</p>
							<div className="flex items-center gap-2">
								<button
									type="button"
									disabled={currentPage <= 1}
									onClick={() => changePage(Math.max(1, currentPage - 1))}
									className={PAGE_BUTTON_CLASS}
								>
									Previous page
								</button>
								<button
									type="button"
									disabled={!hasNextPage}
									onClick={() => changePage(currentPage + 1)}
									className={PAGE_BUTTON_CLASS}
								>
									Next page
								</button>
							</div>
						</nav>
					)}
				</>
			) : (
				<>
					<ul className="divide-y divide-border border-b border-border">
						{rows.map((row) => {
							const href = salaryWorkspaceHref({
								employeeId: row.id,
								date,
								stream,
								includeInactive,
							});
							return (
								<li
									key={row.id}
									className="grid gap-3 py-3.5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-center"
								>
									<div className="min-w-0">
										<Link
											href={href}
											aria-label={`Open salary profile for ${row.full_name} (${row.employee_id})`}
											className={LINK_CLASS}
										>
											{row.full_name}
										</Link>
										<p className="mt-0.5 text-xs text-muted-foreground">
											{row.employee_id}
											{row.department ? ` · ${row.department}` : ''}
										</p>
										<p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
											<span>
												Employee Type:{' '}
												<span className="text-foreground">
													{row.employee_type || 'Not set'}
												</span>
											</span>
											<Badge
												tone={
													row.status === 'active'
														? 'bg-emerald-50 text-emerald-800'
														: 'bg-muted text-muted-foreground'
												}
											>
												{statusLabel(row.status)}
											</Badge>
											{row.exit_date && (
												<span>Exited {displayDate(row.exit_date)}</span>
											)}
										</p>
									</div>
									<div className="min-w-0">
										<AgreementCell row={row} />
									</div>
								</li>
							);
						})}
					</ul>

					{payload && (
						<nav
							aria-label="Salary profile pages"
							className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
						>
							<p
								role="status"
								aria-live="polite"
								className="text-sm tabular-nums text-muted-foreground"
							>
								Showing {(payload.page - 1) * payload.limit + 1}–
								{(payload.page - 1) * payload.limit + rows.length} of{' '}
								{payload.total}
								{directoryQuery.isFetching ? ' · Updating…' : ''}
							</p>
							<div className="flex items-center gap-2">
								<button
									type="button"
									disabled={currentPage <= 1}
									onClick={() => changePage(Math.max(1, currentPage - 1))}
									className={PAGE_BUTTON_CLASS}
								>
									Previous page
								</button>
								<button
									type="button"
									disabled={!hasNextPage}
									onClick={() => changePage(currentPage + 1)}
									className={PAGE_BUTTON_CLASS}
								>
									Next page
								</button>
							</div>
						</nav>
					)}
				</>
			)}
		</div>
	);
}
