'use client';

import { useId, useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatMonth } from '@/lib/format';
import LegacyManhoursReview from './LegacyManhoursReview';

/**
 * Client deployments and Client-Confirmed Hours for this project (#519).
 *
 * This panel is the only surface that creates deployments, records the
 * client's monthly hours (including an explicit zero) and lets HR confirm
 * them. It deliberately shows no wages, employee cost, client rates or
 * margin: project staff record hours here without pay access, and the
 * confirm action is rendered only when the server says the caller holds
 * `payroll:update`. The legacy manhours grid below this panel is untouched;
 * its rows stay exactly as they were. Dated client rates and the Finance
 * billing close live in the deputation billing panel below this one (#521).
 * Legacy manhours adoption (#523) renders as a sibling below this panel:
 * preserved rows stay untouched there too, and adoption invalidates this
 * panel's and the billing panel's queries.
 */

interface ExpectedClientMonth {
	month_key: string;
	work_year: number;
	work_month: number;
	state: 'missing' | 'unconfirmed' | 'confirmed';
	hours: number | null;
	explicit_zero: boolean;
	revision: number | null;
	confirmed_at: string | null;
}

interface ClientDeploymentSummary {
	deployment_id: number;
	employee_id: number;
	employee_code: string | null;
	employee_name: string | null;
	project_id: number;
	start_month: string;
	end_month: string | null;
	expected_months: ExpectedClientMonth[];
}

interface ClientDeploymentsPayload {
	deployments: ClientDeploymentSummary[];
	can_edit: boolean;
	can_confirm: boolean;
}

interface ClientDeploymentsResponse {
	success: boolean;
	data: ClientDeploymentsPayload;
}

interface EmployeeOptionInput {
	id?: unknown;
	name?: unknown;
	display_name?: unknown;
	employee_id?: unknown;
	email?: unknown;
}

interface ClientDeploymentsPanelProps {
	projectId: string | number;
	employees?: EmployeeOptionInput[];
	employeesLoading?: boolean;
	canEdit?: boolean;
	/**
	 * Session-level `payroll:read`, forwarded to the legacy review below.
	 * Omit it to leave wage visibility to the server payload alone.
	 */
	canReadPayroll?: boolean;
}

type PostBody =
	| {
			operation: 'create_deployment';
			employee_id: number;
			start_month: string;
			end_month?: string;
	  }
	| {
			operation: 'record_hours';
			deployment_id: number;
			month: string;
			hours: string;
	  }
	| {
			operation: 'confirm_report';
			deployment_id: number;
			month: string;
			expected_revision?: number;
	  };

interface RecordDraft {
	month: string;
	hours: string;
}

function monthLabel(monthKey: string): string {
	return formatMonth(`${monthKey}-01`);
}

function stateText(row: ExpectedClientMonth): string {
	if (row.state === 'missing') return 'Missing — no report recorded';
	if (row.state === 'confirmed') return 'Confirmed';
	return 'Unconfirmed — awaiting HR confirmation';
}

function firstOpenMonth(deployment: ClientDeploymentSummary): string {
	const missing = deployment.expected_months.find(
		(row) => row.state === 'missing'
	);
	if (missing) return missing.month_key;
	const last =
		deployment.expected_months[deployment.expected_months.length - 1];
	return last ? last.month_key : deployment.start_month;
}

export default function ClientDeploymentsPanel({
	projectId,
	employees,
	employeesLoading = false,
	canEdit = false,
	canReadPayroll,
}: ClientDeploymentsPanelProps) {
	const uid = useId().replace(/:/g, '');
	const queryClient = useQueryClient();
	const queryKey = ['client-deployments', String(projectId)];
	const url = `/api/projects/${encodeURIComponent(String(projectId))}/client-deployments`;

	const deploymentsQuery = useQuery({
		queryKey,
		queryFn: () => apiGet(url) as Promise<ClientDeploymentsResponse>,
		enabled: Boolean(projectId),
	});

	const payload = deploymentsQuery.data?.data;
	const deployments = useMemo(() => payload?.deployments ?? [], [payload]);
	const canConfirm = payload?.can_confirm ?? false;

	const employeeOptions = useMemo(() => {
		const byId = new Map<number, { id: number; label: string }>();
		for (const entry of employees ?? []) {
			const id = Number(entry.id);
			if (!Number.isInteger(id) || id <= 0 || byId.has(id)) continue;
			const name =
				(typeof entry.name === 'string' && entry.name) ||
				(typeof entry.display_name === 'string' && entry.display_name) ||
				(typeof entry.email === 'string' && entry.email) ||
				`Employee ${id}`;
			const code =
				typeof entry.employee_id === 'string' && entry.employee_id
					? ` (${entry.employee_id})`
					: '';
			byId.set(id, { id, label: `${name}${code}` });
		}
		return [...byId.values()].sort((a, b) => a.label.localeCompare(b.label));
	}, [employees]);

	const [newEmployeeId, setNewEmployeeId] = useState('');
	const [newStartMonth, setNewStartMonth] = useState('');
	const [newEndMonth, setNewEndMonth] = useState('');
	const [recordDrafts, setRecordDrafts] = useState<Record<number, RecordDraft>>(
		{}
	);
	const [notice, setNotice] = useState<string | null>(null);

	// Record drafts hold only what the user typed. A deployment without a
	// draft derives its default (first missing month, empty hours) directly
	// during render, so refetches never overwrite in-progress entry and a
	// cleared draft falls back to the next missing month. The selection
	// handlers below create/update the draft explicitly on change.

	const postMutation = useMutation({
		mutationFn: (body: PostBody) => apiPost(url, body),
		onSuccess: async (_result, variables) => {
			await queryClient.invalidateQueries({ queryKey });
			if (variables.operation === 'create_deployment') {
				setNewEmployeeId('');
				setNewStartMonth('');
				setNewEndMonth('');
				setNotice('Client deployment created.');
			} else if (variables.operation === 'record_hours') {
				// Clear only the draft that was just submitted; dropping its
				// entry makes the derived fallback offer the next missing
				// month, while anything typed since stays untouched.
				setRecordDrafts((previous) => {
					const current = previous[variables.deployment_id];
					if (
						!current ||
						current.month !== variables.month ||
						current.hours.trim() !== variables.hours
					) {
						return previous;
					}
					const next = { ...previous };
					delete next[variables.deployment_id];
					return next;
				});
				setNotice(
					'Client hours recorded. HR confirmation is still required before payroll or billing use.'
				);
			} else {
				setNotice('Monthly report confirmed.');
			}
		},
		onError: () => {
			setNotice(null);
		},
	});

	const mutationError =
		postMutation.error instanceof Error
			? postMutation.error.message
			: postMutation.isError
				? 'The request could not be completed. Try again.'
				: null;

	function submitCreate(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const employeeId = Number(newEmployeeId);
		if (!Number.isInteger(employeeId) || employeeId <= 0) return;
		postMutation.mutate({
			operation: 'create_deployment',
			employee_id: employeeId,
			start_month: newStartMonth,
			...(newEndMonth ? { end_month: newEndMonth } : {}),
		});
	}

	function submitRecord(
		event: FormEvent<HTMLFormElement>,
		deployment: ClientDeploymentSummary
	) {
		event.preventDefault();
		const draft = recordDrafts[deployment.deployment_id] ?? {
			month: firstOpenMonth(deployment),
			hours: '',
		};
		if (draft.hours.trim() === '') return;
		postMutation.mutate({
			operation: 'record_hours',
			deployment_id: deployment.deployment_id,
			month: draft.month,
			hours: draft.hours.trim(),
		});
	}

	const headingId = `${uid}-heading`;
	const createHelpId = `${uid}-create-help`;
	const busy = postMutation.isPending;

	return (
		<>
			<section
				aria-labelledby={headingId}
				className="mb-4 rounded-lg border border-gray-200 bg-white px-4 py-4 shadow-sm"
			>
				<h3 id={headingId} className="text-sm font-bold text-gray-900">
					Client deployments &amp; confirmed hours
				</h3>
				<p className="mt-1 text-xs text-gray-600">
					Record the client&apos;s monthly hours for each deployed employee.
					Every month in a deployment needs a report — enter 0 for a genuine
					zero — and HR confirms each report before it is used. Missing months
					stay listed until a report is recorded, and hours for a finalized
					payroll month cannot be changed. Client rates and the Finance billing
					close are handled in the deputation billing panel below; the legacy
					manhours rows further below are unchanged.
				</p>

				{notice && !mutationError && (
					<p
						role="status"
						className="mt-3 rounded border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800"
					>
						{notice}
					</p>
				)}
				{mutationError && (
					<p
						role="alert"
						className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
					>
						{mutationError}
					</p>
				)}

				{deploymentsQuery.isPending && (
					<p role="status" className="mt-3 text-xs text-gray-600">
						Loading client deployments…
					</p>
				)}
				{deploymentsQuery.isError && (
					<div
						role="alert"
						className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
					>
						<p>Client deployments could not be loaded.</p>
						<button
							type="button"
							onClick={() => void deploymentsQuery.refetch()}
							className="mt-2 rounded bg-[#7F2487] px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-700"
						>
							Try again
						</button>
					</div>
				)}

				{!deploymentsQuery.isPending &&
					!deploymentsQuery.isError &&
					deployments.length === 0 && (
						<p className="mt-3 text-xs text-gray-600">
							No client deployments for this project yet.
						</p>
					)}

				{deployments.map((deployment) => {
					const draft = recordDrafts[deployment.deployment_id] ?? {
						month: firstOpenMonth(deployment),
						hours: '',
					};
					const title =
						deployment.employee_name ||
						deployment.employee_code ||
						`Employee ${deployment.employee_id}`;
					const hoursHelpId = `${uid}-hours-help-${deployment.deployment_id}`;
					return (
						<div
							key={deployment.deployment_id}
							className="mt-4 rounded-lg border border-gray-200 p-3"
						>
							<h4 className="text-xs font-bold text-gray-900">
								{title}
								{deployment.employee_code
									? ` (${deployment.employee_code})`
									: ''}
							</h4>
							<p className="mt-0.5 text-xs text-gray-600">
								Deployed from{' '}
								<time dateTime={`${deployment.start_month}-01`}>
									{monthLabel(deployment.start_month)}
								</time>{' '}
								—
								{deployment.end_month ? (
									<>
										{' '}
										to{' '}
										<time dateTime={`${deployment.end_month}-01`}>
											{monthLabel(deployment.end_month)}
										</time>
									</>
								) : (
									' open-ended'
								)}
							</p>

							<div className="mt-2 overflow-x-auto">
								<table className="w-full border-collapse text-xs">
									<caption className="sr-only">
										Monthly client reports for {title}
									</caption>
									<thead>
										<tr className="bg-purple-50">
											<th
												scope="col"
												className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
											>
												Work month
											</th>
											<th
												scope="col"
												className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
											>
												Client hours
											</th>
											<th
												scope="col"
												className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
											>
												Status
											</th>
											<th
												scope="col"
												className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
											>
												Action
											</th>
										</tr>
									</thead>
									<tbody>
										{deployment.expected_months.map((row) => (
											<tr key={row.month_key}>
												<td className="border-b border-gray-100 px-2 py-1.5">
													<time dateTime={`${row.month_key}-01`}>
														{monthLabel(row.month_key)}
													</time>
												</td>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{row.hours === null ? '—' : `${row.hours} hours`}
												</td>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{stateText(row)}
												</td>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{canConfirm && row.state === 'unconfirmed' ? (
														<button
															type="button"
															disabled={busy}
															onClick={() =>
																postMutation.mutate({
																	operation: 'confirm_report',
																	deployment_id: deployment.deployment_id,
																	month: row.month_key,
																	...(row.revision !== null
																		? {
																				expected_revision: row.revision,
																			}
																		: {}),
																})
															}
															aria-label={`Confirm ${monthLabel(row.month_key)} hours for ${title}`}
															className="rounded bg-[#7F2487] px-2.5 py-1 text-xs font-medium text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-60"
														>
															Confirm
														</button>
													) : row.state === 'unconfirmed' ? (
														'Awaiting HR'
													) : (
														'—'
													)}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>

							{canEdit && (
								<form
									className="mt-3"
									onSubmit={(event) => submitRecord(event, deployment)}
									aria-labelledby={`${uid}-record-${deployment.deployment_id}`}
								>
									<fieldset>
										<legend
											id={`${uid}-record-${deployment.deployment_id}`}
											className="text-xs font-semibold text-gray-800"
										>
											Record client hours for {title}
										</legend>
										<div className="mt-2 flex flex-wrap items-end gap-3">
											<div>
												<label
													htmlFor={`${uid}-month-${deployment.deployment_id}`}
													className="mb-1 block text-xs font-medium text-gray-700"
												>
													Work month
												</label>
												<input
													id={`${uid}-month-${deployment.deployment_id}`}
													name="month"
													type="month"
													required
													value={draft.month}
													onChange={(event) =>
														setRecordDrafts((previous) => ({
															...previous,
															[deployment.deployment_id]: {
																...(previous[deployment.deployment_id] ??
																	draft),
																month: event.target.value,
															},
														}))
													}
													className="rounded border border-gray-300 px-2 py-1.5 text-sm"
												/>
											</div>
											<div>
												<label
													htmlFor={`${uid}-hours-${deployment.deployment_id}`}
													className="mb-1 block text-xs font-medium text-gray-700"
												>
													Client hours
												</label>
												<input
													id={`${uid}-hours-${deployment.deployment_id}`}
													name="hours"
													type="text"
													inputMode="decimal"
													autoComplete="off"
													required
													aria-describedby={hoursHelpId}
													placeholder="0"
													value={draft.hours}
													onChange={(event) =>
														setRecordDrafts((previous) => ({
															...previous,
															[deployment.deployment_id]: {
																...(previous[deployment.deployment_id] ??
																	draft),
																hours: event.target.value,
															},
														}))
													}
													className="w-28 rounded border border-gray-300 px-2 py-1.5 text-sm"
												/>
												<p
													id={hoursHelpId}
													className="mt-1 text-[11px] text-gray-500"
												>
													Enter 0 for a genuine zero.
												</p>
											</div>
											<button
												type="submit"
												disabled={busy}
												className="rounded bg-[#7F2487] px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-60"
											>
												Record hours
											</button>
										</div>
									</fieldset>
								</form>
							)}
						</div>
					);
				})}

				{canEdit && !deploymentsQuery.isError && (
					<form
						className="mt-4 rounded-lg border border-gray-200 p-3"
						onSubmit={submitCreate}
						aria-labelledby={createHelpId}
					>
						<fieldset>
							<legend className="text-xs font-semibold text-gray-800">
								Create client deployment
							</legend>
							<p id={createHelpId} className="mt-1 text-[11px] text-gray-500">
								One client project per employee per month. Leave the end month
								blank while the deployment continues.
							</p>
							<div className="mt-2 flex flex-wrap items-end gap-3">
								<div>
									<label
										htmlFor={`${uid}-employee`}
										className="mb-1 block text-xs font-medium text-gray-700"
									>
										Employee
									</label>
									<select
										id={`${uid}-employee`}
										name="employee_id"
										required
										value={newEmployeeId}
										onChange={(event) => setNewEmployeeId(event.target.value)}
										className="rounded border border-gray-300 px-2 py-1.5 text-sm"
									>
										<option value="">
											{employeesLoading
												? 'Loading employees…'
												: 'Select an employee'}
										</option>
										{employeeOptions.map((option) => (
											<option key={option.id} value={option.id}>
												{option.label}
											</option>
										))}
									</select>
								</div>
								<div>
									<label
										htmlFor={`${uid}-start`}
										className="mb-1 block text-xs font-medium text-gray-700"
									>
										Start month
									</label>
									<input
										id={`${uid}-start`}
										name="start_month"
										type="month"
										required
										value={newStartMonth}
										onChange={(event) => setNewStartMonth(event.target.value)}
										className="rounded border border-gray-300 px-2 py-1.5 text-sm"
									/>
								</div>
								<div>
									<label
										htmlFor={`${uid}-end`}
										className="mb-1 block text-xs font-medium text-gray-700"
									>
										End month (optional)
									</label>
									<input
										id={`${uid}-end`}
										name="end_month"
										type="month"
										value={newEndMonth}
										onChange={(event) => setNewEndMonth(event.target.value)}
										className="rounded border border-gray-300 px-2 py-1.5 text-sm"
									/>
								</div>
								<button
									type="submit"
									disabled={busy}
									className="rounded bg-[#7F2487] px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-60"
								>
									Create deployment
								</button>
							</div>
						</fieldset>
					</form>
				)}
			</section>
			<LegacyManhoursReview
				projectId={projectId}
				employeeOptions={employeeOptions}
				canReadPayroll={canReadPayroll}
			/>
		</>
	);
}
