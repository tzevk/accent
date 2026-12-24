'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
	ArrowDownTrayIcon,
	ArrowPathIcon,
	ChevronDownIcon,
	ChevronUpDownIcon,
	ChevronUpIcon,
	MagnifyingGlassIcon,
	PrinterIcon,
	XMarkIcon,
} from '@heroicons/react/24/outline';
import Navbar from '@/components/Navbar';
import { useSessionRBAC } from '@/utils/client-rbac';
import { apiGet } from '@/lib/api-client';
import { hasProjectActivitiesFieldPermission } from '@/utils/report-permissions';
import { HoursCell } from './hours-cell';
import {
	EARLIEST_FINANCIAL_YEAR,
	currentYear,
	financialYearLabel,
	formatHours,
	rowTotal,
	selectView,
	viewSearchParams,
	type ProjectRow,
	type Report,
	type SortKey,
	type SortState,
} from './model';

/**
 * Project-wise Manhours: the April–March Logged Hours matrix across Projects
 * for one financial year. Access matches Project Status: super admin, Reports
 * read, or the Project Activities report grant (including its legacy key).
 */

interface SessionUser {
	is_super_admin?: boolean | number | null;
	field_permissions?: unknown;
}

interface ReportResponse {
	success?: boolean;
	data?: Report | null;
	error?: string;
}

const HEADER_CELL =
	'sticky top-0 border-b border-gray-200 bg-gray-50 px-3 py-2 font-semibold whitespace-nowrap print:static';
const BODY_PROJECT =
	'sticky left-0 z-10 border-b border-r border-gray-100 bg-white px-3 py-2 text-left font-medium text-gray-900 group-hover:bg-gray-50 print:static';
const BODY_TOTAL =
	'sticky right-0 z-10 border-b border-l border-gray-100 bg-white px-3 py-2 text-right font-semibold text-gray-900 tabular-nums group-hover:bg-gray-50 print:static';
const FOOTER_CELL =
	'sticky bottom-0 border-t border-gray-200 bg-gray-50 px-3 py-2 tabular-nums print:static';

/**
 * A4 landscape print of the whole filtered matrix. A fixed layout keeps all
 * fourteen columns on the sheet and wraps long Project names. The browser
 * repeats `thead` on each page; the totals row is a plain last row, because a
 * repeated grand total would read as a page total.
 */
const PRINT_STYLES = `
@media print {
	@page {
		size: A4 landscape;
		margin: 8mm;
	}
	.project-manhours-page nav,
	[data-slot='sidebar'] {
		display: none !important;
	}
	.content-with-sidebar,
	.project-manhours-content {
		padding: 0 !important;
	}
	.project-manhours-content {
		max-width: none !important;
	}
	.project-manhours-page h1 {
		font-size: 14pt;
	}
	.project-manhours-table {
		table-layout: fixed;
		width: 100%;
		font-size: 7.5pt;
	}
	.project-manhours-table thead {
		display: table-header-group;
		font-size: 7pt;
	}
	/* Chromium leaves button boxes out of repeated headers; print bare text. */
	.project-manhours-table thead button {
		display: contents;
	}
	.project-manhours-table tfoot {
		display: table-row-group;
	}
	.project-manhours-table tr {
		break-inside: avoid;
	}
	.project-manhours-table th,
	.project-manhours-table td,
	.project-manhours-table td > button {
		position: static !important;
		padding: 2px 3px !important;
	}
	.project-manhours-table td:has(> button) {
		padding: 0 !important;
	}
	.project-manhours-table th:first-child {
		width: 22%;
	}
	.project-manhours-table svg {
		display: none;
	}
}
`;

function SortControl({
	label,
	active,
	direction,
	onClick,
}: {
	label: string;
	active: boolean;
	direction: 'asc' | 'desc';
	onClick: () => void;
}) {
	const Icon = !active
		? ChevronUpDownIcon
		: direction === 'asc'
			? ChevronUpIcon
			: ChevronDownIcon;
	return (
		<button
			type="button"
			onClick={onClick}
			className="inline-flex items-center gap-1 rounded-sm hover:text-gray-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]"
		>
			{label}
			<Icon className="size-3 shrink-0" aria-hidden="true" />
		</button>
	);
}

function ProjectManhoursTable({
	report,
	rows,
	summary,
	sort,
	onSort,
}: {
	report: Report;
	rows: ProjectRow[];
	summary: { hours: number[]; total: number };
	sort: SortState | null;
	onSort: (key: SortKey) => void;
}) {
	const ariaSort = (key: SortKey): 'ascending' | 'descending' | 'none' =>
		sort?.key !== key
			? 'none'
			: sort.direction === 'asc'
				? 'ascending'
				: 'descending';

	return (
		<div
			role="region"
			aria-label="Project-wise Manhours matrix"
			tabIndex={0}
			className="relative max-h-[70vh] overflow-auto contain-inline-size rounded-lg border border-gray-200 bg-white shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D] print:contain-none print:max-h-none print:overflow-visible"
		>
			<table className="project-manhours-table min-w-full border-separate border-spacing-0 text-sm">
				<caption className="sr-only">
					Project-wise Manhours for {financialYearLabel(report.year)}
				</caption>
				<thead className="text-xs tracking-wide text-gray-500 uppercase">
					<tr>
						<th scope="col" className={`${HEADER_CELL} left-0 z-30 text-left`}>
							Project
						</th>
						{report.months.map((month, index) => (
							<th
								key={month}
								scope="col"
								aria-sort={ariaSort(index)}
								className={`${HEADER_CELL} z-20 text-right`}
							>
								<SortControl
									label={month}
									active={sort?.key === index}
									direction={sort?.direction ?? 'asc'}
									onClick={() => onSort(index)}
								/>
							</th>
						))}
						<th
							scope="col"
							aria-sort={ariaSort('total')}
							className={`${HEADER_CELL} right-0 z-30 text-right`}
						>
							<SortControl
								label="Total"
								active={sort?.key === 'total'}
								direction={sort?.direction ?? 'asc'}
								onClick={() => onSort('total')}
							/>
						</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => (
						<tr key={row.id} className="group">
							<th scope="row" className={BODY_PROJECT}>
								<span className="block max-w-[120px] truncate sm:max-w-[260px] print:max-w-none print:wrap-anywhere print:whitespace-normal">
									{row.name}
								</span>
								<span className="block text-xs font-normal text-gray-500">
									{row.number}
								</span>
							</th>
							{report.months.map((month, index) => (
								<HoursCell
									key={month}
									row={row}
									year={report.year}
									month={month}
									index={index}
									value={row.hours[index] ?? 0}
								/>
							))}
							<td className={BODY_TOTAL}>{formatHours(rowTotal(row))}</td>
						</tr>
					))}
				</tbody>
				<tfoot className="font-semibold text-gray-900">
					<tr>
						<th
							scope="row"
							className={`${FOOTER_CELL} left-0 z-30 border-r text-left`}
						>
							Total
						</th>
						{report.months.map((month, index) => (
							<td key={month} className={`${FOOTER_CELL} z-20 text-right`}>
								{formatHours(summary.hours[index] ?? 0)}
							</td>
						))}
						<td className={`${FOOTER_CELL} right-0 z-30 border-l text-right`}>
							{formatHours(summary.total)}
						</td>
					</tr>
				</tfoot>
			</table>
		</div>
	);
}

/** Save the server-built workbook; a failed response throws its message. */
async function downloadWorkbook(params: URLSearchParams): Promise<void> {
	const response = await fetch(
		`/api/reports/project-manhours/download?${params}`,
		{ credentials: 'include' }
	);
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as {
			error?: string;
		} | null;
		throw new Error(body?.error ?? `Request failed (${response.status})`);
	}
	const filename =
		/filename="([^"]+)"/.exec(
			response.headers.get('Content-Disposition') ?? ''
		)?.[1] ?? 'Project_Manhours.xlsx';
	const objectUrl = URL.createObjectURL(await response.blob());
	const link = document.createElement('a');
	link.href = objectUrl;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function AccessDenied() {
	return (
		<div className="flex min-h-[300px] items-center justify-center text-center">
			<div>
				<XMarkIcon className="mx-auto mb-2 h-8 w-8 text-red-500" />
				<h2 className="text-lg font-bold text-gray-800">Access Denied</h2>
				<p className="text-sm text-gray-500">
					You don&apos;t have permission to view this report.
				</p>
			</div>
		</div>
	);
}

export default function ProjectManhoursPage() {
	const {
		loading: authLoading,
		user,
		can,
		RESOURCES,
		PERMISSIONS,
	} = useSessionRBAC() as {
		loading: boolean;
		user: SessionUser | null;
		can: (resource: string, permission: string) => boolean;
		RESOURCES: { REPORTS: string };
		PERMISSIONS: { READ: string };
	};

	const [year, setYear] = useState(() => currentYear());
	const [search, setSearch] = useState('');
	const [showZeroHours, setShowZeroHours] = useState(false);
	const [sort, setSort] = useState<SortState | null>(null);

	const years = useMemo(() => {
		const latest = currentYear();
		return Array.from(
			{ length: Math.max(1, latest - EARLIEST_FINANCIAL_YEAR + 1) },
			(_, index) => latest - index
		);
	}, []);

	const isSuperAdmin =
		user?.is_super_admin === true || user?.is_super_admin === 1;
	const hasReportsRead =
		!!can &&
		!!RESOURCES &&
		!!PERMISSIONS &&
		can(RESOURCES.REPORTS, PERMISSIONS.READ);
	const hasFieldGrant = hasProjectActivitiesFieldPermission(user);
	const hasAccess = isSuperAdmin || hasReportsRead || hasFieldGrant;

	const reportQuery = useQuery<ReportResponse>({
		queryKey: ['reports', 'project-manhours', year],
		queryFn: () => apiGet(`/api/reports/project-manhours?year=${year}`),
		enabled: hasAccess,
		refetchOnWindowFocus: false,
		staleTime: 30_000,
	});

	const report = reportQuery.data?.data ?? null;
	const error = reportQuery.error?.message ?? reportQuery.data?.error;
	const errorStatus = (reportQuery.error as { status?: number } | null)?.status;
	const isDenied = errorStatus === 401 || errorStatus === 403;
	const isLoading =
		reportQuery.isLoading || (reportQuery.isFetching && !reportQuery.data);

	const view = useMemo(
		() => selectView(report?.rows ?? [], { search, showZeroHours, sort }),
		[report, search, showZeroHours, sort]
	);
	const hasFilters = search.trim() !== '' || showZeroHours;
	const clearFilters = () => {
		setSearch('');
		setShowZeroHours(false);
	};
	const toggleSort = (key: SortKey) =>
		setSort((current) =>
			current?.key === key
				? {
						key,
						direction: current.direction === 'asc' ? 'desc' : 'asc',
					}
				: { key, direction: 'asc' }
		);

	const download = useMutation({
		mutationFn: () =>
			downloadWorkbook(viewSearchParams(year, { search, showZeroHours, sort })),
	});

	if (authLoading) {
		return (
			<div className="min-h-[calc(100dvh-4rem)] bg-gray-50">
				<Navbar />
				<div
					role="status"
					className="flex min-h-[50vh] items-center justify-center text-sm text-gray-500"
				>
					Checking access…
				</div>
			</div>
		);
	}

	if (!hasAccess) {
		return (
			<div className="min-h-[calc(100dvh-4rem)] bg-gray-50 px-4">
				<Navbar />
				<AccessDenied />
			</div>
		);
	}

	return (
		<div className="project-manhours-page min-h-[calc(100dvh-4rem)] bg-gray-50 print:bg-white">
			<style>{PRINT_STYLES}</style>
			<Navbar />
			<div className="project-manhours-content mx-auto w-full max-w-[1600px] px-4 pt-6 pb-8 sm:px-6 lg:px-8 xl:px-12 2xl:px-16">
				<header className="flex flex-wrap items-end justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold text-gray-900 xl:text-4xl">
							Project-wise Manhours
						</h1>
						<p className="mt-1 text-sm text-gray-600 print:hidden">
							Logged Hours by Project for one April–March financial year.
						</p>
						<p className="hidden text-sm text-gray-600 print:block">
							Financial year {financialYearLabel(year)}
							{search.trim() && ` · Search: ${search.trim()}`}
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-3 print:hidden">
						<label
							htmlFor="project-manhours-year"
							className="text-sm font-medium text-gray-700"
						>
							Financial year
						</label>
						<select
							id="project-manhours-year"
							value={year}
							onChange={(event) => setYear(Number(event.target.value))}
							className="min-h-9 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-900 focus:border-[#64126D] focus:ring-2 focus:ring-[#64126D]/30 focus:outline-none"
						>
							{years.map((option) => (
								<option key={option} value={option}>
									{financialYearLabel(option)}
								</option>
							))}
						</select>
						<button
							type="button"
							onClick={() => reportQuery.refetch()}
							disabled={isLoading}
							className="inline-flex min-h-9 items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
						>
							<ArrowPathIcon
								className={`size-4 ${isLoading ? 'animate-spin' : ''}`}
							/>
							Refresh
						</button>
						<button
							type="button"
							onClick={() => download.mutate()}
							disabled={
								download.isPending || Boolean(error) || view.rows.length === 0
							}
							className="inline-flex min-h-9 items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
						>
							<ArrowDownTrayIcon className="size-4" aria-hidden="true" />
							{download.isPending ? 'Preparing Excel…' : 'Download Excel'}
						</button>
						<button
							type="button"
							onClick={() => window.print()}
							disabled={Boolean(error) || view.rows.length === 0}
							className="inline-flex min-h-9 items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
						>
							<PrinterIcon className="size-4" aria-hidden="true" />
							Print
						</button>
					</div>
				</header>

				{download.error && (
					<p
						role="alert"
						className="mt-4 rounded-md border border-red-300 bg-red-50 px-4 py-2 text-sm wrap-anywhere text-red-700 print:hidden"
					>
						Couldn&apos;t download the Excel file: {download.error.message}
					</p>
				)}

				<section className="mt-6">
					{error ? (
						isDenied ? (
							<AccessDenied />
						) : (
							<div
								role="alert"
								className="rounded-lg border border-red-300 bg-red-50 p-6 text-center text-sm text-red-700"
							>
								<h2 className="text-lg font-bold">
									Couldn&apos;t load Project-wise Manhours
								</h2>
								<p className="mt-1 wrap-anywhere">{error}</p>
								<button
									type="button"
									onClick={() => reportQuery.refetch()}
									className="mt-4 rounded-md bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
								>
									Retry
								</button>
							</div>
						)
					) : isLoading ? (
						<div
							role="status"
							className="flex min-h-[300px] items-center justify-center rounded-lg border border-gray-200 bg-white p-4 text-center text-sm text-gray-500"
						>
							Loading Project-wise Manhours…
						</div>
					) : (
						<>
							{report && report.rows.length > 0 && (
								<div className="mb-4 flex flex-wrap items-end justify-between gap-3 print:hidden">
									<div className="flex flex-wrap items-end gap-4">
										<div>
											<label
												htmlFor="project-manhours-search"
												className="mb-1 block text-sm font-medium text-gray-700"
											>
												Search Projects
											</label>
											<div className="relative">
												<MagnifyingGlassIcon
													aria-hidden="true"
													className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-gray-400"
												/>
												<input
													id="project-manhours-search"
													type="text"
													value={search}
													onChange={(event) => setSearch(event.target.value)}
													placeholder="Project name, number or client"
													className="min-h-9 w-64 rounded-md border border-gray-300 bg-white py-1.5 pr-9 pl-9 text-sm text-gray-900 focus:border-[#64126D] focus:ring-2 focus:ring-[#64126D]/30 focus:outline-none"
												/>
												{search && (
													<button
														type="button"
														aria-label="Clear search"
														onClick={() => setSearch('')}
														className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-gray-400 hover:text-gray-700"
													>
														<XMarkIcon className="size-4" />
													</button>
												)}
											</div>
										</div>
										<label
											htmlFor="project-manhours-zero"
											className="inline-flex min-h-9 items-center gap-2 text-sm font-medium text-gray-700"
										>
											<input
												id="project-manhours-zero"
												type="checkbox"
												checked={showZeroHours}
												onChange={(event) =>
													setShowZeroHours(event.target.checked)
												}
												className="size-4 rounded border-gray-300 accent-[#64126D] focus:ring-2 focus:ring-[#64126D]/30"
											/>
											Show zero-hour Projects
										</label>
										{hasFilters && (
											<button
												type="button"
												onClick={clearFilters}
												className="min-h-9 rounded-md px-3 py-1.5 text-sm font-medium text-[#64126D] hover:bg-[#64126D]/5"
											>
												Clear filters
											</button>
										)}
									</div>
									<p className="text-sm text-gray-500">
										Showing {view.rows.length} of {report.rows.length} Projects
									</p>
								</div>
							)}
							{view.rows.length === 0 ? (
								<div className="rounded-lg border border-gray-200 bg-white p-8 text-center text-sm text-gray-500">
									<p>
										{search.trim()
											? 'No Projects match your filters.'
											: 'No Projects with Logged Hours in this financial year.'}
									</p>
									{view.hiddenZeroHours > 0 && (
										<p className="mt-1 text-xs text-gray-400">
											{view.hiddenZeroHours} zero-hour Project
											{view.hiddenZeroHours === 1 ? ' is' : 's are'} hidden.
										</p>
									)}
								</div>
							) : (
								<ProjectManhoursTable
									report={report as Report}
									rows={view.rows}
									summary={{ hours: view.hours, total: view.total }}
									sort={sort}
									onSort={toggleSort}
								/>
							)}
						</>
					)}
				</section>
			</div>
		</div>
	);
}
