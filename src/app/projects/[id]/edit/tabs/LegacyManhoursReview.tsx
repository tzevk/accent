'use client';

import { useId, useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatCurrency, formatMonth } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Button } from '@/components/ui/button';
import Modal from '@/components/ui/modal';

/**
 * Legacy Project Manhours adoption review (#523, ADR 0041).
 *
 * This panel is the only surface that adopts preserved legacy manhours rows.
 * It renders below ClientDeploymentsPanel in the Project Manhours tab and
 * only for HR/Finance reviewers the server authorizes (`can_review`); other
 * project staff never see it. Legacy values are read-only evidence copied
 * from the stored rows — this panel never edits them, never infers the
 * unstated work year of annual rows, and never approves imported hours:
 * an open adoption only seeds dated hours/rates awaiting HR confirmation,
 * and a reconciliation-only adoption recreates nothing.
 *
 * The wage keys (`rate_employee`, dated Salary Profile wage) are absent
 * from the payload unless the server authorized payroll read. They render
 * only when the server sent them, `can_view_wage` holds, and the session
 * has not explicitly denied payroll read. The Salary Profile itself is
 * reviewed through a link to its own workspace — no second reader here.
 */

export type LegacyEmployeeMatch = 'matched' | 'ambiguous' | 'unmatched';

export type LegacyDisposition = 'open' | 'reconciliation_only';

export interface LegacyAdoptionRecord {
	disposition: LegacyDisposition;
	month: string;
	evidence_reference: string;
	adopted_by: number;
	adopted_at: string | null;
	deployment_id: number | null;
}

export interface LegacyManhoursRow {
	legacy_row_id: string;
	employee_id: number | null;
	employee_code: string | null;
	employee_name: string | null;
	employee_match: LegacyEmployeeMatch;
	source_month_key: string | null;
	hours: number | null;
	rate_client: number | null;
	/** Legacy wage: absent key unless the server authorized payroll read. */
	rate_employee?: number | null;
	/** Dated Salary Profile wage: absent unless payroll read authorized. */
	salary_profile_hourly_wage?: number | null;
	salary_profile_id?: number | null;
	disposition_hint: LegacyDisposition;
	adoption: LegacyAdoptionRecord | null;
}

export interface LegacyManhoursPayload {
	month: string;
	can_review: boolean;
	can_view_wage: boolean;
	rows: LegacyManhoursRow[];
}

interface LegacyManhoursResponse {
	success: boolean;
	data: LegacyManhoursPayload;
}

interface LegacyAdoptionResult {
	adoption_id: number;
	legacy_row_id: string;
	employee_id: number;
	month: string;
	disposition: LegacyDisposition;
	evidence_reference: string;
	already_adopted: boolean;
	deployment_id: number | null;
	report_id: number | null;
	seeded_hours: boolean;
	seeded_client_rate: boolean;
	adopted_by: number;
	adopted_at: string | null;
}

interface LegacyAdoptionResponse {
	success: boolean;
	data: LegacyAdoptionResult;
}

interface LegacyManhoursReviewProps {
	projectId: string | number;
	/** Listing filter only; defaults to the current work month. Tests pin it. */
	initialMonth?: string;
	/** Canonical employees the reviewer can confirm for ambiguous rows. */
	employeeOptions?: { id: number; label: string }[];
	/**
	 * Session-level `payroll:read`. Wage figures also need the server to
	 * send them with `can_view_wage`; an explicit `false` always hides them,
	 * while omitting the prop leaves the decision to the server payload.
	 */
	canReadPayroll?: boolean;
}

type PostBody = {
	legacy_row_id: string;
	employee_id: number;
	month: string;
	disposition: LegacyDisposition;
	evidence_reference: string;
};

const MONTH_PATTERN = /^\d{4}-\d{2}$/;

const ABBREV_TO_MONTH: Record<string, string> = {
	jan: '01',
	feb: '02',
	mar: '03',
	apr: '04',
	may: '05',
	jun: '06',
	jul: '07',
	aug: '08',
	sep: '09',
	oct: '10',
	nov: '11',
	dec: '12',
};

function currentMonth(): string {
	const now = new Date();
	const month = String(now.getMonth() + 1).padStart(2, '0');
	return `${now.getFullYear()}-${month}`;
}

function monthLabel(monthKey: string): string {
	return MONTH_PATTERN.test(monthKey)
		? formatMonth(`${monthKey}-01`)
		: monthKey;
}

function rowTitle(row: LegacyManhoursRow): string {
	return (
		row.employee_name ||
		row.employee_code ||
		(row.employee_id !== null
			? `Employee ${row.employee_id}`
			: 'Unmatched legacy row')
	);
}

/** Stored source month: a dated `YYYY-MM` entry, or a bare month-of-year. */
function sourceMonthText(row: LegacyManhoursRow): string {
	const key = row.source_month_key;
	if (!key) return 'Unknown source month';
	if (MONTH_PATTERN.test(key)) return monthLabel(key);
	const label = key.charAt(0).toUpperCase() + key.slice(1).toLowerCase();
	return `${label} (year not stored)`;
}

/** Month-of-year (`MM`) the confirmed calendar month must keep, if known. */
function expectedMonthOfYear(row: LegacyManhoursRow): string | null {
	const key = row.source_month_key;
	if (!key) return null;
	if (MONTH_PATTERN.test(key)) return key.slice(5);
	return ABBREV_TO_MONTH[key.trim().toLowerCase()] ?? null;
}

function isDatedSource(row: LegacyManhoursRow): boolean {
	return (
		row.source_month_key !== null && MONTH_PATTERN.test(row.source_month_key)
	);
}

function matchText(row: LegacyManhoursRow): string {
	if (row.employee_match === 'matched') return 'Employee matched';
	if (row.employee_match === 'ambiguous') {
		return 'Ambiguous — confirm the employee';
	}
	return 'No match — confirm the employee';
}

function stateText(row: LegacyManhoursRow): string {
	if (row.adoption !== null) {
		const kind =
			row.adoption.disposition === 'open' ? 'open' : 'reconciliation only';
		return `Adopted ${monthLabel(row.adoption.month)} — ${kind}`;
	}
	if (row.employee_match !== 'matched') return matchText(row);
	if (row.disposition_hint === 'reconciliation_only') {
		return 'Closed month — reconciliation only';
	}
	return 'Ready to review';
}

function hoursText(hours: number | null): string {
	if (hours === null) return 'Missing for this month';
	if (hours === 0) return '0 hours (explicit zero)';
	return `${hours} hours`;
}

function rateText(rate: number | null): string {
	if (rate === null) return 'Missing rate';
	return formatCurrency(rate);
}

function salaryProfileHref(employeeId: number, monthKey: string): string {
	const date = MONTH_PATTERN.test(monthKey) ? `${monthKey}-01` : null;
	return date
		? `/admin/payroll/salary-profiles/${employeeId}?date=${date}`
		: `/admin/payroll/salary-profiles/${employeeId}`;
}

export default function LegacyManhoursReview({
	projectId,
	initialMonth,
	employeeOptions = [],
	canReadPayroll,
}: LegacyManhoursReviewProps) {
	const uid = useId().replace(/:/g, '');
	const queryClient = useQueryClient();
	const [month, setMonth] = useState(() =>
		initialMonth && MONTH_PATTERN.test(initialMonth)
			? initialMonth
			: currentMonth()
	);
	const [reviewRow, setReviewRow] = useState<LegacyManhoursRow | null>(null);
	const [confirmedMonth, setConfirmedMonth] = useState('');
	const [employeeId, setEmployeeId] = useState('');
	const [assignmentConfirmed, setAssignmentConfirmed] = useState(false);
	const [disposition, setDisposition] = useState<LegacyDisposition>('open');
	const [evidence, setEvidence] = useState('');
	const [formError, setFormError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const postUrl = `/api/projects/${encodeURIComponent(String(projectId))}/legacy-manhours-review`;
	const url = `${postUrl}?month=${encodeURIComponent(month)}`;
	const queryKey = ['legacy-manhours-review', String(projectId), month];

	const reviewQuery = useQuery({
		queryKey,
		queryFn: () => apiGet(url) as Promise<LegacyManhoursResponse>,
		enabled: Boolean(projectId) && MONTH_PATTERN.test(month),
	});

	const payload = reviewQuery.data?.data;
	const rows = useMemo(() => payload?.rows ?? [], [payload]);

	const queryError = reviewQuery.error as { status?: number } | null;
	const forbidden = reviewQuery.isError && queryError?.status === 403;

	// Wage figures need every signal: the server sent the keys, it reports
	// `can_view_wage`, and the session has not explicitly denied payroll read.
	const showWage =
		payload?.can_view_wage === true &&
		canReadPayroll !== false &&
		rows.some(
			(row) => 'rate_employee' in row || 'salary_profile_hourly_wage' in row
		);

	const postMutation = useMutation({
		mutationFn: (body: PostBody) =>
			apiPost(postUrl, body) as Promise<LegacyAdoptionResponse>,
		onSuccess: async (result, variables) => {
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: ['legacy-manhours-review', String(projectId)],
				}),
				queryClient.invalidateQueries({
					queryKey: ['client-deployments', String(projectId)],
				}),
				queryClient.invalidateQueries({
					queryKey: ['deputation-billing', String(projectId)],
				}),
			]);
			setReviewRow(null);
			const data = result?.data;
			if (data?.already_adopted) {
				setNotice(
					`Legacy row already adopted for ${monthLabel(data.month)}. No duplicate adoption was created.`
				);
			} else if ((data?.disposition ?? variables.disposition) === 'open') {
				setNotice(
					`Adopted for ${monthLabel(data?.month ?? variables.month)}. Dated hours seeded as unconfirmed — HR confirmation is still required before payroll or billing use. Legacy row unchanged.`
				);
			} else {
				setNotice(
					`Recorded as reconciliation-only for ${monthLabel(data?.month ?? variables.month)}. No hours, rates or payments were recreated.`
				);
			}
		},
		onError: () => {
			setFormError(null);
		},
	});

	const mutationError =
		postMutation.error instanceof Error
			? postMutation.error.message
			: postMutation.isError
				? 'The request could not be completed. Try again.'
				: null;
	const busy = postMutation.isPending;

	function openReview(row: LegacyManhoursRow) {
		setReviewRow(row);
		// The work year is never prefilled: annual legacy rows store only a
		// month-of-year, so the reviewer confirms the calendar month here.
		setConfirmedMonth('');
		setEmployeeId(row.employee_id === null ? '' : String(row.employee_id));
		setAssignmentConfirmed(false);
		setDisposition(
			row.disposition_hint === 'reconciliation_only' || row.hours === null
				? 'reconciliation_only'
				: 'open'
		);
		setEvidence('');
		setFormError(null);
		setNotice(null);
		postMutation.reset();
	}

	function closeReview() {
		if (busy) return;
		setReviewRow(null);
		setFormError(null);
	}

	function changeMonth(nextMonth: string) {
		if (!MONTH_PATTERN.test(nextMonth)) return;
		setMonth(nextMonth);
		setNotice(null);
	}

	// Canonical options for the focused row, keeping its matched employee
	// selectable even when the host supplied no employee list.
	const dialogOptions = useMemo(() => {
		const byId = new Map<number, { id: number; label: string }>();
		for (const option of employeeOptions) {
			if (
				Number.isInteger(option.id) &&
				option.id > 0 &&
				!byId.has(option.id)
			) {
				byId.set(option.id, option);
			}
		}
		if (
			reviewRow?.employee_id !== null &&
			reviewRow?.employee_id !== undefined &&
			!byId.has(reviewRow.employee_id)
		) {
			byId.set(reviewRow.employee_id, {
				id: reviewRow.employee_id,
				label: rowTitle(reviewRow),
			});
		}
		return [...byId.values()].sort((a, b) => a.label.localeCompare(b.label));
	}, [employeeOptions, reviewRow]);

	function submitAdoption(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!reviewRow) return;
		const monthValue = confirmedMonth.trim();
		const expected = expectedMonthOfYear(reviewRow);
		if (!MONTH_PATTERN.test(monthValue)) {
			setFormError('Confirm the explicit calendar work month (YYYY-MM).');
			return;
		}
		if (expected !== null && monthValue.slice(5) !== expected) {
			setFormError(
				`Confirmed month must be ${formatMonth(`${monthValue.slice(0, 4)}-${expected}-01`)} — the legacy row is stored for ${sourceMonthText(reviewRow)}.`
			);
			return;
		}
		const employee = Number(employeeId);
		if (!Number.isInteger(employee) || employee <= 0) {
			setFormError('Confirm the canonical employee for this legacy row.');
			return;
		}
		if (!assignmentConfirmed) {
			setFormError(
				'Confirm that this employee was deployed to this project in the confirmed month.'
			);
			return;
		}
		if (evidence.trim() === '') {
			setFormError('Enter the evidence reference for this adoption.');
			return;
		}
		setFormError(null);
		postMutation.mutate({
			legacy_row_id: reviewRow.legacy_row_id,
			employee_id: employee,
			month: monthValue,
			disposition,
			evidence_reference: evidence.trim(),
		});
	}

	if (forbidden || (payload && !payload.can_review)) {
		return null;
	}

	const headingId = `${uid}-heading`;
	const monthHelpId = `${uid}-month-help`;
	const chosenEmployeeLabel =
		dialogOptions.find((option) => String(option.id) === employeeId)?.label ??
		(reviewRow ? rowTitle(reviewRow) : '');
	const salaryEmployeeId = reviewRow
		? Number(employeeId) > 0
			? Number(employeeId)
			: reviewRow.employee_id
		: null;
	const openBlocked =
		reviewRow !== null &&
		(reviewRow.disposition_hint === 'reconciliation_only' ||
			reviewRow.hours === null);

	return (
		<section
			aria-labelledby={headingId}
			className="mb-4 rounded-lg border border-gray-200 bg-white px-4 py-4 shadow-sm"
		>
			<h3 id={headingId} className="text-sm font-bold text-gray-900">
				Legacy manhours review
			</h3>
			<p className="mt-1 text-xs text-gray-600">
				Preserved legacy rows for HR/Finance review. Values below are copied as
				stored and cannot be edited here; the legacy grid rows stay unchanged.
				Confirm the calendar month, employee and this project assignment row by
				row — the work year of annual rows is not stored and is never inferred.
				Open adoption seeds dated hours for HR confirmation; it does not approve
				them.
			</p>

			<div className="mt-3 flex flex-wrap items-end gap-3">
				<div>
					<label
						htmlFor={`${uid}-month`}
						className="mb-1 block text-xs font-medium text-gray-700"
					>
						Legacy rows for work month
					</label>
					<input
						id={`${uid}-month`}
						type="month"
						value={month}
						aria-describedby={monthHelpId}
						onChange={(event) => changeMonth(event.target.value)}
						className="rounded border border-gray-300 px-2 py-1.5 text-sm"
					/>
					<p id={monthHelpId} className="mt-1 text-[11px] text-gray-500">
						Lists rows stored for this month-of-year. The saved year is
						confirmed in each review.
					</p>
				</div>
			</div>

			{notice && !mutationError && (
				<p
					role="status"
					className="mt-3 rounded border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800"
				>
					{notice}
				</p>
			)}
			{mutationError && !reviewRow && (
				<p
					role="alert"
					className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
				>
					{mutationError}
				</p>
			)}

			{reviewQuery.isPending && (
				<p role="status" className="mt-3 text-xs text-gray-600">
					Loading legacy manhours…
				</p>
			)}
			{reviewQuery.isError && !forbidden && (
				<div
					role="alert"
					className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
				>
					<p>Legacy manhours could not be loaded.</p>
					<Button
						type="button"
						size="sm"
						className="mt-2"
						onClick={() => void reviewQuery.refetch()}
					>
						Try again
					</Button>
				</div>
			)}

			{payload && rows.length === 0 && (
				<p className="mt-3 text-xs text-gray-600">
					No legacy manhours rows stored for{' '}
					<time dateTime={`${month}-01`}>{monthLabel(month)}</time>.
				</p>
			)}

			{payload && rows.length > 0 && (
				<div className="mt-3 overflow-x-auto">
					<table className="w-full border-collapse text-xs">
						<caption className="sr-only">
							Legacy manhours rows for {monthLabel(month)}
						</caption>
						<thead>
							<tr className="bg-purple-50">
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Source month
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Legacy employee
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Legacy hours
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Legacy client rate
								</th>
								{showWage && (
									<th
										scope="col"
										className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
									>
										Legacy wage
									</th>
								)}
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									State
								</th>
								<th
									scope="col"
									className="border-b border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700"
								>
									Action
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={row.legacy_row_id}>
									<td className="border-b border-gray-100 px-2 py-1.5">
										{sourceMonthText(row)}
									</td>
									<td className="border-b border-gray-100 px-2 py-1.5">
										<span>{rowTitle(row)}</span>
										{row.employee_match !== 'matched' && (
											<span className="block text-amber-700">
												{matchText(row)}
											</span>
										)}
									</td>
									<td className="border-b border-gray-100 px-2 py-1.5">
										{row.hours === null ? (
											<span className="font-medium text-amber-700">
												{hoursText(null)}
											</span>
										) : (
											hoursText(row.hours)
										)}
									</td>
									<td className="border-b border-gray-100 px-2 py-1.5">
										{row.rate_client === null ? (
											<span className="font-medium text-amber-700">
												{rateText(null)}
											</span>
										) : (
											rateText(row.rate_client)
										)}
									</td>
									{showWage && (
										<td className="border-b border-gray-100 px-2 py-1.5">
											{row.rate_employee == null ? (
												<span title="Legacy wage unavailable — not zero.">
													Unavailable
												</span>
											) : (
												formatCurrency(row.rate_employee)
											)}
										</td>
									)}
									<td className="border-b border-gray-100 px-2 py-1.5">
										{stateText(row)}
									</td>
									<td className="border-b border-gray-100 px-2 py-1.5">
										{row.adoption !== null ? (
											'Recorded'
										) : (
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busy}
												aria-label={`Review legacy manhours for ${rowTitle(row)}`}
												onClick={() => openReview(row)}
											>
												Review
											</Button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			<Modal
				open={reviewRow !== null}
				onClose={closeReview}
				title={
					reviewRow
						? `Review legacy manhours — ${rowTitle(reviewRow)}`
						: 'Review legacy manhours'
				}
				size="lg"
				dismissible={!busy}
				footer={
					<>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy}
							onClick={closeReview}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							form={`${uid}-adoption-form`}
							size="sm"
							loading={busy}
							disabled={busy}
						>
							Record adoption
						</Button>
					</>
				}
			>
				{reviewRow && (
					<form
						id={`${uid}-adoption-form`}
						onSubmit={submitAdoption}
						noValidate
					>
						<div className="overflow-x-auto">
							<table className="w-full border-collapse text-xs">
								<caption className="sr-only">
									Stored legacy values for {rowTitle(reviewRow)}
								</caption>
								<tbody>
									<tr>
										<th
											scope="row"
											className="border-b border-gray-100 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Source month
										</th>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{sourceMonthText(reviewRow)}
										</td>
									</tr>
									<tr>
										<th
											scope="row"
											className="border-b border-gray-100 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Legacy hours
										</th>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{reviewRow.hours === null ? (
												<span className="font-medium text-amber-700">
													{hoursText(null)}
												</span>
											) : (
												hoursText(reviewRow.hours)
											)}
										</td>
									</tr>
									<tr>
										<th
											scope="row"
											className="border-b border-gray-100 px-2 py-1.5 text-left font-semibold text-gray-700"
										>
											Legacy client rate
										</th>
										<td className="border-b border-gray-100 px-2 py-1.5">
											{reviewRow.rate_client === null ? (
												<span className="font-medium text-amber-700">
													{rateText(null)}
												</span>
											) : (
												rateText(reviewRow.rate_client)
											)}
										</td>
									</tr>
									{showWage && (
										<>
											<tr>
												<th
													scope="row"
													className="border-b border-gray-100 px-2 py-1.5 text-left font-semibold text-gray-700"
												>
													Legacy employee wage
												</th>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{reviewRow.rate_employee == null
														? 'Unavailable'
														: `${formatCurrency(reviewRow.rate_employee)} (review evidence only)`}
												</td>
											</tr>
											<tr>
												<th
													scope="row"
													className="border-b border-gray-100 px-2 py-1.5 text-left font-semibold text-gray-700"
												>
													Dated Salary Profile wage
												</th>
												<td className="border-b border-gray-100 px-2 py-1.5">
													{reviewRow.salary_profile_hourly_wage == null
														? 'Unavailable'
														: formatCurrency(
																reviewRow.salary_profile_hourly_wage
															)}{' '}
													{salaryEmployeeId !== null &&
													Number.isInteger(salaryEmployeeId) &&
													salaryEmployeeId > 0 ? (
														<a
															href={salaryProfileHref(
																salaryEmployeeId,
																MONTH_PATTERN.test(confirmedMonth)
																	? confirmedMonth
																	: month
															)}
															className="font-medium text-[#7F2487] underline hover:text-purple-700"
														>
															Review in Salary Profile
														</a>
													) : (
														<span className="text-gray-500">
															Confirm the employee to review the Salary Profile.
														</span>
													)}
												</td>
											</tr>
										</>
									)}
								</tbody>
							</table>
						</div>
						<p className="mt-2 text-[11px] text-gray-500">
							Stored values are read-only evidence. The employee wage is
							reviewed in the Salary Profile, never saved as a project override
							here.
						</p>

						{(formError || mutationError) && (
							<p
								role="alert"
								className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
							>
								{formError ?? mutationError}
							</p>
						)}

						<div className="mt-4">
							<label
								htmlFor={`${uid}-confirmed-month`}
								className="mb-1 block text-xs font-medium text-gray-700"
							>
								Confirmed work month
							</label>
							<input
								id={`${uid}-confirmed-month`}
								name="month"
								type="month"
								required
								value={confirmedMonth}
								aria-describedby={`${uid}-confirmed-month-help`}
								onChange={(event) => {
									setConfirmedMonth(event.target.value);
									setFormError(null);
								}}
								className="rounded border border-gray-300 px-2 py-1.5 text-sm"
							/>
							<p
								id={`${uid}-confirmed-month-help`}
								className="mt-1 text-[11px] text-gray-500"
							>
								{isDatedSource(reviewRow)
									? `This entry is dated ${sourceMonthText(reviewRow)}; confirm that calendar month.`
									: 'Enter the calendar month this row belongs to. The year is not stored — never infer it from the project start.'}
							</p>
						</div>

						<div className="mt-3">
							<label
								htmlFor={`${uid}-employee`}
								className="mb-1 block text-xs font-medium text-gray-700"
							>
								Employee
							</label>
							<select
								id={`${uid}-employee`}
								name="employee_id"
								required
								disabled={dialogOptions.length === 0}
								value={employeeId}
								aria-describedby={`${uid}-employee-help`}
								onChange={(event) => {
									setEmployeeId(event.target.value);
									setFormError(null);
								}}
								className="w-full max-w-sm rounded border border-gray-300 px-2 py-1.5 text-sm"
							>
								<option value="">
									{dialogOptions.length === 0
										? 'Employee list unavailable'
										: 'Select an employee'}
								</option>
								{dialogOptions.map((option) => (
									<option key={option.id} value={option.id}>
										{option.label}
									</option>
								))}
							</select>
							<p
								id={`${uid}-employee-help`}
								className="mt-1 text-[11px] text-gray-500"
							>
								{matchText(reviewRow)}. The chosen employee is saved to the
								adoption ledger; the legacy text itself is unchanged.
							</p>
						</div>

						<div className="mt-3">
							<label
								htmlFor={`${uid}-assignment`}
								className="flex items-start gap-2 text-xs text-gray-800"
							>
								<input
									id={`${uid}-assignment`}
									name="assignment_confirmed"
									type="checkbox"
									checked={assignmentConfirmed}
									onChange={(event) => {
										setAssignmentConfirmed(event.target.checked);
										setFormError(null);
									}}
									className="mt-0.5"
								/>
								<span>
									I confirm {chosenEmployeeLabel || 'this employee'} was
									deployed to this project in the confirmed month.
								</span>
							</label>
						</div>

						<fieldset className="mt-4">
							<legend className="text-xs font-semibold text-gray-800">
								Disposition
							</legend>
							<div className="mt-2 space-y-2 text-xs text-gray-800">
								<label
									htmlFor={`${uid}-disposition-open`}
									className={cn(
										'flex items-start gap-2',
										openBlocked && 'opacity-60'
									)}
								>
									<input
										id={`${uid}-disposition-open`}
										name="disposition"
										type="radio"
										value="open"
										checked={disposition === 'open'}
										disabled={openBlocked}
										onChange={() => {
											setDisposition('open');
											setFormError(null);
										}}
										className="mt-0.5"
									/>
									<span>
										Open month — seed dated hours and client rate for HR
										confirmation before payroll or billing use.
										{reviewRow.disposition_hint === 'reconciliation_only' && (
											<span className="block text-amber-700">
												This month is already paid or billed — open adoption is
												refused.
											</span>
										)}
										{reviewRow.hours === null && (
											<span className="block text-amber-700">
												No hours are recorded for this month, so nothing can be
												seeded.
											</span>
										)}
									</span>
								</label>
								<label
									htmlFor={`${uid}-disposition-recon`}
									className="flex items-start gap-2"
								>
									<input
										id={`${uid}-disposition-recon`}
										name="disposition"
										type="radio"
										value="reconciliation_only"
										checked={disposition === 'reconciliation_only'}
										onChange={() => {
											setDisposition('reconciliation_only');
											setFormError(null);
										}}
										className="mt-0.5"
									/>
									<span>
										Reconciliation only — record that this work was already paid
										or billed. Creates no hours, rates or payments.
									</span>
								</label>
							</div>
						</fieldset>

						<div className="mt-3">
							<label
								htmlFor={`${uid}-evidence`}
								className="mb-1 block text-xs font-medium text-gray-700"
							>
								Evidence reference
							</label>
							<input
								id={`${uid}-evidence`}
								name="evidence_reference"
								type="text"
								autoComplete="off"
								required
								placeholder={
									disposition === 'open'
										? 'e.g. client report or source sheet reference'
										: 'e.g. paid slip or bill reference'
								}
								value={evidence}
								aria-describedby={`${uid}-evidence-help`}
								onChange={(event) => {
									setEvidence(event.target.value);
									setFormError(null);
								}}
								className="w-full max-w-sm rounded border border-gray-300 px-2 py-1.5 text-sm"
							/>
							<p
								id={`${uid}-evidence-help`}
								className="mt-1 text-[11px] text-gray-500"
							>
								Required for the adoption ledger. Repeat reviews of the same row
								and month stay idempotent.
							</p>
						</div>
					</form>
				)}
			</Modal>
		</section>
	);
}
