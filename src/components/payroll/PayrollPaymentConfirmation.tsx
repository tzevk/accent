'use client';

import { useState } from 'react';
import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { formatCurrency, formatDateNumeric } from '@/lib/format';

export interface PayrollRegularPaymentSummary {
	headcount: number;
	paid_slips: number;
	unpaid_net_pay: number;
	outstanding: {
		id: number;
		name: string | null;
		employee_code: string | null;
	}[];
}

interface Props {
	summary: {
		headcount: number;
		paid_slips: number;
		unpaid_net_pay: number;
		regular_payment: PayrollRegularPaymentSummary;
	};
	month: string;
	paymentDate: string;
	busy: boolean;
	onCancel: () => void;
	onConfirm: () => void;
}

export function PayrollPaymentConfirmation({
	summary,
	month,
	paymentDate,
	busy,
	onCancel,
	onConfirm,
}: Props) {
	const [acknowledged, setAcknowledged] = useState(false);
	// The batch pays regular slips only (#520): amounts and names come from
	// `regular_payment`, never the whole-run figures. Deputation slips still
	// unpaid are counted only so the dialog can say they are not in this
	// batch — their names and amounts belong to the separate payout (#522).
	const regular = summary.regular_payment;
	const remaining = regular.headcount - regular.paid_slips;
	const deputationRemaining =
		summary.headcount - summary.paid_slips - remaining;
	return (
		<Modal
			open
			title="Mark month paid"
			size="md"
			onClose={onCancel}
			dismissible={!busy}
			footer={
				<>
					<Button
						type="button"
						variant="outline"
						disabled={busy}
						onClick={onCancel}
					>
						Cancel
					</Button>
					<Button
						type="button"
						disabled={busy || !acknowledged}
						onClick={onConfirm}
					>
						Mark month paid
					</Button>
				</>
			}
		>
			<div className="space-y-4 text-sm text-foreground">
				<div>
					<p>
						{month} · {remaining} unpaid {remaining === 1 ? 'slip' : 'slips'}
					</p>
					<p className="text-xl font-semibold tabular-nums">
						{formatCurrency(regular.unpaid_net_pay)}
					</p>
					{regular.outstanding.length > 0 && (
						<ul className="mt-2 space-y-1 text-muted-foreground">
							{regular.outstanding.map((slip) => (
								<li key={slip.id}>
									{slip.name ?? `Slip #${slip.id}`}
									{slip.employee_code ? ` (${slip.employee_code})` : ''}
								</li>
							))}
						</ul>
					)}
				</div>
				<p>Accent records payments only. It does not transfer money.</p>
				{deputationRemaining > 0 && (
					<p className="text-muted-foreground">
						Unpaid deputation slips are paid separately after client receipt and
						are not included in this batch.
					</p>
				)}
				{regular.paid_slips > 0 && (
					<p className="text-muted-foreground">
						Already paid: {regular.paid_slips}. Payment dates and references
						stay unchanged.
					</p>
				)}
				<label className="flex items-start gap-2 font-medium">
					<input
						type="checkbox"
						className="mt-1 size-4 shrink-0 accent-primary"
						checked={acknowledged}
						disabled={busy}
						onChange={(event) => setAcknowledged(event.target.checked)}
					/>
					<span>
						I confirm regular payment across Payroll and Contract on{' '}
						{formatDateNumeric(paymentDate)} for{' '}
						{remaining === 1
							? 'the remaining slip'
							: `the ${remaining} remaining slips`}
						.
					</span>
				</label>
			</div>
		</Modal>
	);
}
