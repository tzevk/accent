/**
 * DeputationReceiptGate — the missing full client payment receipt blocking
 * one project's deputation slips for a work month (#522, ADR 0041).
 *
 * Deputation slips with positive hours move from `awaiting_receipt` to
 * `eligible` only after Finance records the full client receipt for the
 * exact project and month. The Payroll Run page names that blocker here,
 * shows the blocked slips and, when the session carries Finance's receipt
 * permission, lets Finance record the receipt inline. Recording a receipt
 * never pays a slip; the separate Deputation payout action does. The
 * receipt endpoint remains the authority for permission (403) and conflict
 * (409) refusals, whose message is shown verbatim.
 */

import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import {
	formatCurrency,
	formatDate,
	formatDateInput,
	formatMonth,
} from '@/lib/format';
import { Button } from '@/components/ui/button';

export interface DeputationReceiptSlip {
	id: number;
	name: string | null;
	employee_code: string | null;
	net_pay: number;
}

export interface RecordedDeputationReceipt {
	projectId: number;
	projectName: string | null;
	receiptDate: string;
}

export interface DeputationReceiptGateProps {
	/** Payroll month as `YYYY-MM-01` or `YYYY-MM`. */
	month: string;
	projectId: number;
	projectName: string | null;
	slips: DeputationReceiptSlip[];
	/** Called after Finance records the receipt, so the page can refetch lists. */
	onRecorded?: (receipt: RecordedDeputationReceipt) => void | Promise<unknown>;
}

interface ReceiptResponse {
	success?: boolean;
	error?: string;
	data?: {
		month?: string;
		receipt_date?: string | null;
		reference?: string | null;
		permissions?: { record?: boolean };
	};
}

interface ReceiptPayload {
	receipt_date?: string | null;
	reference?: string | null;
	permissions?: { record?: boolean };
}

const monthKeyOf = (month: string) => month.slice(0, 7);

const slipLabel = (slip: DeputationReceiptSlip): string =>
	`${slip.name ?? `Slip #${slip.id}`}${
		slip.employee_code ? ` (${slip.employee_code})` : ''
	}`;

export function DeputationReceiptGate({
	month,
	projectId,
	projectName,
	slips,
	onRecorded,
}: DeputationReceiptGateProps) {
	const uid = useId().replace(/:/g, '');
	const queryClient = useQueryClient();
	const monthKey = monthKeyOf(month);
	const projectLabel = projectName ?? `Project #${projectId}`;
	const receiptKey = [
		'deputation-receipt',
		String(projectId),
		monthKey,
	] as const;
	const receiptQuery = useQuery({
		queryKey: receiptKey,
		queryFn: async (): Promise<ReceiptPayload> => {
			const res = (await apiGet(
				`/api/projects/${encodeURIComponent(String(projectId))}/deputation-receipt`,
				{ month: monthKey }
			)) as ReceiptResponse;
			if (!res.success) {
				throw new Error(
					res.error ?? 'Could not load the client payment receipt.'
				);
			}
			return res.data ?? {};
		},
	});
	const [receiptDate, setReceiptDate] = useState(() =>
		formatDateInput(new Date())
	);
	const [reference, setReference] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const receiptMutation = useMutation({
		mutationFn: (body: {
			month: string;
			receipt_date: string;
			reference: string;
		}) =>
			apiPost(
				`/api/projects/${encodeURIComponent(String(projectId))}/deputation-receipt`,
				body
			),
	});

	const receipt = receiptQuery.data;
	const receiptRecorded = Boolean(receipt?.receipt_date);
	const canRecordReceipt = Boolean(receipt?.permissions?.record);
	const canSubmit =
		!submitting &&
		!receiptMutation.isPending &&
		canRecordReceipt &&
		receiptDate !== '' &&
		reference.trim() !== '';

	const submitReceipt = async () => {
		if (!canSubmit) return;
		const trimmedReference = reference.trim();
		setSubmitting(true);
		setError(null);
		try {
			await receiptMutation.mutateAsync({
				month: monthKey,
				receipt_date: receiptDate,
				reference: trimmedReference,
			});
			await queryClient.invalidateQueries({ queryKey: receiptKey });
			await onRecorded?.({
				projectId,
				projectName,
				receiptDate,
			});
			setReference('');
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: 'The client payment receipt could not be recorded.'
			);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div className="mt-4 rounded-md border border-border bg-muted/30 p-3">
			<h4 className="text-sm font-medium text-foreground">{projectLabel}</h4>
			<ul className="mt-2 space-y-1 text-sm text-muted-foreground">
				{slips.map((slip) => (
					<li key={slip.id} className="tabular-nums">
						{slipLabel(slip)} — {formatCurrency(slip.net_pay)}
					</li>
				))}
			</ul>
			{receiptQuery.isPending && (
				<p role="status" className="mt-2 text-sm text-muted-foreground">
					Checking client payment receipt…
				</p>
			)}
			{receiptQuery.isError && (
				<div role="alert" className="mt-2 text-sm text-red-700">
					<p>Could not check the client payment receipt.</p>
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="mt-2"
						onClick={() => void receiptQuery.refetch()}
					>
						Try again
					</Button>
				</div>
			)}
			{receipt && receiptRecorded && (
				<p role="status" className="mt-2 text-sm text-muted-foreground">
					Client receipt recorded on {formatDate(receipt.receipt_date)}. The
					deputation payout list should refresh.
				</p>
			)}
			{receipt && !receiptRecorded && (
				<p className="mt-2 text-sm text-foreground">
					{canRecordReceipt
						? `Record the full client payment receipt for ${projectLabel}, ${formatMonth(
								month
							)} to make these slips eligible for deputation payout.`
						: `Client payment receipt missing. Finance must record the full client payment receipt for ${projectLabel}, ${formatMonth(
								month
							)} before these slips can be paid.`}
				</p>
			)}
			{receipt && !receiptRecorded && canRecordReceipt && (
				<div className="mt-3 flex flex-wrap items-end gap-3">
					<div>
						<label
							htmlFor={`${uid}-receipt-date`}
							className="mb-1 block text-xs text-muted-foreground"
						>
							Client receipt date
						</label>
						<input
							id={`${uid}-receipt-date`}
							name="receipt_date"
							type="date"
							autoComplete="off"
							value={receiptDate}
							disabled={submitting}
							onChange={(event) => setReceiptDate(event.target.value)}
							className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
						/>
					</div>
					<div>
						<label
							htmlFor={`${uid}-receipt-reference`}
							className="mb-1 block text-xs text-muted-foreground"
						>
							Client receipt reference
						</label>
						<input
							id={`${uid}-receipt-reference`}
							name="reference"
							type="text"
							autoComplete="off"
							placeholder="Cheque / NEFT / UTR reference"
							value={reference}
							disabled={submitting}
							onChange={(event) => setReference(event.target.value)}
							className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
						/>
					</div>
					<Button
						type="button"
						onClick={() => void submitReceipt()}
						disabled={!canSubmit}
					>
						{submitting ? 'Recording…' : 'Record client receipt'}
					</Button>
				</div>
			)}
			{receipt && !receiptRecorded && canRecordReceipt && (
				<p className="mt-2 text-xs text-muted-foreground">
					Recording the receipt does not pay the employee. The separate
					Deputation payout action becomes available after the receipt is
					recorded.
				</p>
			)}
			{error && (
				<p role="alert" className="mt-2 text-sm text-red-700">
					{error}
				</p>
			)}
		</div>
	);
}
