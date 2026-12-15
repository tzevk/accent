'use client';

import { useId, useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import {
	formatCurrency,
	formatDate,
	formatDateTime,
	formatMonth,
} from '@/lib/format';
import { Button } from '@/components/ui/button';
import Modal from '@/components/ui/modal';

/**
 * Deputation billing for one work month (#521, ADR 0041).
 *
 * This panel owns client billing only: dated client rates per deployment and
 * the Finance close that freezes confirmed hours, rates and amounts. Closing
 * never creates an invoice. It sits outside the project section fieldset next
 * to ClientDeploymentsPanel, and the server's `permissions` decide what the
 * caller may do — `edit_rates` follows project-manhours section edit or
 * Finance, `close` is Finance only — so project staff never see a close
 * control they cannot use.
 *
 * Money and hours are `number | null` on the wire: null means missing (no
 * report, no rate, amount unavailable) and is always shown as missing, never
 * as zero; an explicit zero is a real zero. Wage rate, employee cost and
 * margin keys are absent from the payload unless the server authorized
 * `payroll:read`; they are rendered only when this client also holds that
 * read, so this panel is a safe client-only projection for project staff.
 *
 * The same panel also carries the client payment receipt (#522): Finance
 * records the full receipt date and reference from a separate endpoint,
 * independently of billing close (before or after it). Recording a receipt makes finalized
 * deputation slips eligible for HR's separate payout — it never pays the
 * employee and never changes a billing amount, and there is deliberately
 * no amount/part-payment field (full receipt only). Billing readers see
 * the recorded status; only the server's `permissions.record` (Finance,
 * like the billing close) sees the entry controls.
 */

export type DeputationBillingState = 'missing' | 'unconfirmed' | 'confirmed';

export interface DeputationBillingRow {
	deployment_id: number;
	employee_id: number;
	name: string | null;
	employee_code: string | null;
	hours: number | null;
	state: DeputationBillingState;
	report_id: number | null;
	revision: number | null;
	fingerprint: string | null;
	client_rate: number | null;
	client_amount: number | null;
	rate_effective_month: string | null;
	/** Privileged: present only when the server authorized `payroll:read`. */
	wage_rate?: number | null;
	employee_cost?: number | null;
	margin?: number | null;
}

export type DeputationBillingBlockerCode =
	| 'missing_hours'
	| 'unconfirmed_hours'
	| 'missing_client_rate';

export interface DeputationBillingBlocker {
	deployment_id: number;
	employee_id: number;
	code: DeputationBillingBlockerCode;
}

export interface DeputationBillingClose {
	closed: boolean;
	month: string;
	closed_by: number | null;
	closed_at: string | null;
	can_close: boolean;
	blockers: DeputationBillingBlocker[];
	/** Null while any confirmed-hours total is unavailable — never zero-for-missing. */
	total_hours: number | null;
	total_client_amount: number | null;
	row_count: number;
}

export interface DeputationBillingPayload {
	month: string;
	rows: DeputationBillingRow[];
	close: DeputationBillingClose;
	permissions: { edit_rates: boolean; close: boolean };
}

interface DeputationBillingResponse {
	success: boolean;
	data: DeputationBillingPayload;
}

/** Full client receipt for one month (#522); null fields = not recorded. */
export interface DeputationReceiptPayload {
	month: string;
	receipt_date: string | null;
	reference: string | null;
	project_id: number;
	recorded_by: number | null;
	recorded_at: string | null;
	permissions: { record: boolean };
}

interface DeputationReceiptResponse {
	success: boolean;
	data: DeputationReceiptPayload;
}

interface DeputationBillingPanelProps {
	projectId: string | number;
	/** Defaults to the current work month; tests pin it for determinism. */
	initialMonth?: string;
	/** Session-level `payroll:read`; privileged figures also need the keys. */
	canReadPayroll?: boolean;
}

type PostBody =
	| {
			operation: 'set_rate';
			deployment_id: number;
			effective_month: string;
			rate: string;
	  }
	| { operation: 'close'; month: string };

const MONTH_PATTERN = /^\d{4}-\d{2}$/;

const RECEIPT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function currentMonth(): string {
	const now = new Date();
	const month = String(now.getMonth() + 1).padStart(2, '0');
	return `${now.getFullYear()}-${month}`;
}

function monthLabel(monthKey: string): string {
	return MONTH_PATTERN.test(monthKey)
		? formatMonth(`${monthKey}-01`)
		: monthKey;
}

function rowTitle(row: DeputationBillingRow): string {
	return row.name || row.employee_code || `Employee ${row.employee_id}`;
}

function stateText(row: DeputationBillingRow): string {
	if (row.state === 'missing' || row.hours === null) {
		return 'Missing hours';
	}
	if (row.state === 'unconfirmed') return 'Unconfirmed — awaiting HR';
	return 'Confirmed';
}

function blockerText(code: DeputationBillingBlockerCode): string {
	if (code === 'missing_hours') return 'missing client hours';
	if (code === 'unconfirmed_hours') return 'hours awaiting HR confirmation';
	return 'missing client rate';
}

/** Displayed draft for one row: what the user typed, else the stored rate. */
function draftRate(
	drafts: Record<number, string>,
	row: DeputationBillingRow
): string {
	const typed = drafts[row.deployment_id];
	if (typed !== undefined) return typed;
	return row.client_rate === null ? '' : String(row.client_rate);
}

function canSaveRate(
	draft: string,
	row: DeputationBillingRow,
	editable: boolean
): boolean {
	const trimmed = draft.trim();
	if (!editable || trimmed === '') return false;
	const value = Number(trimmed);
	if (!Number.isFinite(value) || value < 0) return false;
	const stored = row.client_rate === null ? '' : String(row.client_rate);
	return trimmed !== stored;
}

export default function DeputationBillingPanel({
	projectId,
	initialMonth,
	canReadPayroll = false,
}: DeputationBillingPanelProps) {
	const uid = useId().replace(/:/g, '');
	const queryClient = useQueryClient();
	const [month, setMonth] = useState(() =>
		initialMonth && MONTH_PATTERN.test(initialMonth)
			? initialMonth
			: currentMonth()
	);
	const [rateDrafts, setRateDrafts] = useState<Record<number, string>>({});
	const [receiptDateDraft, setReceiptDateDraft] = useState('');
	const [receiptReferenceDraft, setReceiptReferenceDraft] = useState('');
	const [closeOpen, setCloseOpen] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);

	const queryKey = ['deputation-billing', String(projectId), month];
	const url = `/api/projects/${encodeURIComponent(String(projectId))}/deputation-billing?month=${encodeURIComponent(month)}`;

	const billingQuery = useQuery({
		queryKey,
		queryFn: () => apiGet(url) as Promise<DeputationBillingResponse>,
		enabled: Boolean(projectId) && MONTH_PATTERN.test(month),
	});

	const receiptUrl = `/api/projects/${encodeURIComponent(String(projectId))}/deputation-receipt?month=${encodeURIComponent(month)}`;
	const receiptPostUrl = `/api/projects/${encodeURIComponent(String(projectId))}/deputation-receipt`;

	const receiptQuery = useQuery({
		queryKey: ['deputation-receipt', String(projectId), month],
		queryFn: () => apiGet(receiptUrl) as Promise<DeputationReceiptResponse>,
		enabled: Boolean(projectId) && MONTH_PATTERN.test(month),
	});
	const receipt = receiptQuery.data?.data ?? null;
	const receiptRecorded = Boolean(receipt?.receipt_date);

	const payload = billingQuery.data?.data;
	const rows = useMemo(() => payload?.rows ?? [], [payload]);
	const close = payload?.close ?? null;
	const permissions = payload?.permissions ?? {
		edit_rates: false,
		close: false,
	};
	const closed = close?.closed ?? false;
	const blockers = close?.blockers ?? [];

	// Entry needs only the loaded receipt status (Finance record permission,
	// no receipt yet) — receipt is independent of billing close, so an open
	// month offers entry exactly like a closed one; every other reader only
	// sees status.
	const canRecordReceipt =
		receipt !== null &&
		!receiptRecorded &&
		Boolean(receipt.permissions?.record);
	const canSubmitReceipt =
		canRecordReceipt &&
		RECEIPT_DATE_PATTERN.test(receiptDateDraft) &&
		receiptReferenceDraft.trim() !== '';

	// Privileged figures render only when the session holds payroll read AND
	// the server actually sent those keys. Either signal alone stays hidden.
	const showPrivileged =
		canReadPayroll &&
		rows.some(
			(row) => 'wage_rate' in row || 'employee_cost' in row || 'margin' in row
		);

	const rowsByDeployment = useMemo(() => {
		const byId = new Map<number, DeputationBillingRow>();
		for (const row of rows) byId.set(row.deployment_id, row);
		return byId;
	}, [rows]);

	const postMutation = useMutation({
		mutationFn: (body: PostBody) => apiPost(url, body),
		onSuccess: async (_result, variables) => {
			await queryClient.invalidateQueries({
				queryKey: ['deputation-billing', String(projectId)],
			});
			if (variables.operation === 'set_rate') {
				// Clear only the draft that was just submitted; anything typed
				// since stays untouched and a refetch restores the stored rate.
				setRateDrafts((previous) => {
					if (previous[variables.deployment_id] !== variables.rate) {
						return previous;
					}
					const next = { ...previous };
					delete next[variables.deployment_id];
					return next;
				});
				setNotice(
					`Client rate saved effective ${monthLabel(variables.effective_month)}.`
				);
			} else {
				setCloseOpen(false);
				setNotice(
					`Billing closed for ${monthLabel(variables.month)}. Hours, rates and amounts are frozen.`
				);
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
	const busy = postMutation.isPending;

	const receiptMutation = useMutation({
		mutationFn: (body: {
			month: string;
			receipt_date: string;
			reference: string;
		}) => apiPost(receiptPostUrl, body),
		onSuccess: async (_result, variables) => {
			await queryClient.invalidateQueries({
				queryKey: ['deputation-receipt', String(projectId)],
			});
			setReceiptDateDraft('');
			setReceiptReferenceDraft('');
			setNotice(
				`Client receipt recorded for ${monthLabel(variables.month)} on ${formatDate(variables.receipt_date)} — reference ${variables.reference}. This receipt does not pay the employee.`
			);
		},
	});

	const receiptMutationError =
		receiptMutation.error instanceof Error
			? receiptMutation.error.message
			: receiptMutation.isError
				? 'The receipt could not be recorded. Try again.'
				: null;
	const receiptBusy = receiptMutation.isPending;

	function changeMonth(nextMonth: string) {
		if (!MONTH_PATTERN.test(nextMonth)) return;
		setMonth(nextMonth);
		// Rate drafts belong to the month they were typed for.
		setRateDrafts({});
		setReceiptDateDraft('');
		setReceiptReferenceDraft('');
		setNotice(null);
	}

	function submitReceipt(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!canSubmitReceipt) return;
		receiptMutation.mutate({
			month,
			receipt_date: receiptDateDraft,
			reference: receiptReferenceDraft.trim(),
		});
	}

	function submitRate(
		event: FormEvent<HTMLFormElement>,
		row: DeputationBillingRow
	) {
		event.preventDefault();
		const draft = draftRate(rateDrafts, row).trim();
		if (draft === '') return;
		const value = Number(draft);
		if (!Number.isFinite(value) || value < 0) return;
		postMutation.mutate({
			operation: 'set_rate',
			deployment_id: row.deployment_id,
			effective_month: month,
			rate: draft,
		});
	}

	function submitClose() {
		postMutation.mutate({ operation: 'close', month });
	}

	const headingId = `${uid}-heading`;
	const monthHelpId = `${uid}-month-help`;
	const blockersHelpId = `${uid}-blockers-help`;
	const canEditRates = permissions.edit_rates && !closed;
	const canClose = permissions.close && !closed && (close?.can_close ?? false);
	const totalClientAmount = close?.total_client_amount ?? null;

	return (
		<section
			aria-labelledby={headingId}
			className="mb-4 rounded-lg border border-gray-200 bg-white px-4 py-4 shadow-sm"
		>
			<h3 id={headingId} className="text-sm font-bold text-gray-900">
				Deputation billing
			</h3>
			<p className="mt-1 text-xs text-gray-600">
				Client rates and the billing close for deployed employees, billed on
				HR-confirmed client hours. A missing rate or report shows as unavailable
				— never as zero — and blocks closing. Finance closing freezes the hours,
				rates and amounts for the month; it does not create an invoice.
			</p>

			<div className="mt-3 flex flex-wrap items-end gap-3">
				<div>
					<label
						htmlFor={`${uid}-month`}
						className="mb-1 block text-xs font-medium text-gray-700"
					>
						Billing work month
					</label>
					<input
						id={`${uid}-month`}
						type="month"
						value={month}
						aria-describedby={monthHelpId}
						onChange={(event) => changeMonth(event.target.value)}
						className="rounded border border-gray-300 px-2 py-1.5 text-sm"
					/>
					<p id={monthHelpId} className="mt-1 text-[11px] text-gray-500">
						Rates you save and any close apply to this work month.
					</p>
				</div>
			</div>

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

			{billingQuery.isPending && (
				<p role="status" className="mt-3 text-xs text-gray-600">
					Loading deputation billing…
				</p>
			)}
			{billingQuery.isError && (
				<div
					role="alert"
					className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
				>
					<p>Deputation billing could not be loaded.</p>
					<Button
						type="button"
						size="sm"
						className="mt-2"
						onClick={() => void billingQuery.refetch()}
					>
						Try again
					</Button>
				</div>
			)}

			{payload && closed && (
				<p
					role="status"
					className="mt-3 rounded border border-purple-200 bg-purple-50 px-3 py-2 text-xs text-purple-900"
				>
					Billing closed for{' '}
					<time dateTime={`${month}-01`}>{monthLabel(month)}</time>
					{close?.closed_at ? ` on ${formatDateTime(close.closed_at)}` : ''}.
					Hours, client rates and amounts below are frozen; later corrections
					need manual billing adjustments.
				</p>
			)}

			{payload && !closed && blockers.length > 0 && (
				<div
					role="status"
					className="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
				>
					<p className="font-semibold">Billing cannot close yet.</p>
					<ul className="mt-1 list-disc pl-4">
						{blockers.map((blocker, index) => {
							const row = rowsByDeployment.get(blocker.deployment_id);
							const title = row
								? rowTitle(row)
								: `Employee ${blocker.employee_id}`;
							return (
								<li key={`${blocker.deployment_id}-${blocker.code}-${index}`}>
									{title}: {blockerText(blocker.code)}
								</li>
							);
						})}
					</ul>
				</div>
			)}

			{payload && rows.length === 0 && (
				<p className="mt-3 text-xs text-gray-600">
					No client deployments bill {monthLabel(month)}.
				</p>
			)}

			{payload && rows.length > 0 && (
				<div className="mt-3 overflow-x-auto">
					<table className="w-full border-collapse text-xs">
						<caption className="sr-only">
							Deputation billing for {monthLabel(month)}
						</caption>
						<thead>
							<tr className="bg-purple-50">
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Employee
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
									Report state
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Client rate
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Client amount
								</th>
								{showPrivileged && (
									<>
										<th
											scope="col"
											className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Wage rate
										</th>
										<th
											scope="col"
											className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Employee cost
										</th>
										<th
											scope="col"
											className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Margin
										</th>
									</>
								)}
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => {
								const title = rowTitle(row);
								const draft = draftRate(rateDrafts, row);
								const inputId = `${uid}-rate-${row.deployment_id}`;
								return (
									<tr key={row.deployment_id}>
										<td className="border-b border-gray-100 px-2 py-1.5">
											<span>{title}</span>
											{row.employee_code && row.name ? (
												<span className="text-gray-500">
													{' '}
													({row.employee_code})
												</span>
											) : null}
										</td>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{row.hours === null ? (
												<span className="font-medium text-amber-700">
													Missing
												</span>
											) : (
												`${row.hours} hours`
											)}
										</td>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{stateText(row)}
										</td>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{canEditRates ? (
												<form
													onSubmit={(event) => submitRate(event, row)}
													className="flex flex-wrap items-center gap-2"
												>
													<label htmlFor={inputId} className="sr-only">
														Client rate for {title}
													</label>
													<input
														id={inputId}
														name="rate"
														type="number"
														inputMode="decimal"
														autoComplete="off"
														min="0"
														step="0.01"
														placeholder="—"
														value={draft}
														aria-label={`Client rate for ${title}`}
														onChange={(event) =>
															setRateDrafts((previous) => ({
																...previous,
																[row.deployment_id]: event.target.value,
															}))
														}
														className="w-28 rounded border border-gray-300 px-2 py-1.5 text-sm"
													/>
													{row.client_rate === null && (
														<span className="text-amber-700">Missing rate</span>
													)}
													{row.rate_effective_month &&
														row.client_rate !== null && (
															<span className="text-gray-500">
																from{' '}
																<time
																	dateTime={`${row.rate_effective_month}-01`}
																>
																	{monthLabel(row.rate_effective_month)}
																</time>
															</span>
														)}
													<Button
														type="submit"
														size="sm"
														variant="outline"
														disabled={
															busy || !canSaveRate(draft, row, canEditRates)
														}
														aria-label={`Save client rate for ${title}`}
													>
														Save rate
													</Button>
												</form>
											) : row.client_rate === null ? (
												<span className="font-medium text-amber-700">
													Unavailable
												</span>
											) : (
												formatCurrency(row.client_rate)
											)}
										</td>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{row.client_amount === null ? (
												<span
													className="font-medium text-amber-700"
													title="Unavailable while hours or the client rate are missing — not zero."
												>
													Unavailable
												</span>
											) : (
												formatCurrency(row.client_amount)
											)}
										</td>
										{showPrivileged && (
											<>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{row.wage_rate == null ? (
														<span title="Wage rate unavailable — not zero.">
															Unavailable
														</span>
													) : (
														formatCurrency(row.wage_rate)
													)}
												</td>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{row.employee_cost == null ? (
														<span title="Employee cost unavailable — not zero.">
															Unavailable
														</span>
													) : (
														formatCurrency(row.employee_cost)
													)}
												</td>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{row.margin == null ? (
														<span title="Margin unavailable — not zero.">
															Unavailable
														</span>
													) : (
														formatCurrency(row.margin)
													)}
												</td>
											</>
										)}
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			{payload && (
				<div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-gray-700">
					<span>
						Total hours:{' '}
						{close?.total_hours === null || close?.total_hours === undefined ? (
							<span
								className="font-semibold text-amber-700"
								title="Unavailable while any hours are missing or unconfirmed — not zero."
							>
								Unavailable
							</span>
						) : (
							<span className="font-semibold">{close.total_hours}</span>
						)}
					</span>
					<span>
						Total client amount:{' '}
						{totalClientAmount === null ? (
							<span
								className="font-semibold text-amber-700"
								title="Unavailable while any hours or client rate are missing — not zero."
							>
								Unavailable
							</span>
						) : (
							<span className="font-semibold">
								{formatCurrency(totalClientAmount)}
							</span>
						)}
					</span>
					<span>
						Rows:{' '}
						<span className="font-semibold">
							{close?.row_count ?? rows.length}
						</span>
					</span>
					{permissions.close && !closed && (
						<span className="ml-auto">
							<Button
								type="button"
								size="sm"
								disabled={!canClose || busy}
								aria-describedby={
									blockers.length > 0 ? blockersHelpId : undefined
								}
								onClick={() => setCloseOpen(true)}
							>
								Close billing for {monthLabel(month)}
							</Button>
							{blockers.length > 0 && (
								<span id={blockersHelpId} className="ml-2 text-amber-700">
									Resolve the items above to close.
								</span>
							)}
						</span>
					)}
				</div>
			)}

			{payload && (
				<div className="mt-4 border-t border-gray-200 pt-3">
					<h4 className="text-xs font-bold text-gray-900">
						Client payment receipt
					</h4>
					<p className="mt-1 text-xs text-gray-600">
						Full client receipt for {monthLabel(month)}. Recording it makes
						finalized deputation slips eligible for HR&apos;s separate payout —
						recording the receipt does not pay the employee, and it does not
						change any billing amount above.
					</p>

					{receiptQuery.isPending && (
						<p role="status" className="mt-2 text-xs text-gray-600">
							Loading client receipt…
						</p>
					)}
					{receiptQuery.isError && (
						<div
							role="alert"
							className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
						>
							<p>Client receipt could not be loaded.</p>
							<Button
								type="button"
								size="sm"
								className="mt-2"
								onClick={() => void receiptQuery.refetch()}
							>
								Try again
							</Button>
						</div>
					)}

					{receipt && receiptRecorded && (
						<p
							role="status"
							className="mt-3 rounded border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800"
						>
							Client receipt recorded for {monthLabel(receipt.month || month)}:{' '}
							<time dateTime={receipt.receipt_date ?? undefined}>
								{formatDate(receipt.receipt_date)}
							</time>
							{receipt.reference ? (
								<>
									{' '}
									· Reference{' '}
									<span className="font-semibold">{receipt.reference}</span>
								</>
							) : null}
							{receipt.recorded_at
								? ` · recorded ${formatDateTime(receipt.recorded_at)}`
								: ''}
						</p>
					)}

					{receipt && !receiptRecorded && (
						<p className="mt-2 text-xs text-gray-700">
							Client receipt not recorded yet for {monthLabel(month)}.
						</p>
					)}

					{canRecordReceipt && (
						<form
							onSubmit={submitReceipt}
							className="mt-3 flex flex-wrap items-end gap-3"
						>
							<div>
								<label
									htmlFor={`${uid}-receipt-date`}
									className="mb-1 block text-xs font-medium text-gray-700"
								>
									Client receipt date
								</label>
								<input
									id={`${uid}-receipt-date`}
									name="receipt_date"
									type="date"
									autoComplete="off"
									value={receiptDateDraft}
									onChange={(event) => setReceiptDateDraft(event.target.value)}
									className="rounded border border-gray-300 px-2 py-1.5 text-sm"
								/>
							</div>
							<div>
								<label
									htmlFor={`${uid}-receipt-reference`}
									className="mb-1 block text-xs font-medium text-gray-700"
								>
									Client receipt reference
								</label>
								<input
									id={`${uid}-receipt-reference`}
									name="reference"
									type="text"
									autoComplete="off"
									placeholder="Cheque / NEFT / UTR reference"
									value={receiptReferenceDraft}
									onChange={(event) =>
										setReceiptReferenceDraft(event.target.value)
									}
									className="rounded border border-gray-300 px-2 py-1.5 text-sm"
								/>
							</div>
							<Button
								type="submit"
								size="sm"
								disabled={receiptBusy || !canSubmitReceipt}
							>
								Record client receipt
							</Button>
						</form>
					)}

					{receiptMutationError && (
						<p
							role="alert"
							className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
						>
							{receiptMutationError}
						</p>
					)}
				</div>
			)}

			<Modal
				open={closeOpen && Boolean(payload) && !closed}
				onClose={() => {
					if (!busy) setCloseOpen(false);
				}}
				title={`Close billing for ${monthLabel(month)}`}
				size="lg"
				dismissible={!busy}
				footer={
					<>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy}
							onClick={() => setCloseOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							size="sm"
							loading={busy}
							disabled={busy || !canClose}
							onClick={submitClose}
						>
							Close billing
						</Button>
					</>
				}
			>
				<p className="text-sm text-muted-foreground">
					This freezes the confirmed hours, client rates and client amounts
					below for {monthLabel(month)}. Closing billing does not create an
					invoice. Rates for this month can no longer be changed afterwards;
					later corrections need manual billing adjustments.
				</p>
				<div className="mt-4 overflow-x-auto">
					<table className="w-full border-collapse text-xs">
						<caption className="sr-only">
							Amounts to freeze for {monthLabel(month)}
						</caption>
						<thead>
							<tr className="bg-muted">
								<th
									scope="col"
									className="border-b border-border px-2 py-1.5 text-left font-semibold"
								>
									Employee
								</th>
								<th
									scope="col"
									className="border-b border-border px-2 py-1.5 text-left font-semibold"
								>
									Hours
								</th>
								<th
									scope="col"
									className="border-b border-border px-2 py-1.5 text-left font-semibold"
								>
									Client rate
								</th>
								<th
									scope="col"
									className="border-b border-border px-2 py-1.5 text-left font-semibold"
								>
									Client amount
								</th>
								{showPrivileged && (
									<th
										scope="col"
										className="border-b border-border px-2 py-1.5 text-left font-semibold"
									>
										Margin
									</th>
								)}
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={row.deployment_id}>
									<td className="border-b border-border px-2 py-1.5">
										{rowTitle(row)}
									</td>
									<td className="border-b border-border px-2 py-1.5">
										{row.hours === null ? 'Unavailable' : row.hours}
									</td>
									<td className="border-b border-border px-2 py-1.5">
										{row.client_rate === null
											? 'Unavailable'
											: formatCurrency(row.client_rate)}
									</td>
									<td className="border-b border-border px-2 py-1.5">
										{row.client_amount === null
											? 'Unavailable'
											: formatCurrency(row.client_amount)}
									</td>
									{showPrivileged && (
										<td className="border-b border-border px-2 py-1.5">
											{row.margin == null
												? 'Unavailable'
												: formatCurrency(row.margin)}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
				<p className="mt-3 text-sm">
					Total to freeze:{' '}
					<span className="font-semibold">
						{totalClientAmount === null
							? 'Unavailable'
							: formatCurrency(totalClientAmount)}
					</span>{' '}
					for{' '}
					{close?.total_hours === null || close?.total_hours === undefined
						? 'Unavailable'
						: close.total_hours}{' '}
					hours across {close?.row_count ?? rows.length} rows.
				</p>
			</Modal>
		</section>
	);
}
