'use client';

import { useId, useState, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiDelete, apiGet, apiPost, apiPut } from '@/lib/api-client';
import { WorkPeriodFields } from '@/components/WorkPeriodFields';
import type { WorkPeriodFieldsValue } from '@/components/WorkPeriodFields';
import { shiftIstDate, weekStartFor } from '@/lib/work-periods';

type Id = string | number;

interface ManagerAssignment {
	id: Id;
	employeeName: string;
	activityName: string;
	subActivityName: string | null;
	memberKind?: 'employee' | 'external' | string | null;
	vendorName?: string | null;
}

interface WorkPeriodRow {
	id: Id;
	assignmentId: Id;
	projectId: Id;
	activityId: Id;
	employeeId: Id;
	userId: Id;
	projectCode: string;
	projectName: string;
	discipline: string;
	activityName: string;
	subActivityName: string | null;
	employeeName: string;
	memberKind?: 'employee' | 'external' | string | null;
	vendorName?: string | null;
	start: string;
	end: string;
	quantity: string | number;
	dateCompleted: string;
	remarks: string;
	durationSeconds: number;
	weekSeconds: number;
	weekQuantity: string | number;
	editable: boolean;
}

interface ProjectWorkPeriodsData {
	canLog: boolean;
	today: string;
	weekStart: string;
	periods: WorkPeriodRow[];
	assignments?: ManagerAssignment[];
}

interface WorkPeriodsResponse {
	success: boolean;
	data: ProjectWorkPeriodsData;
}

interface MutationResponse {
	success: boolean;
	data: { id: Id };
}

type PeriodMutation =
	| {
			kind: 'create';
			assignmentId: Id;
			value: WorkPeriodFieldsValue;
	  }
	| {
			kind: 'update';
			period: WorkPeriodRow;
			value: WorkPeriodFieldsValue;
	  }
	| {
			kind: 'delete';
			period: WorkPeriodRow;
	  };

const EMPTY_FIELDS: WorkPeriodFieldsValue = {
	start: '',
	end: '',
	quantity: '',
	dateCompleted: '',
	remarks: '',
};

function errorMessage(error: unknown) {
	return error instanceof Error
		? error.message
		: 'The work period could not be saved. Please try again.';
}

function formatDuration(seconds: number) {
	const totalMinutes = Math.round(seconds / 60);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return `${minutes}m`;
	return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function externalBadgeLabel(vendorName?: string | null) {
	const vendor = vendorName?.trim();
	return vendor ? `External · ${vendor}` : 'External';
}

function isExternalMember(
	member:
		| {
				memberKind?: string | null;
		  }
		| null
		| undefined
) {
	return member?.memberKind === 'external';
}

function assignmentLabel(assignment: ManagerAssignment) {
	const activity = assignment.subActivityName
		? `${assignment.activityName} / ${assignment.subActivityName}`
		: assignment.activityName;
	const name = isExternalMember(assignment)
		? `${assignment.employeeName} (${externalBadgeLabel(assignment.vendorName)})`
		: assignment.employeeName;
	return `${name} — ${activity}`;
}

function fieldsFromPeriod(period: WorkPeriodRow): WorkPeriodFieldsValue {
	return {
		start: period.start,
		end: period.end,
		quantity: String(period.quantity ?? ''),
		dateCompleted: period.dateCompleted,
		remarks: period.remarks,
	};
}

function withDefaultDateCompleted(
	previous: WorkPeriodFieldsValue,
	next: WorkPeriodFieldsValue
): WorkPeriodFieldsValue {
	const previousEndDate = previous.end.slice(0, 10);
	const nextEndDate = next.end.slice(0, 10);
	const hasCustomDate =
		Boolean(next.dateCompleted) && next.dateCompleted !== previousEndDate;
	return {
		...next,
		dateCompleted: hasCustomDate ? next.dateCompleted : nextEndDate,
	};
}

/**
 * Manager corrections live beside Project Activities but use their own
 * requests. The enclosing project form only owns estimates and assignments.
 */
export default function ProjectWorkPeriods({ projectId }: { projectId: Id }) {
	const headingId = useId();
	const queryClient = useQueryClient();
	const [selectedWeek, setSelectedWeek] = useState<string | null>(null);
	const queryKey = [
		'project-work-periods',
		String(projectId),
		selectedWeek ?? 'current',
	] as const;
	const [newAssignmentId, setNewAssignmentId] = useState<Id | ''>('');
	const [newFields, setNewFields] =
		useState<WorkPeriodFieldsValue>(EMPTY_FIELDS);
	const [editing, setEditing] = useState<WorkPeriodRow | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<WorkPeriodRow | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const periodsQuery = useQuery({
		queryKey,
		enabled: projectId !== '',
		queryFn: async (): Promise<ProjectWorkPeriodsData> => {
			const response = await apiGet<WorkPeriodsResponse>('/api/work-periods', {
				projectId,
				week: selectedWeek ?? undefined,
			});
			if (!response?.success || !response.data) {
				throw new Error('Work periods could not be loaded for this project.');
			}
			return response.data;
		},
	});

	const saveMutation = useMutation({
		mutationFn: async (input: PeriodMutation): Promise<MutationResponse> => {
			let response: MutationResponse;
			if (input.kind === 'create') {
				response = await apiPost<MutationResponse>('/api/work-periods', {
					manager: true,
					projectId,
					assignmentId: input.assignmentId,
					...input.value,
				});
			} else if (input.kind === 'update') {
				response = await apiPut<MutationResponse>('/api/work-periods', {
					manager: true,
					projectId,
					id: input.period.id,
					...input.value,
				});
			} else {
				response = await apiDelete<MutationResponse>('/api/work-periods', {
					manager: true,
					projectId,
					id: input.period.id,
				});
			}
			if (!response?.success) {
				throw new Error('The work period change was not saved.');
			}
			return response;
		},
		onSuccess: async (_response, input) => {
			if (input.kind === 'create') {
				const endDate = input.value.end.slice(0, 10);
				if (endDate) setSelectedWeek(weekStartFor(endDate));
			}
			await queryClient.invalidateQueries({ queryKey });
			setDeleteTarget(null);
			setNotice(
				input.kind === 'create'
					? 'Work period added.'
					: input.kind === 'update'
						? 'Work period updated.'
						: 'Work period deleted.'
			);
			if (input.kind === 'create') {
				setNewFields(EMPTY_FIELDS);
			} else if (input.kind === 'update') {
				setEditing(null);
			}
		},
	});

	const assignments = periodsQuery.data?.assignments ?? [];
	const periods = periodsQuery.data?.periods ?? [];
	const activeWeek = selectedWeek ?? periodsQuery.data?.weekStart ?? null;
	const selectedAssignmentId =
		newAssignmentId || (assignments.length > 0 ? assignments[0].id : '');
	const activeFields = editing ? fieldsFromPeriod(editing) : newFields;
	const busy = saveMutation.isPending;
	const fieldsDisabled = busy || (!editing && selectedAssignmentId === '');

	function updateActiveFields(value: WorkPeriodFieldsValue) {
		saveMutation.reset();
		setNotice(null);
		const next = withDefaultDateCompleted(activeFields, value);
		if (editing) {
			setEditing({ ...editing, ...next });
		} else {
			setNewFields(next);
		}
	}

	function moveWeek(days: number) {
		if (!activeWeek || busy) return;
		saveMutation.reset();
		setNotice(null);
		setEditing(null);
		setDeleteTarget(null);
		setSelectedWeek(shiftIstDate(activeWeek, days));
	}

	function beginEdit(period: WorkPeriodRow) {
		if (!period.editable || busy) return;
		saveMutation.reset();
		setNotice(null);
		setDeleteTarget(null);
		setEditing(period);
	}

	function submitFields() {
		if (busy) return;
		saveMutation.reset();
		setNotice(null);
		setDeleteTarget(null);
		if (editing) {
			saveMutation.mutate({
				kind: 'update',
				period: editing,
				value: withDefaultDateCompleted(
					fieldsFromPeriod(editing),
					fieldsFromPeriod(editing)
				),
			});
			return;
		}
		if (selectedAssignmentId === '') return;
		saveMutation.mutate({
			kind: 'create',
			assignmentId: selectedAssignmentId,
			value: withDefaultDateCompleted(newFields, newFields),
		});
	}

	function confirmDelete() {
		if (!deleteTarget || busy) return;
		saveMutation.reset();
		setNotice(null);
		saveMutation.mutate({ kind: 'delete', period: deleteTarget });
	}

	function keepProjectEnterFromSubmitting(event: KeyboardEvent<HTMLElement>) {
		if (
			event.key === 'Enter' &&
			(event.target instanceof HTMLInputElement ||
				event.target instanceof HTMLSelectElement)
		) {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	const pendingLabel =
		saveMutation.variables?.kind === 'delete'
			? 'Deleting work period…'
			: 'Saving work period…';

	return (
		<section
			aria-labelledby={headingId}
			onKeyDown={keepProjectEnterFromSubmitting}
			className="mt-6 rounded-xl border border-gray-200 bg-white p-5 shadow-sm"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2 id={headingId} className="text-base font-semibold text-gray-900">
						Work periods
					</h2>
					<p className="mt-1 text-sm text-gray-600">
						Add missing older work or correct a recorded period. Times are India
						Standard Time (IST). Project estimates are not changed.
					</p>
				</div>
				{busy && (
					<p role="status" className="text-sm font-medium text-blue-700">
						{pendingLabel}
					</p>
				)}
			</div>

			{notice && (
				<p
					role="status"
					className="mt-4 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800"
				>
					{notice}
				</p>
			)}
			{saveMutation.isError && (
				<p
					role="alert"
					className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800"
				>
					{errorMessage(saveMutation.error)}
				</p>
			)}

			<div className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4">
				<h3 className="text-sm font-semibold text-gray-900">
					{editing ? 'Edit work period' : 'Add work period'}
				</h3>
				{editing ? (
					<p className="mt-1 text-sm text-gray-700">
						{editing.employeeName}
						{isExternalMember(editing) && (
							<span className="ml-2 inline-block rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-900">
								{externalBadgeLabel(editing.vendorName)}
							</span>
						)}{' '}
						— {editing.activityName}
						{editing.subActivityName ? ` / ${editing.subActivityName}` : ''}
					</p>
				) : (
					<div className="mt-3 max-w-2xl">
						<label
							htmlFor={`${headingId}-assignment`}
							className="block text-sm font-medium text-gray-700"
						>
							Employee and activity
						</label>
						<select
							id={`${headingId}-assignment`}
							value={selectedAssignmentId}
							onChange={(event) => {
								const assignment = assignments.find(
									(candidate) => String(candidate.id) === event.target.value
								);
								setNewAssignmentId(assignment?.id ?? event.target.value);
								saveMutation.reset();
								setNotice(null);
							}}
							disabled={busy || assignments.length === 0}
							required
							className="mt-1 block min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-100"
						>
							{assignments.length === 0 ? (
								<option value="">No eligible assignments</option>
							) : (
								assignments.map((assignment) => (
									<option key={assignment.id} value={assignment.id}>
										{assignmentLabel(assignment)}
									</option>
								))
							)}
						</select>
						{assignments.length === 0 && !periodsQuery.isPending && (
							<p className="mt-2 text-sm text-gray-600">
								There are no eligible Project Activity assignments for this
								project.
							</p>
						)}
					</div>
				)}

				<div className="mt-4">
					<WorkPeriodFields
						value={activeFields}
						onChange={updateActiveFields}
						disabled={fieldsDisabled}
					/>
				</div>
				<div className="mt-4 flex flex-wrap gap-3">
					<button
						type="button"
						onClick={submitFields}
						disabled={busy || (!editing && selectedAssignmentId === '')}
						className="min-h-11 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-300"
					>
						{busy && !editing
							? 'Adding work period…'
							: editing
								? 'Save changes'
								: 'Add work period'}
					</button>
					{editing && (
						<button
							type="button"
							onClick={() => {
								saveMutation.reset();
								setNotice(null);
								setEditing(null);
							}}
							disabled={busy}
							className="min-h-11 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
						>
							Cancel
						</button>
					)}
				</div>
			</div>

			{periodsQuery.isPending && (
				<p role="status" className="mt-5 text-sm text-gray-600">
					Loading work periods…
				</p>
			)}
			{periodsQuery.isError && (
				<div role="alert" className="mt-5 rounded-lg bg-red-50 p-4">
					<p className="text-sm text-red-800">
						{errorMessage(periodsQuery.error)}
					</p>
					<button
						type="button"
						onClick={() => void periodsQuery.refetch()}
						className="mt-3 min-h-11 rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-semibold text-red-800 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2"
					>
						Try again
					</button>
				</div>
			)}
			{periodsQuery.isFetching && !periodsQuery.isPending && !busy && (
				<p role="status" className="mt-5 text-sm text-gray-600">
					Refreshing work periods…
				</p>
			)}

			{activeWeek && !periodsQuery.isError && (
				<nav
					aria-label="Work period weeks"
					className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-3"
				>
					<p className="text-sm font-medium text-gray-700">
						Week of <time dateTime={activeWeek}>{activeWeek}</time>
					</p>
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							onClick={() => moveWeek(-7)}
							disabled={busy || periodsQuery.isFetching}
							className="min-h-11 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-100"
						>
							Previous week
						</button>
						<button
							type="button"
							onClick={() => moveWeek(7)}
							disabled={busy || periodsQuery.isFetching}
							className="min-h-11 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-100"
						>
							Next week
						</button>
					</div>
				</nav>
			)}

			{!periodsQuery.isPending &&
				periods.length === 0 &&
				!periodsQuery.isError && (
					<p className="mt-5 text-sm text-gray-600">
						No work periods recorded for this week.
					</p>
				)}
			{periods.length > 0 && (
				<div className="mt-5 overflow-x-auto">
					<table className="w-full min-w-[62rem] border-collapse text-left text-sm">
						<caption className="sr-only">
							Recorded work periods
							{activeWeek ? ` for week of ${activeWeek}` : ''}
						</caption>
						<thead>
							<tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500">
								<th scope="col" className="px-3 py-2 font-semibold">
									Employee / activity
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Start (IST)
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									End (IST)
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Duration
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Quantity
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Date completed
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Remarks
								</th>
								<th scope="col" className="px-3 py-2 font-semibold">
									Actions
								</th>
							</tr>
						</thead>
						<tbody>
							{periods.map((period) => (
								<tr
									key={period.id}
									className="border-b border-gray-100 align-top"
								>
									<th
										scope="row"
										className="px-3 py-3 font-medium text-gray-900"
									>
										<span className="flex flex-wrap items-center gap-1.5">
											<span>{period.employeeName}</span>
											{isExternalMember(period) && (
												<span className="inline-block rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[0.6875rem] font-semibold leading-tight text-amber-900">
													{externalBadgeLabel(period.vendorName)}
												</span>
											)}
										</span>
										<span className="block text-xs font-normal text-gray-600">
											{period.activityName}
											{period.subActivityName
												? ` / ${period.subActivityName}`
												: ''}
										</span>
									</th>
									<td className="whitespace-nowrap px-3 py-3 text-gray-700">
										{period.start}
									</td>
									<td className="whitespace-nowrap px-3 py-3 text-gray-700">
										{period.end}
									</td>
									<td className="whitespace-nowrap px-3 py-3 text-gray-700">
										{formatDuration(period.durationSeconds)}
									</td>
									<td className="px-3 py-3 text-gray-700">{period.quantity}</td>
									<td className="whitespace-nowrap px-3 py-3 text-gray-700">
										{period.dateCompleted}
									</td>
									<td className="max-w-xs break-words px-3 py-3 text-gray-700">
										{period.remarks}
									</td>
									<td className="px-3 py-3">
										{period.editable ? (
											<div className="flex min-w-40 flex-wrap gap-2">
												<button
													type="button"
													onClick={() => beginEdit(period)}
													disabled={busy}
													aria-label={`Edit work period for ${period.employeeName} starting ${period.start}`}
													className="min-h-11 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
												>
													Edit
												</button>
												<button
													type="button"
													onClick={() => {
														if (busy) return;
														saveMutation.reset();
														setNotice(null);
														setDeleteTarget(period);
													}}
													disabled={busy}
													aria-label={`Delete work period for ${period.employeeName} starting ${period.start}`}
													className="min-h-11 rounded-lg border border-red-300 bg-white px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
												>
													Delete
												</button>
											</div>
										) : (
											<span className="text-xs text-gray-500">Read only</span>
										)}
										{deleteTarget?.id === period.id && (
											<div
												role="group"
												aria-label={`Delete work period for ${period.employeeName} starting ${period.start}`}
												className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3"
											>
												<p className="text-sm text-red-900">
													Delete this Work Period? It will no longer count
													toward Logged Hours. The other Work Periods are kept.
												</p>
												<div className="mt-3 flex flex-wrap gap-2">
													<button
														type="button"
														onClick={confirmDelete}
														disabled={busy}
														className="min-h-11 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
													>
														{busy ? 'Deleting work period…' : 'Confirm delete'}
													</button>
													<button
														type="button"
														onClick={() => {
															setDeleteTarget(null);
															saveMutation.reset();
														}}
														disabled={busy}
														className="min-h-11 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed"
													>
														Cancel
													</button>
												</div>
											</div>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}
