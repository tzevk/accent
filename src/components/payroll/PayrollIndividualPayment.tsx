/**
 * PayrollIndividualPayment — record a dated payment for one Payroll Slip
 * (issue #514).
 *
 * HR picks an unpaid slip of the selected month and a payment date; the post
 * goes to `PUT /api/payroll/slips` with `payment_status: 'paid'`. The server
 * owns every safeguard — the month's Payroll Run must be locked, the slip
 * row and run lock serialize the write, and a paid slip can never return to
 * unpaid — so this component only sends the dated instruction and shows the
 * server's refusal verbatim. Bulk payment stays on the run page's
 * "Mark month paid" action; this recorder exists for paying one employee
 * ahead of the rest of the month.
 *
 * The picker lists the whole month (both pay streams), never the dashboard's
 * stream-filtered table, and offers only slips that are not already paid.
 */

import { useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiPut } from '@/lib/api-client';
import { formatDateInput } from '@/lib/format';

export interface PayrollIndividualPaymentSlip {
	id: number;
	employee_id?: number;
	employee_name?: string | null;
	employee_code?: string | null;
	month?: string | null;
	payment_status?: string | null;
	payment_date?: string | null;
}

export interface PayrollIndividualPaymentProps {
	/** Payroll month as `YYYY-MM-01` (a `YYYY-MM` value is accepted too). */
	month: string;
	/** Called after a payment is recorded, so the page can refetch its reads. */
	onRecorded?: () => void;
}

const labelOf = (slip: PayrollIndividualPaymentSlip): string =>
	`${slip.employee_name ?? `Employee #${slip.employee_id ?? slip.id}`}${
		slip.employee_code ? ` (${slip.employee_code})` : ''
	}`;

export function PayrollIndividualPayment({
	month,
	onRecorded,
}: PayrollIndividualPaymentProps) {
	const [slips, setSlips] = useState<PayrollIndividualPaymentSlip[]>([]);
	const [slipId, setSlipId] = useState('');
	const [paymentDate, setPaymentDate] = useState(() =>
		formatDateInput(new Date())
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [success, setSuccess] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const res = (await apiGet('/api/payroll/slips', { month })) as {
					success?: boolean;
					data?: PayrollIndividualPaymentSlip[];
				};
				if (cancelled || !res.success) return;
				const unpaid = (res.data ?? []).filter(
					(slip) => slip.payment_status !== 'paid'
				);
				setSlips(unpaid);
				setSlipId(unpaid[0] ? String(unpaid[0].id) : '');
			} catch {
				if (!cancelled) {
					setError('Payroll Slips for this month could not be loaded.');
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [month]);

	const canSubmit = !submitting && slipId !== '' && paymentDate !== '';

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!canSubmit) return;
		const slip = slips.find((candidate) => String(candidate.id) === slipId);
		setSubmitting(true);
		setError(null);
		setSuccess(null);
		try {
			await apiPut('/api/payroll/slips', {
				id: Number(slipId),
				payment_status: 'paid',
				payment_date: paymentDate,
			});
			const remaining = slips.filter(
				(candidate) => String(candidate.id) !== slipId
			);
			setSlips(remaining);
			setSlipId(remaining[0] ? String(remaining[0].id) : '');
			setSuccess(
				`Recorded payment for ${slip ? labelOf(slip) : 'the slip'} on ${paymentDate}.`
			);
			onRecorded?.();
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: 'The individual payment could not be recorded.'
			);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<section
			aria-label="Individual payment"
			className="rounded-xl border border-border bg-card p-4 mb-6"
		>
			<h2 className="text-base font-semibold text-foreground mb-1">
				Individual payment
			</h2>
			<p className="text-sm text-muted-foreground mb-4">
				Record a dated payment for one employee in a finalized month. The
				rest of the month stays unpaid until it is paid individually or in
				bulk.
			</p>
			{slips.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					Every Payroll Slip for this month is already paid.
				</p>
			) : (
				<form
					onSubmit={handleSubmit}
					className="flex flex-wrap items-end gap-3"
				>
					<div>
						<label
							htmlFor="payroll-individual-payment-slip"
							className="block text-sm font-medium text-foreground mb-1"
						>
							Employee to mark paid
						</label>
						<select
							id="payroll-individual-payment-slip"
							value={slipId}
							onChange={(event) => setSlipId(event.target.value)}
							className="px-3 py-2 border border-border rounded-lg text-sm bg-background text-foreground"
						>
							{slips.map((slip) => (
								<option key={slip.id} value={slip.id}>
									{labelOf(slip)}
								</option>
							))}
						</select>
					</div>
					<div>
						<label
							htmlFor="payroll-individual-payment-date"
							className="block text-sm font-medium text-foreground mb-1"
						>
							Payment date
						</label>
						<input
							id="payroll-individual-payment-date"
							type="date"
							value={paymentDate}
							onChange={(event) => setPaymentDate(event.target.value)}
							className="px-3 py-2 border border-border rounded-lg text-sm bg-background text-foreground"
						/>
					</div>
					<button
						type="submit"
						disabled={!canSubmit}
						className="inline-flex items-center px-4 py-2 bg-[#7F2487] text-white rounded-lg hover:bg-[#86288F] disabled:opacity-50 transition-colors text-sm font-medium"
					>
						{submitting ? 'Recording…' : 'Record individual payment'}
					</button>
				</form>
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
		</section>
	);
}
