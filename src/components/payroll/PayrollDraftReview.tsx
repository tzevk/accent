'use client';

import { useState } from 'react';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatCurrency, formatMonth, formatNumber } from '@/lib/format';
import { additionalSalaryComponentLabel } from '@/lib/payroll-corrections';
import type { PayrollReadiness } from './PayrollCompleteness';

/**
 * Draft Payroll Slip review (#493).
 *
 * Opens from the Payroll Run journey: the reviewer sees the Pay Basis, Payable
 * Hours, recorded Timesheet work, the priced lines and totals, and can make one
 * deliberate correction — edit a stored earning/deduction line, or recalculate
 * the draft from the current agreement and submitted Timesheet. Both require a
 * reason and are audited by the server. A stale draft names the source change
 * that moved and refuses line edits until it is recalculated.
 */

interface DraftLine {
	key: string;
	kind: 'earning' | 'deduction';
	label: string;
	amount: number;
}

interface DraftStaleReason {
	code: string;
	label: string;
	detail?: string;
}

interface RecordedEntry {
	date?: string;
	hours?: number;
}

interface RecordedAssignment {
	project_code?: string | null;
	project_name?: string | null;
	activity_name?: string | null;
	entries?: RecordedEntry[];
}

interface RecordedWork {
	submission_id: number;
	version: number | null;
	status: string | null;
	payable_hours: string | null;
	submitted_at: string | null;
	evidence?: {
		entries?: RecordedEntry[];
		assignments?: RecordedAssignment[];
	};
}

interface AdditionalSalaryLine {
	id: number;
	employee_name?: string | null;
	source_month: string;
	component: string;
	component_kind: 'earning' | 'deduction';
	amount: string | number;
	status?: string;
}

interface DraftDetail {
	slip: {
		id: number;
		month: string;
		employee_id: number;
		employee_name?: string | null;
		employee_code?: string | null;
		department?: string | null;
	};
	pay_basis: 'monthly' | 'hourly' | null;
	payable_hours: string | number | null;
	recorded_work: RecordedWork | null;
	provenance: {
		salary?: {
			agreement_id?: number | null;
			effective_from?: string | null;
		} | null;
		proration?: {
			month_working_days?: string;
			employment_working_days?: string;
			unpaid_leave_days?: string;
			paid_working_days?: string;
		} | null;
	} | null;
	lines: DraftLine[];
	additional_salaries?: AdditionalSalaryLine[];
	totals: {
		total_earnings: number;
		total_deductions: number;
		net_pay: number;
		total_employer_contributions: number;
		employer_cost: number;
	};
	run?: { status?: string } | null;
	draft: boolean;
	editable: boolean;
	can_recalculate: boolean;
	stale: boolean;
	stale_reasons: DraftStaleReason[];
}

interface DraftResponse {
	success: boolean;
	data: DraftDetail;
	message?: string;
}

interface DraftReviewProps {
	month: string;
	readiness: PayrollReadiness | null;
	onChanged: () => void;
}

const PAY_BASIS_LABEL = {
	monthly: 'Monthly salary',
	hourly: 'Hourly wage',
} as const;

const linesOf = (detail: DraftDetail | null, kind: DraftLine['kind']) =>
	(detail?.lines ?? []).filter((line) => line.kind === kind);

const entryHours = (entries: RecordedEntry[] | undefined) =>
	(entries ?? []).reduce(
		(total, entry) => total + (Number(entry.hours) || 0),
		0
	);

export default function PayrollDraftReview({
	month,
	readiness,
	onChanged,
}: DraftReviewProps) {
	const people = (readiness?.people ?? []).filter(
		(person) =>
			readiness?.basis === 'live' &&
			person.has_slip &&
			person.slip_id &&
			!person.submitted_at &&
			person.slip_payment_status !== 'paid'
	);
	const [openSlipId, setOpenSlipId] = useState<number | null>(null);
	const [detail, setDetail] = useState<DraftDetail | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState('');
	const [error, setError] = useState('');
	const [notice, setNotice] = useState('');
	const [component, setComponent] = useState('basic');
	const [amount, setAmount] = useState('');
	const [reason, setReason] = useState('');
	const [recalcReason, setRecalcReason] = useState('');
	const [saving, setSaving] = useState(false);

	if (people.length === 0) return null;

	const staleCount = people.filter((person) => person.stale).length;

	const openReview = async (slipId: number) => {
		setOpenSlipId(slipId);
		setDetail(null);
		setLoadError('');
		setError('');
		setNotice('');
		setReason('');
		setAmount('');
		setRecalcReason('');
		setLoading(true);
		try {
			const data = await apiGet<DraftResponse>('/api/payroll/slips/draft', {
				id: slipId,
			});
			setDetail(data.data);
			const firstLine = data.data?.lines?.[0];
			if (firstLine) setComponent(firstLine.key);
		} catch (loadFailure) {
			setLoadError(
				loadFailure instanceof Error
					? loadFailure.message
					: 'Failed to load the draft Payroll Slip'
			);
		} finally {
			setLoading(false);
		}
	};

	const closeReview = () => {
		setOpenSlipId(null);
		setDetail(null);
		setError('');
		setNotice('');
	};

	const submit = async (action: 'edit' | 'recalculate') => {
		if (!openSlipId) return;
		setSaving(true);
		setError('');
		setNotice('');
		try {
			const body =
				action === 'edit'
					? {
							id: openSlipId,
							action,
							component,
							amount,
							reason,
						}
					: {
							id: openSlipId,
							action,
							reason: recalcReason,
						};
			const data = await apiPost<DraftResponse>(
				'/api/payroll/slips/draft',
				body
			);
			setNotice(data.message || 'Draft updated');
			if (action === 'edit') {
				setReason('');
				setAmount('');
			} else {
				setRecalcReason('');
			}
			const refreshed = await apiGet<DraftResponse>(
				'/api/payroll/slips/draft',
				{ id: openSlipId }
			);
			setDetail(refreshed.data);
			onChanged();
		} catch (saveFailure) {
			setError(
				saveFailure instanceof Error
					? saveFailure.message
					: 'Failed to update the draft Payroll Slip'
			);
		} finally {
			setSaving(false);
		}
	};

	const basis = detail?.pay_basis ?? null;
	const proration = detail?.provenance?.proration ?? null;
	const assignments = detail?.recorded_work?.evidence?.assignments ?? [];
	const adjustmentLines = detail?.additional_salaries ?? [];
	const adjustmentsOf = (kind: AdditionalSalaryLine['component_kind']) =>
		adjustmentLines.filter((line) => line.component_kind === kind);

	return (
		<section
			aria-labelledby="payroll-draft-review-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2
					id="payroll-draft-review-heading"
					className="text-sm font-semibold text-gray-900"
				>
					Draft review
				</h2>
				<p className="text-xs text-gray-600">
					{formatNumber(people.length)} draft
					{people.length === 1 ? '' : 's'} for {month.slice(0, 7)}
					{staleCount > 0 ? (
						<span className="ml-2 font-medium text-amber-800">
							{formatNumber(staleCount)} stale — recalculate before editing
						</span>
					) : null}
				</p>
			</div>
			<ul
				aria-label="Draft Payroll Slips"
				className="mt-3 divide-y divide-gray-100"
			>
				{people.map((person) => (
					<li
						key={person.slip_id}
						className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
					>
						<span className="text-sm font-medium text-gray-900">
							{person.name}
						</span>
						<span className="text-xs text-gray-500">
							{person.employee_code}
						</span>
						{person.pay_basis && (
							<span className="text-xs text-gray-600">
								{PAY_BASIS_LABEL[person.pay_basis]}
							</span>
						)}
						{person.stale && (
							<span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
								Stale
							</span>
						)}
						<span className="text-xs text-gray-600">
							{(person.stale_reasons ?? [])
								.map((staleReason) => staleReason.label)
								.join('; ')}
						</span>
						<button
							type="button"
							onClick={() => openReview(person.slip_id as number)}
							className="ml-auto rounded-lg border border-gray-300 px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
						>
							Review draft
						</button>
					</li>
				))}
			</ul>

			{openSlipId !== null && (
				<div
					role="dialog"
					aria-modal="true"
					aria-labelledby="payroll-draft-dialog-heading"
					className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4"
				>
					<div className="mt-8 w-full max-w-4xl rounded-xl bg-white p-5 shadow-xl">
						<div className="flex items-start justify-between gap-4">
							<div>
								<h3
									id="payroll-draft-dialog-heading"
									className="text-base font-semibold text-gray-900"
								>
									{detail?.slip.employee_name || 'Draft Payroll Slip'}
								</h3>
								<p className="text-xs text-gray-600">
									{detail?.slip.employee_code || ''}{' '}
									{detail?.slip.month
										? `· ${detail.slip.month.slice(0, 7)}`
										: ''}
								</p>
							</div>
							<button
								type="button"
								onClick={closeReview}
								className="rounded-lg border border-gray-300 px-3 py-1 text-sm text-gray-700 hover:bg-gray-50"
							>
								Close
							</button>
						</div>

						{loading && (
							<p className="mt-4 text-sm text-gray-600">Loading draft…</p>
						)}
						{loadError && (
							<p role="alert" className="mt-4 text-sm text-red-700">
								{loadError}
							</p>
						)}

						{detail && (
							<>
								{detail.stale && (
									<div
										role="status"
										className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
									>
										<p className="font-medium">
											This draft is stale. Recalculate it from current sources
											before editing a line.
										</p>
										<ul className="mt-1 list-disc space-y-0.5 pl-5">
											{detail.stale_reasons.map((staleReason) => (
												<li key={staleReason.code}>
													{staleReason.label}
													{staleReason.detail ? ` — ${staleReason.detail}` : ''}
												</li>
											))}
										</ul>
									</div>
								)}
								{!detail.draft && (
									<p className="mt-4 text-sm text-gray-700">
										This Payroll Slip is no longer a draft. Its recorded figures
										are the snapshot and cannot be edited here.
									</p>
								)}

								<div className="mt-4 grid gap-4 md:grid-cols-2">
									<div className="rounded-lg border border-gray-200 p-3">
										<h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
											Pay basis
										</h4>
										<p className="mt-1 text-sm text-gray-900">
											{basis
												? PAY_BASIS_LABEL[basis]
												: 'Legacy CTC × Logged Hours'}
										</p>
										{basis === 'hourly' && (
											<p className="text-sm text-gray-700">
												Payable Hours:{' '}
												{detail.payable_hours === null
													? '—'
													: detail.payable_hours}
											</p>
										)}
										{basis === 'monthly' && proration && (
											<p className="text-sm text-gray-700">
												Paid working days {proration.paid_working_days ?? '—'}{' '}
												of {proration.month_working_days ?? '—'}
												{Number(proration.unpaid_leave_days) > 0
													? ` · ${proration.unpaid_leave_days} unpaid leave`
													: ''}
											</p>
										)}
										{detail.provenance?.salary?.agreement_id != null && (
											<p className="mt-1 text-xs text-gray-500">
												Agreement #{detail.provenance.salary.agreement_id}
												{detail.provenance.salary.effective_from
													? ` · effective ${detail.provenance.salary.effective_from}`
													: ''}
											</p>
										)}
									</div>

									<div className="rounded-lg border border-gray-200 p-3">
										<h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
											Recorded work
										</h4>
										{detail.recorded_work ? (
											<>
												<p className="mt-1 text-sm text-gray-700">
													Timesheet version{' '}
													{detail.recorded_work.version ?? '—'} (
													{detail.recorded_work.status || 'unknown'}) ·{' '}
													{detail.recorded_work.payable_hours ?? '—'} Payable
													Hours
												</p>
												{assignments.length > 0 ? (
													<ul className="mt-2 space-y-1 text-xs text-gray-700">
														{assignments.map((assignment, index) => (
															<li key={`${assignment.project_code}-${index}`}>
																{assignment.project_code || 'No project'} ·{' '}
																{assignment.project_name || '—'} ·{' '}
																{assignment.activity_name || 'Activity'} ·{' '}
																{formatNumber(entryHours(assignment.entries))} h
															</li>
														))}
													</ul>
												) : (
													<p className="mt-1 text-xs text-gray-500">
														No project assignment lines were recorded.
													</p>
												)}
											</>
										) : (
											<p className="mt-1 text-sm text-gray-600">
												No submitted Timesheet priced this draft.
											</p>
										)}
									</div>
								</div>

								<div className="mt-4 grid gap-4 md:grid-cols-2">
									<div>
										<h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
											Earnings
										</h4>
										<ul className="mt-1 divide-y divide-gray-100 text-sm">
											{adjustmentsOf('earning').map((line) => (
												<li
													key={`adjustment-${line.id}`}
													className="flex justify-between gap-3 py-1"
												>
													<span className="text-gray-700">
														{additionalSalaryComponentLabel(line.component)} ·{' '}
														{formatMonth(line.source_month)} ·{' '}
														{line.employee_name || 'Original Employee'}
													</span>
													<span className="text-gray-900">
														{formatCurrency(line.amount)}
													</span>
												</li>
											))}
											{linesOf(detail, 'earning').map((line) => (
												<li
													key={line.key}
													className="flex justify-between gap-3 py-1"
												>
													<span className="text-gray-700">{line.label}</span>
													<span className="text-gray-900">
														{formatCurrency(line.amount)}
													</span>
												</li>
											))}
											<li className="flex justify-between gap-3 py-1 font-semibold">
												<span>Total earnings</span>
												<span>
													{formatCurrency(detail.totals.total_earnings)}
												</span>
											</li>
										</ul>
									</div>
									<div>
										<h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
											Deductions
										</h4>
										<ul className="mt-1 divide-y divide-gray-100 text-sm">
											{adjustmentsOf('deduction').map((line) => (
												<li
													key={`adjustment-${line.id}`}
													className="flex justify-between gap-3 py-1"
												>
													<span className="text-gray-700">
														{additionalSalaryComponentLabel(line.component)} ·{' '}
														{formatMonth(line.source_month)} ·{' '}
														{line.employee_name || 'Original Employee'}
													</span>
													<span className="text-gray-900">
														{formatCurrency(line.amount)}
													</span>
												</li>
											))}
											{linesOf(detail, 'deduction').map((line) => (
												<li
													key={line.key}
													className="flex justify-between gap-3 py-1"
												>
													<span className="text-gray-700">{line.label}</span>
													<span className="text-gray-900">
														{formatCurrency(line.amount)}
													</span>
												</li>
											))}
											<li className="flex justify-between gap-3 py-1 font-semibold">
												<span>Total deductions</span>
												<span>
													{formatCurrency(detail.totals.total_deductions)}
												</span>
											</li>
										</ul>
									</div>
								</div>
								<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 rounded-lg bg-gray-50 p-3 text-sm">
									<div>
										<dt className="text-xs text-gray-600">Net pay</dt>
										<dd className="font-semibold text-gray-900">
											{formatCurrency(detail.totals.net_pay)}
										</dd>
									</div>
									<div>
										<dt className="text-xs text-gray-600">
											Employer contributions
										</dt>
										<dd className="font-semibold text-gray-900">
											{formatCurrency(
												detail.totals.total_employer_contributions
											)}
										</dd>
									</div>
									<div>
										<dt className="text-xs text-gray-600">Employer cost</dt>
										<dd className="font-semibold text-gray-900">
											{formatCurrency(detail.totals.employer_cost)}
										</dd>
									</div>
								</dl>

								{error && (
									<p role="alert" className="mt-3 text-sm text-red-700">
										{error}
									</p>
								)}
								{notice && (
									<p role="status" className="mt-3 text-sm text-green-700">
										{notice}
									</p>
								)}

								{detail.draft && (
									<div className="mt-4 grid gap-4 md:grid-cols-2">
										<form
											onSubmit={(event) => {
												event.preventDefault();
												void submit('edit');
											}}
											className="rounded-lg border border-gray-200 p-3"
										>
											<h4 className="text-sm font-semibold text-gray-900">
												Edit one line
											</h4>
											<label className="mt-2 block text-xs text-gray-600">
												Component
												<select
													value={component}
													onChange={(event) => setComponent(event.target.value)}
													className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
												>
													<optgroup label="Earnings">
														{linesOf(detail, 'earning').map((line) => (
															<option key={line.key} value={line.key}>
																{line.label}
															</option>
														))}
													</optgroup>
													<optgroup label="Deductions">
														{linesOf(detail, 'deduction').map((line) => (
															<option key={line.key} value={line.key}>
																{line.label}
															</option>
														))}
													</optgroup>
												</select>
											</label>
											<label className="mt-2 block text-xs text-gray-600">
												New amount
												<input
													value={amount}
													onChange={(event) => setAmount(event.target.value)}
													inputMode="decimal"
													placeholder="0.00"
													className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
												/>
											</label>
											<label className="mt-2 block text-xs text-gray-600">
												Reason
												<textarea
													value={reason}
													onChange={(event) => setReason(event.target.value)}
													rows={2}
													className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
												/>
											</label>
											<button
												type="submit"
												disabled={
													saving || !detail.editable || reason.trim() === ''
												}
												className="mt-2 rounded-lg bg-[#64126D] px-3 py-1.5 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
											>
												{saving ? 'Saving…' : 'Save line edit'}
											</button>
											{!detail.editable && (
												<p className="mt-1 text-xs text-amber-800">
													Recalculate this stale draft before editing a line.
												</p>
											)}
										</form>

										<form
											onSubmit={(event) => {
												event.preventDefault();
												void submit('recalculate');
											}}
											className="rounded-lg border border-gray-200 p-3"
										>
											<h4 className="text-sm font-semibold text-gray-900">
												Recalculate from current sources
											</h4>
											<p className="mt-1 text-xs text-gray-600">
												Re-derives the draft from the current agreed terms and
												submitted Timesheet. The Timesheet, attendance, and
												Salary Profile are not changed.
											</p>
											<label className="mt-2 block text-xs text-gray-600">
												Reason
												<textarea
													value={recalcReason}
													onChange={(event) =>
														setRecalcReason(event.target.value)
													}
													rows={2}
													className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
												/>
											</label>
											<button
												type="submit"
												disabled={
													saving ||
													!detail.can_recalculate ||
													recalcReason.trim() === ''
												}
												className="mt-2 rounded-lg border border-[#64126D] px-3 py-1.5 text-xs font-medium text-[#64126D] disabled:cursor-not-allowed disabled:opacity-50"
											>
												{saving ? 'Recalculating…' : 'Recalculate draft'}
											</button>
										</form>
									</div>
								)}
							</>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
