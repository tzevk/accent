'use client';

import { useId, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatMonth } from '@/lib/format';
import { Button } from '@/components/ui/button';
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
 * billing close belong to DeputationBillingPanel (#521), which is not
 * mounted in this tab. Legacy manhours adoption (#523) renders as a sibling
 * below this panel: preserved rows stay untouched there too, and adoption
 * invalidates this panel's and the billing panel's queries.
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
	if (row.state === 'missing') return 'Missing';
	if (row.state === 'confirmed') return 'Confirmed';
	return 'Unconfirmed';
}

function deploymentPeriod(deployment: ClientDeploymentSummary): string {
	const start = monthLabel(deployment.start_month);
	if (!deployment.end_month) return `Deployed ${start} – ongoing`;
	if (deployment.start_month === deployment.end_month) {
		return `Deployed ${start}`;
	}
	return `Deployed ${start} – ${monthLabel(deployment.end_month)}`;
}

const inputClass =
	'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring';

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
				setNotice('Client hours saved. Waiting for HR confirmation.');
			} else {
				setNotice('Client hours confirmed.');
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
				? "Couldn't save changes. Try again."
				: null;

	function submitCreate() {
		const employeeId = Number(newEmployeeId);
		if (!Number.isInteger(employeeId) || employeeId <= 0) return;
		postMutation.mutate({
			operation: 'create_deployment',
			employee_id: employeeId,
			start_month: newStartMonth,
			...(newEndMonth ? { end_month: newEndMonth } : {}),
		});
	}

	function submitRecord(deployment: ClientDeploymentSummary) {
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
	const createHeadingId = `${uid}-create-heading`;
	const busy = postMutation.isPending;

	return (
		<>
			<section
				aria-labelledby={headingId}
				className="mb-4 rounded-lg border border-border bg-card p-4 shadow-sm"
			>
				<h3 id={headingId} className="text-sm font-semibold text-foreground">
					Client deployments
				</h3>
				<p className="mt-0.5 text-xs text-muted-foreground">
					Record each client&apos;s monthly hours. HR confirms each report
					before billing or payroll.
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
					<p role="status" className="mt-3 text-xs text-muted-foreground">
						Loading client deployments…
					</p>
				)}
				{deploymentsQuery.isError && (
					<div
						role="alert"
						className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
					>
						<p>Client deployments could not be loaded.</p>
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="mt-2"
							onClick={() => void deploymentsQuery.refetch()}
						>
							Try again
						</Button>
					</div>
				)}

				{!deploymentsQuery.isPending &&
					!deploymentsQuery.isError &&
					deployments.length === 0 && (
						<p className="mt-3 text-xs text-muted-foreground">
							No client deployments yet.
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
							className="mt-4 border-t border-border pt-4"
						>
							<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
								<h4 className="text-sm font-semibold text-foreground">
									{title}
									{deployment.employee_code ? (
										<span className="ml-1.5 text-xs font-normal text-muted-foreground">
											({deployment.employee_code})
										</span>
									) : null}
								</h4>
								<p className="text-xs text-muted-foreground">
									{deploymentPeriod(deployment)}
								</p>
							</div>

							<div className="mt-3 overflow-x-auto rounded-md border border-border">
								<table className="w-full border-collapse text-xs">
									<caption className="sr-only">
										Monthly client reports for {title}
									</caption>
									<thead>
										<tr className="bg-muted/50">
											<th
												scope="col"
												className="border-b border-border px-3 py-2 text-left font-medium text-muted-foreground"
											>
												Month
											</th>
											<th
												scope="col"
												className="border-b border-border px-3 py-2 text-left font-medium text-muted-foreground"
											>
												Hours
											</th>
											<th
												scope="col"
												className="border-b border-border px-3 py-2 text-left font-medium text-muted-foreground"
											>
												Status
											</th>
											<th
												scope="col"
												className="border-b border-border px-3 py-2 text-left font-medium text-muted-foreground"
											>
												Action
											</th>
										</tr>
									</thead>
									<tbody>
										{deployment.expected_months.map((row) => (
											<tr key={row.month_key}>
												<td className="border-b border-border/60 px-3 py-2 text-foreground">
													<time dateTime={`${row.month_key}-01`}>
														{monthLabel(row.month_key)}
													</time>
												</td>
												<td className="border-b border-border/60 px-3 py-2 text-foreground">
													{row.hours === null ? '—' : `${row.hours} hours`}
												</td>
												<td className="border-b border-border/60 px-3 py-2">
													<span
														className={
															row.state === 'confirmed'
																? 'text-emerald-700'
																: row.state === 'unconfirmed'
																	? 'text-amber-700'
																	: 'text-muted-foreground'
														}
													>
														{stateText(row)}
													</span>
												</td>
												<td className="border-b border-border/60 px-3 py-2">
													{canConfirm && row.state === 'unconfirmed' ? (
														<Button
															type="button"
															size="sm"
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
														>
															Confirm
														</Button>
													) : row.state === 'unconfirmed' ? (
														<span className="text-muted-foreground">
															Awaiting HR
														</span>
													) : (
														<span className="text-muted-foreground">—</span>
													)}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>

							{canEdit && (
								<div
									className="mt-3"
									role="group"
									aria-labelledby={`${uid}-record-${deployment.deployment_id}`}
								>
									<h5
										id={`${uid}-record-${deployment.deployment_id}`}
										className="text-xs font-medium text-foreground"
									>
										Record client hours
									</h5>
									<div className="mt-2 flex flex-wrap items-end gap-3">
										<div>
											<label
												htmlFor={`${uid}-month-${deployment.deployment_id}`}
												className="mb-1 block text-xs text-muted-foreground"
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
															...(previous[deployment.deployment_id] ?? draft),
															month: event.target.value,
														},
													}))
												}
												className={inputClass}
											/>
										</div>
										<div>
											<label
												htmlFor={`${uid}-hours-${deployment.deployment_id}`}
												className="mb-1 block text-xs text-muted-foreground"
											>
												Hours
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
															...(previous[deployment.deployment_id] ?? draft),
															hours: event.target.value,
														},
													}))
												}
												className={`${inputClass} w-28`}
											/>
										</div>
										<Button
											type="button"
											onClick={() => submitRecord(deployment)}
											disabled={busy}
										>
											Record hours
										</Button>
									</div>
									<p
										id={hoursHelpId}
										className="mt-1 text-xs text-muted-foreground"
									>
										Use 0 for a confirmed zero.
									</p>
								</div>
							)}
						</div>
					);
				})}

				{canEdit && !deploymentsQuery.isError && (
					<div
						className="mt-4 border-t border-border pt-4"
						role="group"
						aria-labelledby={createHeadingId}
					>
						<h4
							id={createHeadingId}
							className="text-sm font-semibold text-foreground"
						>
							Add a client deployment
						</h4>
						<p className="mt-0.5 text-xs text-muted-foreground">
							One project per employee per month. End month is optional.
						</p>
						<div className="mt-2 flex flex-wrap items-end gap-3">
							<div>
								<label
									htmlFor={`${uid}-employee`}
									className="mb-1 block text-xs text-muted-foreground"
								>
									Employee
								</label>
								<select
									id={`${uid}-employee`}
									name="employee_id"
									required
									value={newEmployeeId}
									onChange={(event) => setNewEmployeeId(event.target.value)}
									className={inputClass}
								>
									<option value="">
										{employeesLoading
											? 'Loading employees…'
											: 'Select employee'}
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
									className="mb-1 block text-xs text-muted-foreground"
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
									className={inputClass}
								/>
							</div>
							<div>
								<label
									htmlFor={`${uid}-end`}
									className="mb-1 block text-xs text-muted-foreground"
								>
									End month (optional)
								</label>
								<input
									id={`${uid}-end`}
									name="end_month"
									type="month"
									value={newEndMonth}
									onChange={(event) => setNewEndMonth(event.target.value)}
									className={inputClass}
								/>
							</div>
							<Button type="button" onClick={submitCreate} disabled={busy}>
								Create deployment
							</Button>
						</div>
					</div>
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
