'use client';

import { useQuery } from '@tanstack/react-query';
import Modal from '@/components/ui/modal';
import { apiGet } from '@/lib/api-client';
import { formatHours, type ProjectRow } from './model';

/**
 * Who contributed the Logged Hours behind one matrix cell.
 *
 * One selection renders one dialog and runs one request. The dialog is only
 * mounted while its cell is selected, and the shared modal blocks the page
 * behind it, so a table never holds a dialog or query per cell.
 */

export type ContributorKind = 'employee' | 'external' | 'unattributed';

/**
 * One person in the breakdown. Names may repeat; `kind` and `id` are the
 * identity, so two people called "Asha" stay distinct.
 */
export interface Contributor {
	kind: ContributorKind;
	id: number;
	name: string;
	/** Unrounded Logged Hours for this person in the selected cell. */
	hours: number;
}

export interface ContributorBreakdown {
	contributors: Contributor[];
	/** Unrounded sum of every contributor, equal to the selected cell. */
	total: number;
}

export interface ContributorsResponse {
	success?: boolean;
	data?: ContributorBreakdown | null;
	error?: string;
}

export interface ContributorDetailsProps {
	/** Financial year start year, the same value the matrix requested. */
	year: number;
	/** The Project whose cell was selected. `id` is the stable identity. */
	project: ProjectRow;
	/** Zero-based April–March month index, 0 for April through 11 for March. */
	monthIndex: number;
	/** The matrix column label, for example `May 2026`. */
	monthLabel: string;
	onClose: () => void;
}

const KIND_LABELS: Record<ContributorKind, string> = {
	employee: 'Employee',
	external: 'External Team Member',
	unattributed: 'Unattributed',
};

export function contributorsUrl(
	year: number,
	projectId: number,
	monthIndex: number
): string {
	return `/api/reports/project-manhours/contributors?year=${year}&projectId=${projectId}&month=${monthIndex}`;
}

function projectLabel(project: ProjectRow): string {
	return project.number ? `${project.name} (${project.number})` : project.name;
}

/**
 * The cell breakdown: Project, month, each worker with their kind and hours,
 * and the unrounded total. A fresh query key per selection means a new cell
 * never shows the previous one while it loads. Failures, including a direct
 * 401/403, are distinct from a successful empty answer.
 */
export default function ContributorDetails({
	year,
	project,
	monthIndex,
	monthLabel,
	onClose,
}: ContributorDetailsProps) {
	const query = useQuery<ContributorsResponse>({
		queryKey: [
			'reports',
			'project-manhours',
			'contributors',
			year,
			project.id,
			monthIndex,
		],
		queryFn: () =>
			apiGet<ContributorsResponse>(
				contributorsUrl(year, project.id, monthIndex)
			),
		refetchOnWindowFocus: false,
		staleTime: 30_000,
	});

	const data = query.data?.data ?? null;
	const error = query.error?.message ?? query.data?.error;
	const status = (query.error as { status?: number } | null)?.status;
	const denied = status === 401 || status === 403;

	// A repeated display name is ambiguous on its own, so the identity that
	// the server grouped by is added: kind and stable id.
	const nameCounts = new Map<string, number>();
	for (const contributor of data?.contributors ?? []) {
		nameCounts.set(
			contributor.name,
			(nameCounts.get(contributor.name) ?? 0) + 1
		);
	}

	return (
		<Modal
			open
			onClose={onClose}
			title={`${projectLabel(project)} · ${monthLabel}`}
			size="md"
			footer={
				<button
					type="button"
					onClick={onClose}
					className="inline-flex h-9 items-center rounded-md border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:outline-none"
				>
					Close
				</button>
			}
		>
			<div data-testid="contributor-details" className="space-y-4">
				<p className="text-sm text-gray-600">
					Logged Hours for{' '}
					<span className="font-medium text-gray-900">{project.name}</span> in{' '}
					{monthLabel}.
				</p>

				{query.isPending ? (
					<p role="status" className="text-sm text-gray-500">
						Loading contributors…
					</p>
				) : error ? (
					<div
						role="alert"
						className="rounded-md border border-red-300 bg-red-50 p-4 text-sm text-red-700"
					>
						<p className="font-semibold">
							{denied
								? "You don't have permission to view contributors."
								: "Couldn't load contributors."}
						</p>
						<p className="mt-1 wrap-anywhere">{error}</p>
						<button
							type="button"
							onClick={() => query.refetch()}
							disabled={query.isFetching}
							className="mt-3 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
						>
							Retry
						</button>
					</div>
				) : !data || data.contributors.length === 0 ? (
					<p className="text-sm text-gray-500">
						No contributors recorded for this cell.
					</p>
				) : (
					<table className="min-w-full text-sm">
						<caption className="sr-only">
							Contributors to {project.name} in {monthLabel} by worker identity
						</caption>
						<thead className="bg-gray-50 text-xs tracking-wide text-gray-500 uppercase">
							<tr>
								<th scope="col" className="px-3 py-2 text-left font-semibold">
									Contributor
								</th>
								<th scope="col" className="px-3 py-2 text-left font-semibold">
									Type
								</th>
								<th scope="col" className="px-3 py-2 text-right font-semibold">
									Hours
								</th>
							</tr>
						</thead>
						<tbody>
							{data.contributors.map((contributor) => {
								const kindLabel =
									KIND_LABELS[contributor.kind] ?? contributor.kind;
								const ambiguous = (nameCounts.get(contributor.name) ?? 0) > 1;
								return (
									<tr
										key={`${contributor.kind}:${contributor.id}`}
										className="border-b border-gray-100"
									>
										<th
											scope="row"
											className="px-3 py-2 text-left font-medium text-gray-900"
										>
											{ambiguous
												? `${contributor.name} (${kindLabel} #${contributor.id})`
												: contributor.name}
										</th>
										<td className="px-3 py-2 text-gray-600">{kindLabel}</td>
										<td className="px-3 py-2 text-right text-gray-700 tabular-nums">
											{formatHours(contributor.hours)}
										</td>
									</tr>
								);
							})}
						</tbody>
						<tfoot className="bg-gray-50 font-semibold text-gray-900">
							<tr>
								<th scope="row" className="px-3 py-2 text-left">
									Total
								</th>
								<td className="px-3 py-2" />
								<td className="px-3 py-2 text-right tabular-nums">
									{formatHours(data.total)}
								</td>
							</tr>
						</tfoot>
					</table>
				)}
			</div>
		</Modal>
	);
}
