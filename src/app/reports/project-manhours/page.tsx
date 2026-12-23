'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowPathIcon, XMarkIcon } from '@heroicons/react/24/outline';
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
	totals,
	type ProjectRow,
	type Report,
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

function ProjectManhoursTable({
	report,
	rows,
	summary,
}: {
	report: Report;
	rows: ProjectRow[];
	summary: { hours: number[]; total: number };
}) {
	return (
		<div className="overflow-x-auto rounded-lg border border-gray-200 bg-white shadow-sm">
			<table className="min-w-full text-sm">
				<caption className="sr-only">
					Project-wise Manhours for {financialYearLabel(report.year)}
				</caption>
				<thead className="bg-gray-50 text-xs tracking-wide text-gray-500 uppercase">
					<tr>
						<th scope="col" className="px-3 py-2 text-left font-semibold">
							Project
						</th>
						{report.months.map((month) => (
							<th
								key={month}
								scope="col"
								className="px-3 py-2 text-right font-semibold whitespace-nowrap"
							>
								{month}
							</th>
						))}
						<th scope="col" className="px-3 py-2 text-right font-semibold">
							Total
						</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => (
						<tr key={row.id} className="hover:bg-gray-50">
							<th
								scope="row"
								className="px-3 py-2 text-left font-medium text-gray-900"
							>
								<span className="block">{row.name}</span>
								<span className="block text-xs font-normal text-gray-500">
									{row.number}
								</span>
							</th>
							{report.months.map((month, index) => (
								<HoursCell key={month} value={row.hours[index] ?? 0} />
							))}
							<td className="border-b border-gray-100 px-3 py-2 text-right font-semibold text-gray-900 tabular-nums">
								{formatHours(row.total)}
							</td>
						</tr>
					))}
				</tbody>
				<tfoot className="bg-gray-50 font-semibold text-gray-900">
					<tr>
						<th scope="row" className="px-3 py-2 text-left">
							Total
						</th>
						{report.months.map((month, index) => (
							<td
								key={month}
								className="border-t border-gray-200 px-3 py-2 text-right tabular-nums"
							>
								{formatHours(summary.hours[index] ?? 0)}
							</td>
						))}
						<td className="border-t border-gray-200 px-3 py-2 text-right tabular-nums">
							{formatHours(summary.total)}
						</td>
					</tr>
				</tfoot>
			</table>
		</div>
	);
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

	// #534 shows recorded effort only; the zero-hour toggle belongs to the
	// filtering slice.
	const visibleRows = useMemo(
		() => (report?.rows ?? []).filter((row) => row.total !== 0),
		[report]
	);
	const summary = useMemo(() => totals(visibleRows), [visibleRows]);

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
		<div className="min-h-[calc(100dvh-4rem)] bg-gray-50 print:bg-white">
			<Navbar />
			<div className="mx-auto w-full max-w-[1600px] px-4 pt-6 pb-8 sm:px-6 lg:px-8 xl:px-12 2xl:px-16">
				<header className="flex flex-wrap items-end justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold text-gray-900 xl:text-4xl">
							Project-wise Manhours
						</h1>
						<p className="mt-1 text-sm text-gray-600">
							Logged Hours by Project for one April–March financial year.
							Zero-hour Projects stay hidden.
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
					</div>
				</header>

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
					) : !report || visibleRows.length === 0 ? (
						<div className="rounded-lg border border-gray-200 bg-white p-8 text-center text-sm text-gray-500">
							No Projects with Logged Hours in this financial year.
						</div>
					) : (
						<ProjectManhoursTable
							report={report}
							rows={visibleRows}
							summary={summary}
						/>
					)}
				</section>
			</div>
		</div>
	);
}
