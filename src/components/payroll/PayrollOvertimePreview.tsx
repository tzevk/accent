/**
 * PayrollOvertimePreview — the daily overtime and hourly earnings preview
 * for one employee in the selected month (issues #507/#509), rendered
 * from `GET /api/payroll/overtime-preview`.
 *
 * The first 480 minutes (8 hours) of each Timesheet day are regular time.
 * Every minute past 480 is eligible overtime. Monthly overtime follows the
 * client salary sheet: `2 × (Basic + DA) ÷ (days in month × 8)` per hour,
 * rounded half-up to whole rupees for the month. Hourly agreements pay
 * overtime at the explicit Hourly wage. Days never combine. Unreviewed
 * attendance fallback and missing time stay flagged for HR review
 * (candidate amounts are labelled unreviewed), a confirmed zero prices at
 * zero, and missing terms are named instead of guessed.
 *
 * This is a read-only preview. It never writes a Payroll Slip and never
 * reprices a recorded one.
 */

'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '@/lib/api-client';
import { formatCurrency } from '@/lib/format';
import type {
	PayrollOvertimePreviewDay,
	PayrollOvertimePreview as PayrollOvertimePreviewData,
} from '@/server/payroll-time/overtime';

export interface PayrollOvertimePreviewMember {
	employee_id: number;
	employee_code?: string;
	name: string;
}

export interface PayrollOvertimePreviewProps {
	/** YYYY-MM or YYYY-MM-01 for the month being previewed. */
	month: string;
	monthLabel?: string;
	members: readonly PayrollOvertimePreviewMember[];
	initialEmployeeId?: number | null;
}

const SOURCE_LABELS: Record<string, string> = {
	project: 'Logged Hours',
	attendance_fallback: 'Attendance fallback',
	confirmed_zero: 'Confirmed zero',
	attendance_zero: 'Attendance zero',
	non_working: 'Non-working day',
	missing: 'Missing time',
	outside_employment: 'Outside employment',
};

function formatMinutes(minutes: number | null): string {
	if (minutes === null) return '—';
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return `${hours}h ${String(rest).padStart(2, '0')}m`;
}

function sourceLabel(day: PayrollOvertimePreviewDay): string {
	const label = SOURCE_LABELS[day.source] ?? day.source;
	return day.needs_review ? `${label} — needs review` : label;
}

function payBasisLabel(preview: PayrollOvertimePreviewData): string {
	if (preview.pay_basis === 'monthly') return 'Monthly agreement';
	if (preview.pay_basis === 'hourly') return 'Hourly agreement';
	return 'Pay Basis not recorded';
}

function uniqueBlockers(
	blockers: PayrollOvertimePreviewData['blockers']
): PayrollOvertimePreviewData['blockers'] {
	const seen = new Set<string>();
	return blockers.filter((blocker) => {
		const key = `${blocker.code}|${blocker.date ?? ''}|${blocker.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function PayrollOvertimePreview({
	month,
	monthLabel,
	members,
	initialEmployeeId,
}: PayrollOvertimePreviewProps) {
	const monthSlug = month.slice(0, 7);
	const [employeeId, setEmployeeId] = useState<number | null>(
		initialEmployeeId ?? members[0]?.employee_id ?? null
	);
	const [preview, setPreview] = useState<PayrollOvertimePreviewData | null>(
		null
	);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');

	// Keep a valid selection when the roster for the month changes around us
	// (the readiness read may land after this component first renders).
	useEffect(() => {
		if (employeeId === null) {
			if (members.length > 0) setEmployeeId(members[0].employee_id);
			return;
		}
		if (!members.some((member) => member.employee_id === employeeId)) {
			setEmployeeId(members[0]?.employee_id ?? null);
		}
	}, [employeeId, members]);

	useEffect(() => {
		if (employeeId === null) {
			setPreview(null);
			return;
		}
		let cancelled = false;
		setLoading(true);
		setError('');
		apiGet<{ success: boolean; data?: PayrollOvertimePreviewData }>(
			'/api/payroll/overtime-preview',
			{ employee_id: employeeId, month: monthSlug }
		)
			.then((response) => {
				if (cancelled) return;
				if (!response.success || !response.data) {
					throw new Error('Overtime preview could not be loaded');
				}
				setPreview(response.data);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setPreview(null);
				setError(
					err instanceof Error
						? err.message
						: 'Overtime preview could not be loaded'
				);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [employeeId, monthSlug]);

	const hourlyWage =
		preview?.pay_basis === 'hourly'
			? (preview.pay_terms.hourly_wage ?? null)
			: null;
	const monthlyEarnings =
		preview?.pay_basis === 'monthly'
			? (preview.pay_terms.monthly_earnings ?? null)
			: null;
	const basicPlusDa = preview?.basic_plus_da ?? null;
	const overtimeHourlyRate = preview?.overtime_hourly_rate ?? null;

	return (
		<section
			aria-labelledby="payroll-overtime-preview-heading"
			className="border-t border-border py-5"
		>
			<h3
				id="payroll-overtime-preview-heading"
				className="scroll-mt-20 text-sm font-semibold text-foreground"
			>
				Overtime pay{monthLabel ? ` — ${monthLabel}` : ''}
			</h3>
			<p className="mt-1 text-xs text-muted-foreground">
				Every hour beyond 8 hours in a day is payable overtime. Monthly OT = 2 ×
				(Basic + DA) ÷ (days in month × 8) × OT hours, rounded to whole rupees.
				Hourly staff use their hourly wage.
			</p>

			{members.length === 0 ? (
				<p className="mt-3 text-sm text-muted-foreground">
					No overtime to preview.
				</p>
			) : (
				<>
					<div className="mt-3">
						<label
							htmlFor="payroll-overtime-preview-employee"
							className="text-sm text-muted-foreground"
						>
							Employee
						</label>
						<select
							id="payroll-overtime-preview-employee"
							aria-label="Employee for overtime preview"
							className="mt-1 block max-w-full rounded-md border border-input px-2 py-1.5 text-sm text-foreground"
							value={employeeId ?? ''}
							onChange={(event) =>
								setEmployeeId(Number(event.target.value) || null)
							}
						>
							{members.map((member) => (
								<option key={member.employee_id} value={member.employee_id}>
									{member.name}
									{member.employee_code ? ` (${member.employee_code})` : ''}
								</option>
							))}
						</select>
					</div>

					{loading && (
						<p role="status" className="mt-3 text-sm text-muted-foreground">
							Loading overtime preview…
						</p>
					)}
					{error && (
						<p
							role="alert"
							className="mt-3 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900"
						>
							{error}
						</p>
					)}

					{!loading && !error && preview && (
						<>
							<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-3 text-sm">
								<div>
									<dt className="text-muted-foreground">Pay basis</dt>
									<dd className="font-semibold text-foreground">
										{payBasisLabel(preview)}
									</dd>
								</div>
								{preview.pay_basis === 'hourly' && (
									<div>
										<dt className="text-muted-foreground">Hourly wage</dt>
										<dd className="font-semibold text-foreground">
											{hourlyWage !== null
												? `${formatCurrency(hourlyWage)}/hour`
												: 'Missing'}
										</dd>
									</div>
								)}
								{preview.pay_basis === 'monthly' && (
									<div>
										<dt className="text-muted-foreground">
											Agreed monthly salary
										</dt>
										<dd className="font-semibold text-foreground">
											{monthlyEarnings !== null
												? formatCurrency(monthlyEarnings)
												: 'Missing'}
										</dd>
									</div>
								)}
								{preview.pay_basis === 'monthly' && (
									<div>
										<dt className="text-muted-foreground">Basic + DA</dt>
										<dd className="font-semibold text-foreground">
											{basicPlusDa !== null
												? formatCurrency(basicPlusDa)
												: 'Missing'}
										</dd>
									</div>
								)}
								{preview.pay_basis === 'monthly' && (
									<div>
										<dt className="text-muted-foreground">
											Overtime hourly rate
										</dt>
										<dd className="font-semibold text-foreground">
											{overtimeHourlyRate !== null
												? `${formatCurrency(overtimeHourlyRate)}/hour`
												: 'Unavailable: Basic + DA missing'}
										</dd>
									</div>
								)}
								<div>
									<dt className="text-muted-foreground">Recorded time</dt>
									<dd className="font-semibold text-foreground">
										{formatMinutes(preview.totals.known_minutes)}
									</dd>
								</div>
								<div>
									<dt className="text-muted-foreground">Regular time</dt>
									<dd className="font-semibold text-foreground">
										{formatMinutes(preview.totals.regular_minutes)}
									</dd>
								</div>
								<div>
									<dt className="text-muted-foreground">Eligible overtime</dt>
									<dd className="font-semibold text-foreground">
										{formatMinutes(preview.totals.overtime_minutes)}
									</dd>
								</div>
								<div>
									<dt className="text-muted-foreground">Paid time</dt>
									<dd className="font-semibold text-foreground">
										{preview.totals.payable_hours === null
											? '—'
											: formatMinutes(
													Math.round(preview.totals.payable_hours * 60)
												)}
									</dd>
								</div>
								{preview.pay_basis === 'hourly' && (
									<div>
										<dt className="text-muted-foreground">Regular pay</dt>
										<dd className="font-semibold text-foreground">
											{preview.totals.regular_amount !== null
												? formatCurrency(preview.totals.regular_amount)
												: 'Not priced'}
										</dd>
									</div>
								)}
								<div>
									<dt className="text-muted-foreground">Overtime pay</dt>
									<dd className="font-semibold text-foreground">
										{preview.totals.overtime_amount !== null
											? formatCurrency(preview.totals.overtime_amount)
											: 'Not priced'}
									</dd>
								</div>
								{preview.pay_basis === 'hourly' && (
									<div>
										<dt className="text-muted-foreground">Total hourly pay</dt>
										<dd className="font-semibold text-foreground">
											{preview.totals.total_amount !== null &&
											preview.totals.total_amount !== undefined
												? formatCurrency(preview.totals.total_amount)
												: 'Not priced'}
										</dd>
									</div>
								)}
							</dl>

							{preview.blockers.length > 0 && (
								<div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3">
									<h4 className="text-sm font-semibold text-amber-900">
										Blockers
									</h4>
									<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-amber-900">
										{uniqueBlockers(preview.blockers).map((blocker, index) => (
											<li
												key={`${blocker.code}-${blocker.date ?? 'month'}-${index}`}
											>
												{blocker.message}
												{blocker.action && (
													<span className="block text-amber-800">
														{blocker.action}
													</span>
												)}
											</li>
										))}
									</ul>
								</div>
							)}

							{preview.days.length > 0 && (
								<div className="mt-3 overflow-x-auto">
									<table className="w-full text-sm">
										<thead className="border-b border-border text-left text-muted-foreground">
											<tr>
												<th className="px-2 py-2 font-medium">Date</th>
												<th className="px-2 py-2 font-medium">Time source</th>
												<th className="px-2 py-2 font-medium">Recorded time</th>
												<th className="px-2 py-2 font-medium">Regular time</th>
												<th className="px-2 py-2 font-medium">
													Eligible overtime
												</th>
												{preview.pay_basis === 'hourly' && (
													<th className="px-2 py-2 font-medium">Regular pay</th>
												)}
												<th className="px-2 py-2 font-medium">Overtime pay</th>
											</tr>
										</thead>
										<tbody>
											{preview.days.map((day) => (
												<tr
													key={day.date}
													className="border-b border-gray-100 align-top"
												>
													<td className="px-2 py-2 text-gray-800">
														{day.date}
													</td>
													<td className="px-2 py-2 text-gray-800">
														{sourceLabel(day)}
													</td>
													<td className="px-2 py-2 text-gray-800">
														{formatMinutes(
															day.minutes ?? day.candidate_minutes
														)}
													</td>
													<td className="px-2 py-2 text-gray-800">
														{formatMinutes(
															day.regular_minutes ??
																day.candidate_regular_minutes
														)}
													</td>
													<td className="px-2 py-2 text-gray-800">
														{formatMinutes(
															day.overtime_minutes ??
																day.candidate_overtime_minutes
														)}
													</td>
													{preview.pay_basis === 'hourly' && (
														<td className="px-2 py-2 text-gray-800">
															{day.regular_amount !== null &&
															day.regular_amount !== undefined
																? formatCurrency(day.regular_amount)
																: day.candidate_regular_amount != null
																	? `${formatCurrency(day.candidate_regular_amount)} (unreviewed)`
																	: day.regular_minutes !== null &&
																		  day.regular_minutes > 0
																		? 'Not priced'
																		: '—'}
														</td>
													)}
													<td className="px-2 py-2 text-gray-800">
														{day.overtime_amount !== null
															? formatCurrency(day.overtime_amount)
															: day.candidate_overtime_amount !== null
																? `${formatCurrency(day.candidate_overtime_amount)} (unreviewed)`
																: day.overtime_minutes !== null &&
																	  day.overtime_minutes > 0
																	? 'Not priced'
																	: '—'}
													</td>
												</tr>
											))}
										</tbody>
									</table>
								</div>
							)}
						</>
					)}
				</>
			)}
		</section>
	);
}
