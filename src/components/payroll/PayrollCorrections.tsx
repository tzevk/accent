'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatCurrency, formatMonth } from '@/lib/format';
import { SLIP_LINE_COMPONENTS } from '@/lib/payroll-slip-lines';

/**
 * Payroll Corrections (#495).
 *
 * On a published, paid Payroll Slip this renders the corrections recorded
 * against it and the form that records one: one earning/deduction component, a
 * signed amount, a required reason, and evidence. A draft or an unpaid
 * submitted slip refuses the form: an unpaid month is still reopenable, so it
 * is fixed by reopening rather than by a correction. Without a slip it renders
 * finance's pending-corrections queue across months.
 *
 * The server owns authorization and destination selection. The form keeps one
 * idempotency key until the request succeeds, so a network retry cannot record
 * the same correction twice.
 */

interface AdditionalSalary {
	id: number;
	status: string;
	settlement_state: string;
	settlement_reason: string | null;
	destination_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string;
}

interface Correction {
	id: number;
	payroll_slip_id: number;
	employee_id: number;
	employee_name: string | null;
	employee_code: string | null;
	source_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string;
	reason: string;
	evidence: string;
	status: string;
	destination_month: string;
	created_at: string | null;
	additional_salary: AdditionalSalary | null;
}

interface SlipWithCorrections {
	id: number;
	month?: string | null;
	submitted_at?: string | null;
	payment_status?: string | null;
	employee_name?: string | null;
	employee_code?: string | null;
	corrections?: Correction[];
}

interface CorrectionResponse {
	success: boolean;
	data: { correction: Correction; additional_salary: AdditionalSalary };
	duplicate?: boolean;
	message?: string;
}

interface CorrectionListResponse {
	success: boolean;
	data: Correction[];
}

const componentLabel = (key: string): string =>
	SLIP_LINE_COMPONENTS.find((component) => component.key === key)?.label ?? key;

const statusLabel = (status: string): string =>
	status.charAt(0).toUpperCase() + status.slice(1);

const newIdempotencyKey = (): string =>
	typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
		? crypto.randomUUID()
		: `corr-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const amountClass = (amount: string): string =>
	Number(amount) < 0 ? 'text-red-700' : 'text-green-700';

function CorrectionRow({ correction }: { correction: Correction }) {
	const settlement =
		correction.additional_salary?.settlement_state === 'finance_settlement';
	return (
		<li className="py-3">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<span className="text-sm font-medium text-gray-900">
					{componentLabel(correction.component)}
				</span>
				<span
					className={`text-sm font-semibold ${amountClass(correction.amount)}`}
				>
					{formatCurrency(correction.amount)}
				</span>
				<span className="text-xs text-gray-600">
					Targets {formatMonth(correction.destination_month)}
				</span>
				<span className="text-xs text-gray-500">
					{statusLabel(correction.status)}
				</span>
				{settlement && (
					<span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
						Finance settlement
					</span>
				)}
				{correction.additional_salary?.status &&
					correction.additional_salary.status !== correction.status && (
						<span className="text-xs text-gray-500">
							Line {statusLabel(correction.additional_salary.status)}
						</span>
					)}
			</div>
			<p className="mt-1 text-xs text-gray-600">{correction.reason}</p>
			<p className="mt-0.5 text-xs text-gray-500">
				Source {formatMonth(correction.source_month)}
			</p>
		</li>
	);
}

function PendingCorrections() {
	const query = useQuery({
		queryKey: ['payroll', 'corrections', 'pending'],
		queryFn: () =>
			apiGet<CorrectionListResponse>('/api/payroll/corrections', {
				status: 'pending',
			}),
	});
	const corrections = query.data?.data ?? [];
	const financeSettlement = corrections.filter(
		(correction) =>
			correction.additional_salary?.settlement_state === 'finance_settlement'
	).length;

	return (
		<section className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="text-sm font-semibold text-gray-900">
					Pending corrections
				</h2>
				<span className="text-xs text-gray-500">
					{corrections.length} pending
					{financeSettlement > 0
						? ` · ${financeSettlement} for finance settlement`
						: ''}
				</span>
			</div>
			{query.isPending ? (
				<p className="mt-2 text-sm text-gray-500">Loading corrections…</p>
			) : query.isError ? (
				<p className="mt-2 text-sm text-red-700">
					{query.error?.message || 'Failed to load corrections'}
				</p>
			) : corrections.length === 0 ? (
				<p className="mt-2 text-sm text-gray-600">
					No pending corrections. Corrections are recorded from a published
					Payroll Slip.
				</p>
			) : (
				<ul
					aria-label="Pending Payroll Corrections"
					className="mt-2 divide-y divide-gray-100"
				>
					{corrections.map((correction) => (
						<li key={correction.id} className="py-3">
							<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
								<span className="text-sm font-medium text-gray-900">
									{correction.employee_name || 'Employee'}
								</span>
								{correction.employee_code && (
									<span className="text-xs text-gray-500">
										{correction.employee_code}
									</span>
								)}
								<span className="text-sm text-gray-800">
									{componentLabel(correction.component)}
								</span>
								<span
									className={`text-sm font-semibold ${amountClass(
										correction.amount
									)}`}
								>
									{formatCurrency(correction.amount)}
								</span>
								<span className="text-xs text-gray-600">
									→ {formatMonth(correction.destination_month)}
								</span>
								{correction.additional_salary?.settlement_state ===
									'finance_settlement' && (
									<span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
										Finance settlement
									</span>
								)}
							</div>
							<p className="mt-1 text-xs text-gray-600">{correction.reason}</p>
							<p className="mt-0.5 text-xs text-gray-500">
								Source {formatMonth(correction.source_month)}
							</p>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

export default function PayrollCorrections({
	slip = null,
	onChanged = () => {},
}: {
	slip?: SlipWithCorrections | null;
	onChanged?: () => void | Promise<void>;
}) {
	const [component, setComponent] = useState('basic');
	const [amount, setAmount] = useState('');
	const [reason, setReason] = useState('');
	const [evidence, setEvidence] = useState('');
	const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
	const [saving, setSaving] = useState(false);
	const [message, setMessage] = useState('');
	const [error, setError] = useState('');

	if (!slip) return <PendingCorrections />;

	const corrections = slip.corrections ?? [];
	// Payment is the permanent state: a paid slip can no longer be reopened, so
	// a correction against it cannot collide with a withdrawn source row. This
	// also keeps a pre-#494 paid slip (no `submitted_at`) correctable.
	const correctable = slip.payment_status === 'paid';

	const submit = async (event: React.FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSaving(true);
		setError('');
		setMessage('');
		try {
			const response = await apiPost<CorrectionResponse>(
				'/api/payroll/corrections',
				{
					slip_id: slip.id,
					component,
					amount,
					reason,
					evidence,
					idempotency_key: idempotencyKey,
				}
			);
			setMessage(
				response?.duplicate
					? 'This correction was already recorded.'
					: `Correction recorded for ${formatMonth(
							response?.data?.additional_salary?.destination_month ?? ''
						)}.`
			);
			setAmount('');
			setReason('');
			setEvidence('');
			setIdempotencyKey(newIdempotencyKey());
			await onChanged();
		} catch (submitError) {
			setError(
				submitError instanceof Error
					? submitError.message
					: 'Failed to record the correction'
			);
		} finally {
			setSaving(false);
		}
	};

	return (
		<section className="mt-6 rounded-xl border border-gray-200 bg-white p-4 shadow-sm print:hidden">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="text-sm font-semibold text-gray-900">
					Payroll corrections
				</h2>
				<span className="text-xs text-gray-500">
					{corrections.length} recorded
				</span>
			</div>

			{corrections.length === 0 ? (
				<p className="mt-2 text-sm text-gray-600">
					No corrections recorded against this Payroll Slip.
				</p>
			) : (
				<ul
					aria-label="Payroll Corrections"
					className="mt-2 divide-y divide-gray-100"
				>
					{corrections.map((correction) => (
						<CorrectionRow key={correction.id} correction={correction} />
					))}
				</ul>
			)}

			{!correctable ? (
				<p className="mt-4 rounded-lg bg-gray-50 p-3 text-sm text-gray-600">
					Corrections become available after the Payroll Slip is paid. A draft
					is edited or recalculated instead, and an unpaid submitted month is
					reopened and redone rather than corrected.
				</p>
			) : (
				<form className="mt-4 space-y-3" onSubmit={submit}>
					<p className="text-xs text-gray-500">
						The source slip, its Timesheet, and its figures stay unchanged. The
						correction creates one Additional Salary line for the first later
						open payroll month.
					</p>
					<div className="grid gap-3 sm:grid-cols-2">
						<label className="text-sm text-gray-700">
							Component
							<select
								value={component}
								onChange={(event) => setComponent(event.target.value)}
								className="mt-1 block w-full rounded-lg border border-gray-300 p-2 text-sm"
							>
								{SLIP_LINE_COMPONENTS.map((line) => (
									<option key={line.key} value={line.key}>
										{line.label} ({line.kind})
									</option>
								))}
							</select>
						</label>
						<label className="text-sm text-gray-700">
							Signed amount
							<input
								value={amount}
								onChange={(event) => setAmount(event.target.value)}
								inputMode="decimal"
								placeholder="e.g. -500.00 to recover"
								className="mt-1 block w-full rounded-lg border border-gray-300 p-2 text-sm"
							/>
						</label>
					</div>
					<label className="block text-sm text-gray-700">
						Reason
						<textarea
							value={reason}
							onChange={(event) => setReason(event.target.value)}
							rows={2}
							className="mt-1 block w-full rounded-lg border border-gray-300 p-2 text-sm"
						/>
					</label>
					<label className="block text-sm text-gray-700">
						Evidence
						<textarea
							value={evidence}
							onChange={(event) => setEvidence(event.target.value)}
							rows={2}
							placeholder="Reference the approval, payslip, or calculation"
							className="mt-1 block w-full rounded-lg border border-gray-300 p-2 text-sm"
						/>
					</label>
					<button
						type="submit"
						disabled={saving}
						className="inline-flex items-center rounded-lg bg-purple-800 px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
					>
						{saving ? 'Recording…' : 'Record correction'}
					</button>
					{message && (
						<p className="text-sm text-green-700" role="status">
							{message}
						</p>
					)}
					{error && (
						<p className="text-sm text-red-700" role="alert">
							{error}
						</p>
					)}
				</form>
			)}
		</section>
	);
}
