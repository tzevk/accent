/**
 * DeputationPayout — record the separate deputation payout for one month
 * (issue #522, ADR 0041).
 *
 * Finance's full client receipt releases deputation slips for this separate
 * HR payout; confirmed zero-hour slips need no receipt and arrive already
 * eligible. Receipt itself never marks an employee paid, and regular payroll
 * never pays these slips (#520) — this section is the only path, reached from
 * Accounting & Payment on a finalized month.
 *
 * The lists come from `GET /api/payroll/runs/deputation-payout` through
 * TanStack Query (`['payroll', 'deputation-payout', month]`): eligible slips
 * by name and amount, the slips still awaiting client receipt, and any the
 * server holds as not payable. Recording posts the exact eligible slip ids
 * with the payment date, an optional reference and `acknowledged: true` to
 * the same endpoint through a mutation. The server owns every safeguard —
 * the acknowledgement gate, the finalized run and the exact-scope check (a
 * changed scope is refused and the lists are refetched here) — and a repeated
 * all-paid request is idempotent there, while this component drops its
 * opener once nothing is eligible so the modal cannot be reopened to pay
 * twice. The page owns the summary and slip-list refetch through
 * `onRecorded`; success is shown only after that refetch and this query's
 * invalidation (which refetches the lists) complete.
 */

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { add, toNumber } from '@/lib/money';
import {
	formatCurrency,
	formatDateInput,
	formatDateNumeric,
	formatMonth,
} from '@/lib/format';
import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import {
	DeputationReceiptGate,
	type RecordedDeputationReceipt,
} from './DeputationReceiptGate';

export interface DeputationPayoutSlip {
	id: number;
	name: string | null;
	employee_code: string | null;
	net_pay: number;
	/** Present on awaiting-receipt slips: the project whose receipt is missing. */
	project_id?: number;
	project_name?: string | null;
}

export interface DeputationPayoutProps {
	/** Payroll month as `YYYY-MM-01`. */
	month: string;
	/** Called after a payout is recorded, so the page can refetch its reads. */
	onRecorded?: () => void | Promise<unknown>;
}

interface PayoutLists {
	eligible: DeputationPayoutSlip[];
	awaitingReceipt: DeputationPayoutSlip[];
	unpayable: DeputationPayoutSlip[];
	paidCount: number;
}

interface PayoutBody {
	month: string;
	payment_date: string;
	payment_reference?: string;
	acknowledged: true;
	slip_ids: number[];
}

const EMPTY_LISTS: PayoutLists = {
	eligible: [],
	awaitingReceipt: [],
	unpayable: [],
	paidCount: 0,
};

const labelOf = (slip: DeputationPayoutSlip): string =>
	`${slip.name ?? `Slip #${slip.id}`}${
		slip.employee_code ? ` (${slip.employee_code})` : ''
	}`;

const slipWord = (count: number) => (count === 1 ? 'slip' : 'slips');

/** The month's payout lists as the endpoint reads them; throws on refusal. */
const readPayoutLists = async (month: string): Promise<PayoutLists> => {
	const res = (await apiGet('/api/payroll/runs/deputation-payout', {
		month,
	})) as {
		success?: boolean;
		data?: {
			eligible?: DeputationPayoutSlip[];
			awaiting_receipt?: DeputationPayoutSlip[];
			unpayable?: DeputationPayoutSlip[];
			paid_count?: number;
		};
	};
	if (!res.success) throw new Error('Could not load deputation payout.');
	return {
		eligible: res.data?.eligible ?? [],
		awaitingReceipt: res.data?.awaiting_receipt ?? [],
		unpayable: res.data?.unpayable ?? [],
		paidCount: res.data?.paid_count ?? 0,
	};
};

export function DeputationPayout({ month, onRecorded }: DeputationPayoutProps) {
	const queryClient = useQueryClient();
	const payoutKey = ['payroll', 'deputation-payout', month] as const;
	const [open, setOpen] = useState(false);
	const [acknowledged, setAcknowledged] = useState(false);
	const [paymentDate, setPaymentDate] = useState(() =>
		formatDateInput(new Date())
	);
	const [paymentReference, setPaymentReference] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [success, setSuccess] = useState<string | null>(null);

	const payoutQuery = useQuery({
		queryKey: payoutKey,
		queryFn: () => readPayoutLists(month),
	});

	const payoutMutation = useMutation({
		mutationFn: (body: PayoutBody) =>
			apiPost('/api/payroll/runs/deputation-payout', body),
	});

	const lists = payoutQuery.data ?? EMPTY_LISTS;
	const { eligible, awaitingReceipt, unpayable, paidCount } = lists;
	const loading = payoutQuery.isPending;
	const error =
		actionError ??
		(payoutQuery.isError ? 'Could not load deputation payout.' : null);
	const busy = submitting || payoutMutation.isPending;
	const eligibleTotal = toNumber(add(...eligible.map((slip) => slip.net_pay)));
	const canConfirm =
		!busy && acknowledged && paymentDate !== '' && eligible.length > 0;

	const openModal = () => {
		// A fresh acknowledgement every time the modal opens: reopening after
		// a cancel (or a refusal) never inherits the previous check.
		setAcknowledged(false);
		setActionError(null);
		setOpen(true);
	};

	const closeModal = () => {
		if (!busy) setOpen(false);
	};

	const awaitingGroups = new Map<
		number,
		{
			projectId: number;
			projectName: string | null;
			slips: DeputationPayoutSlip[];
		}
	>();
	const awaitingWithoutProject: DeputationPayoutSlip[] = [];
	for (const slip of awaitingReceipt) {
		if (slip.project_id == null) {
			awaitingWithoutProject.push(slip);
			continue;
		}
		const group = awaitingGroups.get(slip.project_id) ?? {
			projectId: slip.project_id,
			projectName: slip.project_name ?? null,
			slips: [],
		};
		group.projectName = group.projectName ?? slip.project_name ?? null;
		group.slips.push(slip);
		awaitingGroups.set(slip.project_id, group);
	}

	const handleReceiptRecorded = async (receipt: RecordedDeputationReceipt) => {
		await onRecorded?.();
		await queryClient.invalidateQueries({ queryKey: payoutKey });
		setSuccess(
			`Client receipt recorded for ${
				receipt.projectName ?? `Project #${receipt.projectId}`
			} on ${receipt.receiptDate}. The slips are now eligible for deputation payout.`
		);
	};

	const handleConfirm = async () => {
		if (!canConfirm) return;
		const reference = paymentReference.trim();
		const recordedCount = eligible.length;
		let posted = false;
		setSubmitting(true);
		setActionError(null);
		setSuccess(null);
		try {
			await payoutMutation.mutateAsync({
				month,
				payment_date: paymentDate,
				...(reference ? { payment_reference: reference } : {}),
				acknowledged: true,
				slip_ids: eligible.map((slip) => slip.id),
			});
			posted = true;
			// The page refetches the run summary and every slip list first;
			// then this query invalidates and refetches its lists. Only after
			// both complete does success show, so a stale screen can never
			// report a payout that has not landed.
			await onRecorded?.();
			await queryClient.invalidateQueries({ queryKey: payoutKey });
			setOpen(false);
			setSuccess(
				`Recorded deputation payout for ${recordedCount} ${slipWord(
					recordedCount
				)} on ${paymentDate}.`
			);
		} catch (err) {
			setActionError(
				err instanceof Error
					? err.message
					: 'Deputation payout could not be recorded.'
			);
			setOpen(false);
			// A refused scope (the eligible set changed under this modal) is
			// refetched so the section quotes the month as it now stands.
			const refetched = await payoutQuery.refetch();
			if (refetched.isError && posted) {
				// The payout landed but the re-read failed: drop those slips
				// from the cached lists so they cannot be offered again stale.
				queryClient.setQueryData<PayoutLists>(payoutKey, (prev) =>
					prev
						? {
								...prev,
								eligible: [],
								paidCount: prev.paidCount + prev.eligible.length,
							}
						: prev
				);
			}
		} finally {
			setSubmitting(false);
		}
	};

	const renderSlipList = (slips: DeputationPayoutSlip[]) => (
		<ul className="mt-2 space-y-1 text-muted-foreground">
			{slips.map((slip) => (
				<li key={slip.id} className="tabular-nums">
					{labelOf(slip)} — {formatCurrency(slip.net_pay)}
				</li>
			))}
		</ul>
	);

	const hasNoDeputation =
		!loading &&
		!payoutQuery.isError &&
		eligible.length === 0 &&
		awaitingReceipt.length === 0 &&
		unpayable.length === 0 &&
		paidCount === 0;

	return (
		<section
			aria-label="Deputation payout"
			className="border-t border-border py-5"
		>
			<h2 className="text-base font-semibold text-foreground mb-1">
				Deputation payout
			</h2>
			{loading && (
				<p role="status" className="text-sm text-muted-foreground">
					Loading deputation payout…
				</p>
			)}
			{hasNoDeputation && (
				<p className="text-sm text-muted-foreground">
					No deputation slips for this month.
				</p>
			)}
			{eligible.length > 0 && (
				<div>
					<h3 className="text-sm font-medium text-foreground">
						Eligible for payout
					</h3>
					{renderSlipList(eligible)}
					<Button
						type="button"
						className="mt-3"
						disabled={busy}
						onClick={openModal}
					>
						Pay deputation payout
					</Button>
				</div>
			)}
			{awaitingReceipt.length > 0 && (
				<div className="mt-4">
					<h3 className="text-sm font-medium text-foreground">
						Awaiting client receipt
					</h3>
					<p className="mt-1 text-sm text-muted-foreground">
						These slips cannot be paid yet. Finance must record the full client
						payment receipt for the project and work month; recording the
						receipt does not pay the employee.
					</p>
					{awaitingWithoutProject.length > 0 &&
						renderSlipList(awaitingWithoutProject)}
					{[...awaitingGroups.values()].map((group) => (
						<DeputationReceiptGate
							key={group.projectId}
							month={month}
							projectId={group.projectId}
							projectName={group.projectName}
							slips={group.slips}
							onRecorded={handleReceiptRecorded}
						/>
					))}
				</div>
			)}
			{unpayable.length > 0 && (
				<div className="mt-4">
					<h3 className="text-sm font-medium text-foreground">Not payable</h3>
					<p className="mt-1 text-sm text-muted-foreground">
						These stamped slips cannot be paid from this month. Their recorded
						deputation evidence is invalid or the Payroll Run is not finalized.
						Check the slip snapshot or regenerate the slip.
					</p>
					{renderSlipList(unpayable)}
				</div>
			)}
			{paidCount > 0 && (
				<p className="mt-3 text-sm text-muted-foreground">
					Deputation payout already recorded for {paidCount}{' '}
					{slipWord(paidCount)}.
				</p>
			)}
			{error && (
				<p role="alert" className="mt-3 text-sm text-red-700">
					{error}
				</p>
			)}
			{success && (
				<p role="status" className="mt-3 text-sm text-green-700">
					{success}
				</p>
			)}

			{open && (
				<Modal
					open
					title="Deputation payout"
					size="md"
					onClose={closeModal}
					dismissible={!busy}
					footer={
						<>
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={closeModal}
							>
								Cancel
							</Button>
							<Button
								type="button"
								disabled={!canConfirm}
								onClick={handleConfirm}
							>
								{busy ? 'Recording…' : 'Record deputation payout'}
							</Button>
						</>
					}
				>
					<div className="space-y-4 text-sm text-foreground">
						<div>
							<p>
								{formatMonth(month)} · {eligible.length} eligible{' '}
								{slipWord(eligible.length)}
							</p>
							<p className="text-xl font-semibold tabular-nums">
								{formatCurrency(eligibleTotal)}
							</p>
							{renderSlipList(eligible)}
						</div>
						<p>Accent records payments only. It does not transfer money.</p>
						<div className="flex flex-wrap items-end gap-3">
							<div>
								<label
									htmlFor="deputation-payout-date"
									className="block font-medium mb-1"
								>
									Payment date
								</label>
								<input
									id="deputation-payout-date"
									type="date"
									value={paymentDate}
									disabled={busy}
									onChange={(event) => setPaymentDate(event.target.value)}
									className="px-3 py-2 border border-border rounded-md bg-background text-foreground"
								/>
							</div>
							<div>
								<label
									htmlFor="deputation-payout-reference"
									className="block font-medium mb-1"
								>
									Payment reference (optional)
								</label>
								<input
									id="deputation-payout-reference"
									type="text"
									value={paymentReference}
									disabled={busy}
									onChange={(event) => setPaymentReference(event.target.value)}
									className="px-3 py-2 border border-border rounded-md bg-background text-foreground"
								/>
							</div>
						</div>
						<label className="flex items-start gap-2 font-medium">
							<input
								type="checkbox"
								className="mt-1 size-4 shrink-0 accent-primary"
								checked={acknowledged}
								disabled={busy}
								onChange={(event) => setAcknowledged(event.target.checked)}
							/>
							<span>
								I confirm these deputation slips are eligible for payout and
								Accent will record payment on {formatDateNumeric(paymentDate)}{' '}
								for the {eligible.length} eligible {slipWord(eligible.length)}.
							</span>
						</label>
					</div>
				</Modal>
			)}
		</section>
	);
}
