/**
 * MonthlyPayrollPreview — HR explanation of monthly earnings for one
 * employee and month (issue #508), rendered beside the Payroll Run Roster
 * on the admin payroll page.
 *
 * The numbers come from `GET /api/payroll/monthly-preview`
 * (`src/server/payroll-monthly`): payable calendar days from the salary
 * sheet's `Days Paid / Total Days` rule, attendance and leave inside the
 * employment window, and the dated profile's explicit earning components
 * prorated by that paid-day share. This component only lays those facts
 * out — it never recalculates pay, prices overtime (shown separately,
 * #509), or writes a Payroll Slip.
 *
 * Office Contract monthly (#518) is the calendar exception: when the
 * payload carries `coverage.basis === 'calendar_days'`, amounts are
 * explained by covered calendar days over days in the month instead of
 * payable days over working days, and the attendance tiles are replaced
 * by coverage tiles — office Contract attendance is not even loaded.
 *
 * The employee picker lists the whole-month roster members the page
 * already loaded; picking one fetches that employee's preview, so the
 * slips table's stream toggle cannot hide another employee's blocker.
 */

'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@/lib/api-client';
import { formatCurrency } from '@/lib/format';
import type { MonthlyPayrollPreviewWithCoverage as MonthlyPreviewData } from '@/server/payroll-monthly';

export interface MonthlyPreviewMemberOption {
	employee_id: number;
	employee_code?: string;
	name: string;
}

export interface MonthlyPayrollPreviewProps {
	/** Payroll month as YYYY-MM-01 or YYYY-MM. */
	month: string;
	members?: readonly MonthlyPreviewMemberOption[];
}

function dayText(value: number | null): string {
	return value === null ? 'Not available' : String(value);
}

function hoursText(minutes: number): string {
	const hours = Math.round((minutes / 60) * 10) / 10;
	return `${hours} hours`;
}

export function MonthlyPayrollPreview({
	month,
	members = [],
}: MonthlyPayrollPreviewProps) {
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const selected =
		members.find((member) => member.employee_id === selectedId) ??
		members[0] ??
		null;

	const previewQuery = useQuery({
		queryKey: ['payroll', 'monthly-preview', month, selected?.employee_id],
		enabled: selected !== null,
		queryFn: async (): Promise<MonthlyPreviewData> => {
			const data = await apiGet<{
				success: boolean;
				data?: MonthlyPreviewData;
			}>('/api/payroll/monthly-preview', {
				employee_id: selected!.employee_id,
				month,
			});
			if (!data.success || !data.data) {
				throw new Error('Monthly preview failed to load');
			}
			return data.data;
		},
	});

	const preview = previewQuery.data ?? null;
	const coverage = preview?.coverage ?? null;

	return (
		<section
			aria-labelledby="monthly-payroll-preview-heading"
			className="border-t border-border py-5"
		>
			<div className="flex flex-wrap items-end justify-between gap-3">
				<h2
					id="monthly-payroll-preview-heading"
					className="text-base font-semibold text-foreground"
				>
					Salary before overtime and deductions
				</h2>
				{members.length > 0 ? (
					<div className="min-w-0 max-w-full sm:min-w-52">
						<label
							htmlFor="monthly-preview-employee"
							className="mb-1 block text-xs font-medium text-muted-foreground"
						>
							Employee
						</label>
						<select
							id="monthly-preview-employee"
							value={selected?.employee_id ?? ''}
							onChange={(event) => setSelectedId(Number(event.target.value))}
							className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{members.map((member) => (
								<option key={member.employee_id} value={member.employee_id}>
									{member.name}
									{member.employee_code ? ` (${member.employee_code})` : ''}
								</option>
							))}
						</select>
					</div>
				) : null}
			</div>

			{members.length === 0 ? (
				<p className="mt-4 text-sm text-muted-foreground">
					No employees in this month&apos;s roster to preview.
				</p>
			) : previewQuery.isPending ? (
				<p className="mt-4 text-sm text-muted-foreground">Loading preview…</p>
			) : previewQuery.error ? (
				<p role="alert" className="mt-4 text-sm text-destructive">
					{previewQuery.error.message || 'Monthly preview failed to load'}
				</p>
			) : preview ? (
				<>
					{preview.blockers.length > 0 ? (
						<div
							role="alert"
							className="mt-4 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2"
						>
							<p className="text-sm font-medium text-destructive">
								This preview is blocked and no amount is priced yet.
							</p>
							<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-foreground">
								{preview.blockers.map((blocker) => (
									<li key={`${blocker.code}-${blocker.message}`}>
										<span className="font-medium">{blocker.message}</span>{' '}
										<span className="text-muted-foreground">
											{blocker.action}
										</span>
									</li>
								))}
							</ul>
						</div>
					) : null}

					<dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
						{(coverage !== null
							? [
									['Calendar days in month', String(coverage.days_in_month)],
									['Covered calendar days', String(coverage.covered_days)],
									[
										'Coverage window',
										coverage.cover_start !== null && coverage.cover_end !== null
											? `${coverage.cover_start} to ${coverage.cover_end}`
											: 'Not covered',
									],
								]
							: [
									['Days in month', String(preview.days_in_month)],
									[
										'Paid days (calendar)',
										dayText(preview.calendar_payable_days),
									],
									['Working days', String(preview.total_working_days)],
									['Payable working days', dayText(preview.payable_days)],
									['Paid leave days', String(preview.paid_leave_days)],
									['Unpaid leave days', String(preview.unpaid_leave_days)],
									['Absent days', String(preview.absent_days)],
									['Half days', String(preview.half_days)],
									['Project time', hoursText(preview.project_minutes_known)],
								]
						).map(([label, value]) => (
							<div key={label} className="border-b border-border py-2">
								<dt className="text-xs text-muted-foreground">{label}</dt>
								<dd className="mt-1 text-lg font-bold text-foreground">
									{value}
								</dd>
							</div>
						))}
					</dl>

					<div className="mt-4 overflow-x-auto">
						<table className="w-full text-left text-sm">
							<thead>
								<tr className="border-b border-border text-xs text-muted-foreground">
									<th scope="col" className="py-2 pr-3 font-medium">
										Earning component
									</th>
									<th scope="col" className="py-2 pr-3 font-medium">
										Full month
									</th>
									<th scope="col" className="py-2 pr-3 font-medium">
										This month
									</th>
									<th scope="col" className="py-2 font-medium">
										Calculation
									</th>
								</tr>
							</thead>
							<tbody>
								{preview.components.map((component) => (
									<tr
										key={component.code}
										className="border-b border-border/60"
									>
										<td className="py-2 pr-3 font-medium text-foreground">
											{component.label}
										</td>
										<td className="py-2 pr-3 tabular-nums text-foreground">
											{formatCurrency(component.full_amount)}
										</td>
										<td className="py-2 pr-3 tabular-nums text-foreground">
											{component.prorated_amount === null
												? 'Not priced'
												: formatCurrency(component.prorated_amount)}
										</td>
										<td className="py-2 text-muted-foreground">
											{coverage !== null
												? component.prorated_amount === null
													? 'Not priced'
													: `Full amount × ${coverage.covered_days} calendar days ÷ ${coverage.days_in_month} days in month`
												: !component.depends_on_payment_days
													? 'Fixed amount'
													: component.prorated_amount === null
														? 'Based on paid days'
														: `Full amount × ${preview.calendar_payable_days} paid days ÷ ${preview.days_in_month} days in month`}
										</td>
									</tr>
								))}
							</tbody>
							<tfoot>
								<tr>
									<th
										scope="row"
										className="py-2 pr-3 text-left font-semibold text-foreground"
									>
										Total
									</th>
									<td className="py-2 pr-3 font-semibold tabular-nums text-foreground">
										{formatCurrency(preview.monthly_earnings_full)}
									</td>
									<td className="py-2 pr-3 font-semibold tabular-nums text-foreground">
										{preview.monthly_earnings_prorated === null
											? 'Not priced'
											: formatCurrency(preview.monthly_earnings_prorated)}
									</td>
									<td className="py-2 text-muted-foreground" />
								</tr>
							</tfoot>
						</table>
					</div>

					{coverage !== null ? (
						<p className="mt-3 text-sm text-muted-foreground">
							Overtime is not included in office Contract monthly pay.
						</p>
					) : (
						<p className="mt-3 text-sm text-muted-foreground">
							Overtime:{' '}
							{preview.overtime.minutes === null
								? 'minutes not available'
								: `${preview.overtime.minutes} minutes`}{' '}
							priced separately — not included in the monthly total above.
						</p>
					)}
				</>
			) : null}
		</section>
	);
}
