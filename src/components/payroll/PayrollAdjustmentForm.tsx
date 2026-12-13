/**
 * PayrollAdjustmentForm — record a signed correction from an existing
 * paid Payroll Slip into a later open month (issue #515).
 *
 * HR picks the original paid slip, a signed amount (+ adds pay, − takes
 * pay back), a reason and the target month. The post goes to
 * `POST /api/payroll/adjustments` with one idempotency key held for the
 * form session: a network retry reuses the same key (the server returns
 * the original row instead of writing a second correction), and the key
 * rotates only after a recorded success. The original slip is never
 * rewritten — generation of the target month prices the pending row
 * once and marks it applied.
 *
 * Recorded adjustments are listed below the form with their destination
 * verdict from the server: a correction whose employee has left (or whose
 * target month is locked/paid) stays visible as unavailable for HR
 * resolution instead of vanishing.
 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatCurrency, formatMonth } from '@/lib/format';

export interface PayrollAdjustmentDestination {
	status: string;
	code: string | null;
	message: string | null;
}

export interface RecordedPayrollAdjustment {
	id: number;
	employee_name?: string | null;
	employee_code?: string | null;
	original_month?: string | null;
	target_month?: string | null;
	amount: number;
	reason: string;
	applied_slip_id?: number | null;
	destination?: PayrollAdjustmentDestination | null;
}

interface PaidSlipOption {
	id: number;
	employee_id: number;
	employee_name?: string | null;
	employee_code?: string | null;
	month?: string | null;
	net_pay?: string | number | null;
}

export interface PayrollAdjustmentFormProps {
	/** The Payroll Run page month (`YYYY-MM-01`); the form's default target. */
	targetMonth?: string;
}

const newIdempotencyKey = (): string => {
	try {
		const uuid = globalThis.crypto?.randomUUID?.();
		if (uuid) return `payroll-adjustment-${uuid}`.slice(0, 80);
	} catch {
		// Fall through to the timestamp key below.
	}
	return `payroll-adjustment-${Date.now()}-${Math.floor(
		Math.random() * 1_000_000_000
	)}`.slice(0, 80);
};

const monthInputOf = (month: string | undefined): string =>
	(month ?? '').slice(0, 7);

export function PayrollAdjustmentForm({
	targetMonth,
}: PayrollAdjustmentFormProps) {
	const [paidSlips, setPaidSlips] = useState<PaidSlipOption[]>([]);
	const [adjustments, setAdjustments] = useState<
		RecordedPayrollAdjustment[]
	>([]);
	const [originalSlipId, setOriginalSlipId] = useState('');
	const [amount, setAmount] = useState('');
	const [reason, setReason] = useState('');
	const [monthInput, setMonthInput] = useState(() =>
		monthInputOf(targetMonth)
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [success, setSuccess] = useState<string | null>(null);
	const [destinationWarning, setDestinationWarning] = useState<
		string | null
	>(null);
	const idempotencyKeyRef = useRef<string>('');
	if (!idempotencyKeyRef.current) {
		idempotencyKeyRef.current = newIdempotencyKey();
	}

	useEffect(() => {
		setMonthInput(monthInputOf(targetMonth));
	}, [targetMonth]);

	const loadAdjustments = async () => {
		try {
			const res = (await apiGet('/api/payroll/adjustments', {})) as {
				success?: boolean;
				data?: RecordedPayrollAdjustment[];
			};
			if (res.success) setAdjustments(res.data ?? []);
		} catch {
			// The list is supplementary; the form itself stays usable.
		}
	};

	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const res = (await apiGet('/api/payroll/slips', {
					payment_status: 'paid',
				})) as { success?: boolean; data?: PaidSlipOption[] };
				if (!cancelled && res.success) {
					setPaidSlips(res.data ?? []);
				}
			} catch {
				if (!cancelled) {
					setError('Paid Payroll Slips could not be loaded.');
				}
			}
			await loadAdjustments();
		})();
		return () => {
			cancelled = true;
		};
		// Load once on mount; the list refreshes after each recording.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const canSubmit =
		!submitting &&
		originalSlipId !== '' &&
		amount.trim() !== '' &&
		reason.trim() !== '' &&
		monthInput !== '';

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!canSubmit) return;
		setSubmitting(true);
		setError(null);
		setSuccess(null);
		setDestinationWarning(null);
		try {
			const res = (await apiPost('/api/payroll/adjustments', {
				original_slip_id: Number(originalSlipId),
				target_month: `${monthInput}-01`,
				amount: Number(amount),
				reason: reason.trim(),
				idempotency_key: idempotencyKeyRef.current,
			})) as {
				success?: boolean;
				data?: RecordedPayrollAdjustment & {
					destination?: PayrollAdjustmentDestination | null;
				};
			};
			const recorded = res.data;
			setSuccess(
				recorded
					? `Payroll adjustment recorded: ${recorded.amount} for ${monthInput}.`
					: 'Payroll adjustment recorded.'
			);
			if (recorded?.destination?.status === 'unavailable') {
				setDestinationWarning(
					recorded.destination.message ??
						'The target month cannot receive this adjustment yet.'
				);
			}
			// Only a recorded success rotates the key; a retry after a
			// failure replays the same submission instead of duplicating.
			idempotencyKeyRef.current = newIdempotencyKey();
			setAmount('');
			setReason('');
			await loadAdjustments();
		} catch (err) {
			setError(
				err instanceof Error ? err.message : 'Failed to record the adjustment'
			);
		} finally {
			setSubmitting(false);
		}
	};

	const inputClass =
		'px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]';

	return (
		<section
			aria-labelledby="payroll-adjustment-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<h3
				id="payroll-adjustment-heading"
				className="text-sm font-semibold text-gray-900"
			>
				Payroll adjustments
			</h3>
			<p className="mt-1 text-sm text-gray-600">
				Record a signed correction from an existing paid Payroll Slip into a
				later open month. The original slip is never rewritten; the adjustment
				is priced once into the target month&apos;s slip.
			</p>

			<form
				onSubmit={handleSubmit}
				className="mt-3 flex flex-wrap items-end gap-3"
			>
				<div>
					<label
						htmlFor="payroll-adjustment-original-slip"
						className="block text-sm font-medium text-gray-700"
					>
						Original paid Payroll Slip
					</label>
					<select
						id="payroll-adjustment-original-slip"
						className={inputClass}
						value={originalSlipId}
						onChange={(e) => setOriginalSlipId(e.target.value)}
					>
						<option value="">Select a paid slip…</option>
						{paidSlips.map((slip) => (
							<option key={slip.id} value={slip.id}>
								{slip.employee_name}
								{slip.employee_code ? ` (${slip.employee_code})` : ''}
								{slip.month ? ` — ${formatMonth(slip.month)}` : ''}
								{slip.net_pay != null
									? ` · Net ${formatCurrency(Number(slip.net_pay))}`
									: ''}
							</option>
						))}
					</select>
				</div>
				<div>
					<label
						htmlFor="payroll-adjustment-target-month"
						className="block text-sm font-medium text-gray-700"
					>
						Target month
					</label>
					<input
						id="payroll-adjustment-target-month"
						type="month"
						className={inputClass}
						value={monthInput}
						onChange={(e) => setMonthInput(e.target.value)}
					/>
				</div>
				<div>
					<label
						htmlFor="payroll-adjustment-amount"
						className="block text-sm font-medium text-gray-700"
					>
						Adjustment amount
					</label>
					<input
						id="payroll-adjustment-amount"
						type="number"
						step="0.01"
						className={inputClass}
						value={amount}
						placeholder="+1000 or −500"
						onChange={(e) => setAmount(e.target.value)}
					/>
				</div>
				<div>
					<label
						htmlFor="payroll-adjustment-reason"
						className="block text-sm font-medium text-gray-700"
					>
						Reason
					</label>
					<input
						id="payroll-adjustment-reason"
						type="text"
						className={inputClass}
						value={reason}
						placeholder="Why this correction is needed"
						onChange={(e) => setReason(e.target.value)}
					/>
				</div>
				<button
					type="submit"
					disabled={!canSubmit}
					className="px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
				>
					Record payroll adjustment
				</button>
			</form>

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
			{destinationWarning && (
				<p role="status" className="mt-1 text-sm text-amber-800">
					{destinationWarning}
				</p>
			)}

			{adjustments.length > 0 && (
				<ul className="mt-4 space-y-1 text-sm text-gray-700">
					{adjustments.map((item) => (
						<li key={item.id}>
							<span className="font-medium">{item.amount}</span>{' '}
							{item.reason} — {item.employee_name}
							{item.employee_code ? ` (${item.employee_code})` : ''}
							{item.target_month
								? ` · Target ${formatMonth(item.target_month)}`
								: ''}
							{item.applied_slip_id != null ? (
								<> · Applied to Payroll Slip #{item.applied_slip_id}</>
							) : item.destination?.status === 'unavailable' ? (
								<> · {item.destination.message}</>
							) : (
								<> · Waiting for the target month slip</>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
