'use client';

import { useState } from 'react';
import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { formatCurrency, formatDateNumeric } from '@/lib/format';

interface Props {
	summary: { headcount: number; paid_slips: number; unpaid_net_pay: number };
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
	const remaining = summary.headcount - summary.paid_slips;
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
						{formatCurrency(summary.unpaid_net_pay)}
					</p>
				</div>
				<p>Accent records payments only. It does not transfer money.</p>
				{summary.paid_slips > 0 && (
					<p className="text-muted-foreground">
						Already paid: {summary.paid_slips}. Payment dates and references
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
						I confirm payment across Payroll and Contract on{' '}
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
