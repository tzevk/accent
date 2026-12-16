'use client';

import { Fragment, useMemo, useState, type CSSProperties } from 'react';
import Link from 'next/link';
import {
	flexRender,
	getCoreRowModel,
	getExpandedRowModel,
	useReactTable,
	type ColumnDef,
	type ExpandedState,
} from '@tanstack/react-table';
import {
	CheckCircleIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	ChevronUpIcon,
	ExclamationCircleIcon,
	ExclamationTriangleIcon,
	InformationCircleIcon,
} from '@heroicons/react/24/outline';
import {
	COMPANY_SHEET_COLUMNS,
	type CompanySheetAttendanceUnavailableReason,
	type CompanySheetCell,
	type CompanySheetColumn,
	type CompanySheetColumnId,
	type CompanySheetDeductionDetail,
	type CompanySheetIssue,
	type CompanySheetRow,
	type CompanySheetUnavailableReason,
} from '@/lib/payroll-company-sheet';
import { formatCurrency, formatDate, formatNumber } from '@/lib/format';
import { add, R, toNumber } from '@/lib/money';
import { paymentStatusBadge } from '@/lib/payment-status';
import { cn } from '@/lib/cn';

/**
 * The Payroll stream's company-sheet grid (issue #429).
 *
 * The 51 captions, their order and every cell come from the pure company-sheet
 * read model; this component only lays them out. Money is the Payroll Slip
 * snapshot. Attendance is current evidence and is labelled as such in the
 * expanded row, which also carries payment state, extra deductions and review
 * warnings. Contract keeps its existing table on the page.
 */
export interface PayrollCompanySheetGridRow {
	readonly sheet: CompanySheetRow;
	readonly payment_status?: string | null;
	readonly payment_date?: string | null;
}

interface PayrollCompanySheetGridProps {
	readonly period?: string;
	readonly rows: readonly PayrollCompanySheetGridRow[];
}

const COLUMN_BY_ID = Object.fromEntries(
	COMPANY_SHEET_COLUMNS.map((column) => [column.id, column])
) as Record<CompanySheetColumnId, CompanySheetColumn>;

/**
 * Every supported monetary column keeps the footer total it had before the
 * company-format redesign. Attendance, rate, identity and unsupported columns
 * are deliberately absent: `totalFor` must never invent a zero for them.
 */
const TOTAL_COLUMNS: Readonly<Partial<Record<CompanySheetColumnId, true>>> = {
	basic: true,
	da: true,
	hra: true,
	conveyance_allowance: true,
	call_allowance: true,
	other_allowance: true,
	bonus: true,
	incentive: true,
	provident_fund: true,
	esic: true,
	professional_tax: true,
	tax_deducted_at_source: true,
	retention_amount: true,
	gross: true,
	total_ded: true,
	net_sal: true,
};

/**
 * One source of truth for the rendered column widths. `table-fixed` plus the
 * `<colgroup>` makes these the widths the browser actually uses, and the
 * frozen cells' sticky offsets read the same custom properties. With auto
 * layout, Employee Code rendered ~168.79px while Full Name stuck at the
 * nominal 128px, covering part of the code after horizontal scrolling.
 *
 * The clamps shrink the frozen pair on a narrow viewport (and at 200% zoom) so
 * the value columns always keep a reachable track, while desktop keeps the
 * full-width identity cells.
 */
const SHEET_WIDTH_STYLE = {
	'--sheet-code-w': 'clamp(4.5rem, 18vw, 10.5rem)',
	'--sheet-name-w': 'clamp(6.5rem, 24vw, 12.25rem)',
	'--sheet-value-w': 'clamp(6rem, 9vw, 7.5rem)',
} as CSSProperties;

/**
 * `table-layout: fixed` honours the colgroup widths only when the table has a
 * definite used width. With `width: auto`, Chromium kept content-based column
 * widths (Employee Code 151.54px at 720 CSS px) while Full Name's sticky
 * offset stayed at the intended 129.6px, so the frozen cells overlapped at
 * 200% zoom. State the exact column sum instead: layout and sticky offsets
 * then resolve from the same width source at every breakpoint.
 */
const SHEET_TABLE_WIDTH = `calc(${[
	'var(--sheet-code-w)',
	'var(--sheet-name-w)',
	...Array.from(
		{ length: COMPANY_SHEET_COLUMNS.length - 2 },
		() => 'var(--sheet-value-w)'
	),
].join(' + ')})`;

const UNAVAILABLE_REASON: Record<CompanySheetUnavailableReason, string> = {
	not_recorded: 'Not recorded on the Payroll Slip',
	invalid_value: 'The recorded value is invalid',
	unsupported_mapping: 'No confirmed company mapping',
	attendance_source_error: 'Attendance data could not be read',
	holiday_source_error: 'Holiday data could not be read',
	employment_source_error:
		'Employee identity and employment data could not be read',
	employment_unavailable: 'Employment dates are unavailable',
	source_error: 'Employee data could not be read',
};

const ATTENDANCE_UNAVAILABLE: Record<
	CompanySheetAttendanceUnavailableReason,
	string
> = {
	attendance_source_error:
		'Attendance data could not be read, so the current attendance counts are unavailable. The Payroll Slip amounts above are unchanged.',
	holiday_source_error:
		'Holiday data could not be read, so the attendance dates cannot be classified. The Payroll Slip amounts above are unchanged.',
	employment_source_error:
		'Employee identity and employment data could not be read, so the attendance dates cannot be classified from a validated employment window. The Payroll Slip amounts above are unchanged.',
	employment_unavailable:
		'Employment dates are missing or inconsistent, so the attendance dates cannot be classified. The Payroll Slip amounts above are unchanged.',
};

const detailsId = (slipId: number) => `payroll-company-sheet-details-${slipId}`;

function employeeName(row: CompanySheetRow): string {
	const cell = row.cells.full_name;
	return cell.state === 'text' && cell.value.trim()
		? cell.value
		: `Payroll Slip ${row.slip_id}`;
}

function totalFor(
	columnId: CompanySheetColumnId,
	rows: readonly PayrollCompanySheetGridRow[]
) {
	let total = R(0);
	for (const row of rows) {
		const cell = row.sheet.cells[columnId];
		if (cell.state !== 'number') return null;
		total = add(total, cell.value);
	}
	return total;
}

function headerCellClass(column: CompanySheetColumn): string {
	return cn(
		'sticky top-0 z-30 whitespace-normal break-words border-b border-r border-input bg-muted px-2 py-2 text-xs font-semibold leading-snug text-foreground',
		column.kind === 'text' ? 'text-left' : 'text-right',
		column.id === 'employee_code' && 'left-0 z-40',
		column.id === 'full_name' && 'left-[var(--sheet-code-w)] z-40'
	);
}

function bodyCellClass(column: CompanySheetColumn, expanded: boolean): string {
	const frozenBackground = expanded
		? 'bg-[#faf7fb]'
		: 'bg-card group-hover:bg-muted';
	return cn(
		'border-b border-r border-border px-2 py-1.5 align-middle text-[13px] text-gray-800',
		column.kind === 'text' ? 'text-left' : 'text-right tabular-nums',
		column.id === 'employee_code' && `sticky left-0 z-20 ${frozenBackground}`,
		column.id === 'full_name' &&
			`sticky left-[var(--sheet-code-w)] z-20 ${frozenBackground}`
	);
}

function footerCellClass(column: CompanySheetColumn): string {
	return cn(
		'border-b border-r border-border bg-muted px-2 py-2 text-xs font-semibold text-gray-800',
		column.kind === 'text' ? 'text-left' : 'text-right tabular-nums',
		column.id === 'employee_code' && 'sticky left-0 z-20 bg-muted',
		column.id === 'full_name' &&
			'sticky left-[var(--sheet-code-w)] z-20 bg-muted'
	);
}

function CellValue({
	cell,
	column,
}: {
	cell: CompanySheetCell;
	column: CompanySheetColumn;
}) {
	if (cell.state === 'text') {
		return (
			<span
				className="block max-w-[12rem] truncate"
				title={cell.value || undefined}
			>
				{cell.value}
			</span>
		);
	}
	if (cell.state === 'number') {
		return (
			<span className="block whitespace-nowrap">
				{column.kind === 'money'
					? formatCurrency(cell.value)
					: formatNumber(cell.value)}
			</span>
		);
	}
	return (
		<span
			className="block whitespace-nowrap text-muted-foreground"
			title={UNAVAILABLE_REASON[cell.reason]}
		>
			Not available
			<span className="sr-only"> — {UNAVAILABLE_REASON[cell.reason]}</span>
		</span>
	);
}

function Stat({
	label,
	value,
	hint,
}: {
	label: string;
	value: number;
	hint?: string;
}) {
	return (
		<div className="min-w-0">
			<dt className="text-[11px] leading-4 text-muted-foreground">{label}</dt>
			<dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 text-sm font-semibold tabular-nums text-foreground">
				{formatNumber(value)}
				{hint && (
					<span className="text-[11px] font-normal text-muted-foreground">
						{hint}
					</span>
				)}
			</dd>
		</div>
	);
}

function BreakdownRow({
	label,
	value,
	detail,
}: {
	label: string;
	value: number;
	detail?: string;
}) {
	return (
		<div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className="whitespace-nowrap text-xs font-medium tabular-nums text-foreground">
				{formatNumber(value)}
			</dd>
			{detail && (
				<dd className="col-span-2 mt-0.5 text-[11px] text-muted-foreground">
					{detail}
				</dd>
			)}
		</div>
	);
}

function AttendanceSection({
	attendance,
	headingId,
}: {
	attendance: CompanySheetRow['attendance'];
	headingId: string;
}) {
	if (attendance.state === 'unavailable') {
		return (
			<section aria-labelledby={headingId} className="min-w-0">
				<h4 id={headingId} className="text-xs font-semibold text-foreground">
					Attendance
				</h4>
				<p
					role="status"
					className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900"
				>
					{ATTENDANCE_UNAVAILABLE[attendance.reason]}
				</p>
			</section>
		);
	}

	const buckets = attendance.buckets;
	const reconciled =
		buckets.reconciliation.calendar_balanced &&
		buckets.reconciliation.paid_balanced;

	return (
		<section aria-labelledby={headingId} className="min-w-0">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 id={headingId} className="text-xs font-semibold text-foreground">
					Attendance
				</h4>
				{reconciled && (
					<span className="inline-flex items-center gap-1 text-[11px] font-medium text-green-700">
						<CheckCircleIcon className="h-3.5 w-3.5" aria-hidden="true" />
						Reconciles to Total Days
					</span>
				)}
			</div>

			<dl className="mt-3 grid grid-cols-2 gap-x-5 gap-y-3 sm:grid-cols-3 lg:grid-cols-4">
				<Stat label="Total Days" value={buckets.total_days} />
				<Stat label="Days Present" value={buckets.present} />
				<Stat label="Days Paid" value={buckets.days_paid} />
				<Stat label="LWP Days" value={buckets.lwp_days} />
				<Stat label="Paid Leave" value={buckets.paid_leave} />
				<Stat label="Weekly Off" value={buckets.weekly_off} />
				<Stat label="Paid Holiday" value={buckets.holidays} />
				<Stat
					label="Unrecorded"
					value={buckets.unrecorded}
					hint={
						buckets.upcoming_unrecorded > 0
							? `${formatNumber(buckets.upcoming_unrecorded)} upcoming`
							: undefined
					}
				/>
				<Stat label="Outside Employment" value={buckets.outside_employment} />
				<Stat label="OT Hours" value={buckets.ot_hours} />
			</dl>

			{!reconciled && (
				<div
					role="status"
					className="mt-3 space-y-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
				>
					{!buckets.reconciliation.calendar_balanced && (
						<p>Calendar categories do not reconcile to Total Days.</p>
					)}
					{!buckets.reconciliation.paid_balanced && (
						<p>
							Days Paid + LWP Days + Unrecorded + Outside Employment do not
							reconcile to Total Days.
						</p>
					)}
				</div>
			)}

			<details className="mt-3">
				<summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]">
					Attendance breakdown
				</summary>
				<dl className="mt-2 grid gap-x-8 gap-y-2 sm:grid-cols-2">
					<BreakdownRow label="Absent" value={buckets.absent} />
					<BreakdownRow label="Half days" value={buckets.half_days} />
					<BreakdownRow
						label="Paid leave codes"
						value={buckets.paid_leave}
						detail={`PL ${formatNumber(
							buckets.paid_leave_by_code.PL
						)} · CL ${formatNumber(
							buckets.paid_leave_by_code.CL
						)} · SL ${formatNumber(
							buckets.paid_leave_by_code.SL
						)} · EL ${formatNumber(buckets.paid_leave_by_code.EL)}`}
					/>
					<BreakdownRow
						label="Unpaid leave"
						value={buckets.unpaid_leave}
						detail={`LWP ${formatNumber(
							buckets.unpaid_leave_by_code.LWP
						)} · UL ${formatNumber(buckets.unpaid_leave_by_code.UL)}`}
					/>
					<BreakdownRow label="Recorded days" value={buckets.recorded_days} />
					{buckets.invalid_status > 0 && (
						<BreakdownRow
							label="Invalid status"
							value={buckets.invalid_status}
						/>
					)}
				</dl>
			</details>

			<p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
				Days Paid is attendance credit; salary uses Payable Day. OT Hours are
				not Logged Hours and never change pay.
			</p>
		</section>
	);
}

function DeductionRow({ detail }: { detail: CompanySheetDeductionDetail }) {
	return (
		<div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 px-3 py-2">
			<dt className="min-w-0 text-xs font-medium text-foreground">
				{detail.label}
			</dt>
			<dd className="whitespace-nowrap text-xs font-semibold tabular-nums text-foreground">
				{detail.amount === null
					? 'Not recorded'
					: formatCurrency(detail.amount)}
			</dd>
			{(!detail.in_company_columns || detail.note) && (
				<dd className="col-span-2 mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[11px] leading-relaxed text-muted-foreground">
					{!detail.in_company_columns && (
						<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium">
							Not in columns
						</span>
					)}
					{detail.note && <span>{detail.note}</span>}
				</dd>
			)}
		</div>
	);
}

function DeductionDetailsList({
	details,
	headingId,
}: {
	details: readonly CompanySheetDeductionDetail[];
	headingId: string;
}) {
	const recorded = details.filter((detail) => detail.state === 'recorded');
	const withAmount = recorded.filter((detail) => detail.amount !== 0);
	const zeroValue = recorded.filter((detail) => detail.amount === 0);

	return (
		<section aria-labelledby={headingId} className="min-w-0">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h4 id={headingId} className="text-xs font-semibold text-foreground">
					Deductions
				</h4>
				{recorded.length > 0 && (
					<span className="text-[11px] text-muted-foreground">
						Included in TOTAL DED
					</span>
				)}
			</div>

			{recorded.length === 0 ? (
				<p className="mt-2 text-xs text-muted-foreground">
					No deductions recorded on this Payroll Slip.
				</p>
			) : (
				<>
					{withAmount.length > 0 ? (
						<dl className="mt-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
							{withAmount.map((detail) => (
								<DeductionRow key={detail.id} detail={detail} />
							))}
						</dl>
					) : (
						<p className="mt-2 text-xs text-muted-foreground">
							No deductions above zero.
						</p>
					)}

					{zeroValue.length > 0 && (
						<details className="mt-2">
							<summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]">
								{zeroValue.length} zero-value{' '}
								{zeroValue.length === 1 ? 'deduction' : 'deductions'}
							</summary>
							<dl className="mt-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
								{zeroValue.map((detail) => (
									<DeductionRow key={detail.id} detail={detail} />
								))}
							</dl>
						</details>
					)}
				</>
			)}
		</section>
	);
}

const ISSUE_STYLE = {
	warning: {
		Icon: ExclamationTriangleIcon,
		label: 'Warning',
		className: 'text-amber-700',
	},
	unavailable: {
		Icon: ExclamationCircleIcon,
		label: 'Unavailable',
		className: 'text-red-700',
	},
	info: {
		Icon: InformationCircleIcon,
		label: 'Note',
		className: 'text-muted-foreground',
	},
} as const;

function IssueList({
	issues,
	headingId,
}: {
	issues: readonly CompanySheetIssue[];
	headingId: string;
}) {
	if (issues.length === 0) return null;
	return (
		<section
			aria-labelledby={headingId}
			className="mt-4 border-t border-border pt-3"
		>
			<h4 id={headingId} className="text-xs font-semibold text-foreground">
				Review notes
			</h4>
			<ul className="mt-2 space-y-1.5">
				{issues.map((issue, index) => {
					const style = ISSUE_STYLE[issue.severity];
					return (
						<li
							key={`${issue.code}-${index}`}
							className={cn(
								'flex items-start gap-1.5 text-xs',
								style.className
							)}
						>
							<style.Icon
								className="mt-0.5 h-4 w-4 shrink-0"
								aria-hidden="true"
							/>
							<span>
								<span className="font-semibold">{style.label}:</span>{' '}
								{issue.message}
							</span>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

function ExpandedDetails({
	row,
	headingId,
	onCollapse,
}: {
	row: PayrollCompanySheetGridRow;
	headingId: string;
	onCollapse: () => void;
}) {
	const { sheet } = row;
	const name = employeeName(sheet);
	const status = paymentStatusBadge(row.payment_status);

	return (
		<div
			id={detailsId(sheet.slip_id)}
			role="region"
			aria-labelledby={headingId}
			className="border-t border-[#64126D]/15 bg-[#faf7fb] px-4 py-4 sm:px-5"
		>
			<div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
				<div className="min-w-0">
					<h3 id={headingId} className="text-sm font-semibold text-foreground">
						Current attendance
					</h3>
					<p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground">
						Attendance is current; amounts are fixed to the generated Payroll
						Slip.
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
					<span className="flex flex-wrap items-center gap-1.5">
						<span className="text-muted-foreground">Payment</span>
						<span
							className={cn(
								'inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium',
								status.badge
							)}
						>
							{status.label}
						</span>
						<span className="text-muted-foreground">
							{row.payment_date
								? formatDate(row.payment_date)
								: 'No payment date'}
						</span>
					</span>
					<button
						type="button"
						onClick={onCollapse}
						className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-card focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]"
						aria-label={`Collapse details for ${name}`}
					>
						<ChevronUpIcon className="h-3.5 w-3.5" aria-hidden="true" />
						Collapse
					</button>
				</div>
			</div>

			<div className="mt-4 grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
				<AttendanceSection
					attendance={sheet.attendance}
					headingId={`${headingId}-attendance`}
				/>
				<DeductionDetailsList
					details={sheet.deduction_details}
					headingId={`${headingId}-deductions`}
				/>
			</div>

			<IssueList issues={sheet.issues} headingId={`${headingId}-issues`} />
		</div>
	);
}

export function PayrollCompanySheetGrid({
	rows,
	period,
}: PayrollCompanySheetGridProps) {
	const [expanded, setExpanded] = useState<ExpandedState>({});

	const columns = useMemo<
		ColumnDef<PayrollCompanySheetGridRow, CompanySheetCell>[]
	>(
		() =>
			COMPANY_SHEET_COLUMNS.map((column) => ({
				id: column.id,
				accessorFn: (row) => row.sheet.cells[column.id],
				header: () => column.label,
				cell: (info) => {
					const cell = info.getValue();
					const sheet = info.row.original.sheet;
					const name = employeeName(sheet);

					if (column.id === 'employee_code') {
						const isExpanded = info.row.getIsExpanded();
						return (
							<div className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => info.row.toggleExpanded()}
									aria-expanded={isExpanded}
									aria-controls={
										isExpanded ? detailsId(sheet.slip_id) : undefined
									}
									aria-label={`${isExpanded ? 'Collapse' : 'Expand'} attendance and deduction details for ${name}`}
									className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]"
								>
									{isExpanded ? (
										<ChevronDownIcon className="h-4 w-4" aria-hidden="true" />
									) : (
										<ChevronRightIcon className="h-4 w-4" aria-hidden="true" />
									)}
								</button>
								<span className="min-w-0 flex-1">
									<CellValue cell={cell} column={column} />
								</span>
							</div>
						);
					}

					if (column.id === 'full_name') {
						const href = `/admin/payroll/slips/${sheet.slip_id}${period ? `?from=run&${period}` : ''}`;
						const status = paymentStatusBadge(info.row.original.payment_status);
						return (
							<div className="min-w-0">
								<Link
									href={href}
									title={cell.state === 'text' ? cell.value : undefined}
									className="block truncate font-medium text-foreground hover:text-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]"
								>
									{cell.state === 'text' ? cell.value : 'Not available'}
								</Link>
								<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
									<span
										className={cn(
											'inline-flex rounded-full px-1.5 py-0 text-[11px] font-medium',
											status.badge
										)}
									>
										{status.label}
									</span>
									<Link
										href={href}
										className="inline-flex text-xs font-medium text-primary underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring"
									>
										View slip{' '}
										<span className="sr-only">for {employeeName(sheet)}</span>
									</Link>
								</div>
							</div>
						);
					}

					return <CellValue cell={cell} column={column} />;
				},
			})),
		[period]
	);

	const table = useReactTable({
		data: rows as PayrollCompanySheetGridRow[],
		columns,
		state: { expanded },
		onExpandedChange: setExpanded,
		getRowCanExpand: () => true,
		getRowId: (row) => String(row.sheet.slip_id),
		getCoreRowModel: getCoreRowModel(),
		getExpandedRowModel: getExpandedRowModel(),
	});

	const firstColumnId = COMPANY_SHEET_COLUMNS[0].id;

	return (
		<div className="relative rounded-b-xl" style={SHEET_WIDTH_STYLE}>
			<div className="border-b border-border bg-muted px-3 py-2">
				<p className="text-xs text-muted-foreground">
					Live attendance · Saved pay
				</p>
			</div>

			<div
				role="region"
				aria-label="Company payroll sheet"
				aria-describedby="payroll-company-sheet-scroll-hint"
				tabIndex={0}
				className="max-h-[72vh] overflow-auto overscroll-x-contain [container-type:inline-size] [scroll-padding-top:2.5rem] focus-visible:outline focus-visible:outline-2 focus-visible:[outline-offset:-2px] focus-visible:outline-[#64126D]"
			>
				<p id="payroll-company-sheet-scroll-hint" className="sr-only">
					The company payroll sheet scrolls in both directions. Headers and the
					Employee Code and Full Name columns stay visible. Expand a row with
					its Employee Code button to read current attendance, payment state,
					deductions and review warnings.
				</p>

				<table
					style={{ width: SHEET_TABLE_WIDTH }}
					className="table-fixed border-separate border-spacing-0 text-[13px]"
				>
					<caption className="sr-only">
						Company payroll sheet for the selected Payroll month. Attendance
						cells show current Attendance Records. Money cells show the
						generated Payroll Slip snapshot.
					</caption>
					<colgroup>
						{COMPANY_SHEET_COLUMNS.map((column) => (
							<col
								key={column.id}
								style={{
									width:
										column.id === 'employee_code'
											? 'var(--sheet-code-w)'
											: column.id === 'full_name'
												? 'var(--sheet-name-w)'
												: 'var(--sheet-value-w)',
								}}
							/>
						))}
					</colgroup>
					<thead>
						{table.getHeaderGroups().map((headerGroup) => (
							<tr key={headerGroup.id}>
								{headerGroup.headers.map((header) => {
									const column =
										COLUMN_BY_ID[header.column.id as CompanySheetColumnId];
									return (
										<th
											key={header.id}
											scope="col"
											className={headerCellClass(column)}
										>
											{flexRender(
												header.column.columnDef.header,
												header.getContext()
											)}
										</th>
									);
								})}
							</tr>
						))}
					</thead>
					<tbody>
						{table.getRowModel().rows.map((row) => {
							const isExpanded = row.getIsExpanded();
							const headingId = `${detailsId(row.original.sheet.slip_id)}-heading`;
							return (
								<Fragment key={row.id}>
									<tr
										className={cn(
											'group',
											isExpanded ? 'bg-[#faf7fb]' : 'bg-card hover:bg-muted'
										)}
									>
										{row.getVisibleCells().map((cell) => {
											const column =
												COLUMN_BY_ID[cell.column.id as CompanySheetColumnId];
											return (
												<td
													key={cell.id}
													className={bodyCellClass(column, isExpanded)}
												>
													{flexRender(
														cell.column.columnDef.cell,
														cell.getContext()
													)}
												</td>
											);
										})}
									</tr>
									{isExpanded && (
										<tr className="bg-[#faf7fb]">
											<td
												colSpan={COMPANY_SHEET_COLUMNS.length}
												className="border-b border-border p-0"
											>
												<div className="sticky left-0 w-[100cqw] min-w-0">
													<ExpandedDetails
														row={row.original}
														headingId={headingId}
														onCollapse={() => row.toggleExpanded()}
													/>
												</div>
											</td>
										</tr>
									)}
								</Fragment>
							);
						})}
					</tbody>
					<tfoot>
						<tr aria-label="TOTALS">
							{COMPANY_SHEET_COLUMNS.map((column) => {
								const total =
									TOTAL_COLUMNS[column.id] === true
										? totalFor(column.id, rows)
										: null;
								return (
									<td key={column.id} className={footerCellClass(column)}>
										{column.id === firstColumnId ? (
											'TOTALS'
										) : TOTAL_COLUMNS[column.id] === true ? (
											total === null ? (
												<span className="text-muted-foreground">
													Not available
												</span>
											) : (
												formatCurrency(toNumber(total))
											)
										) : null}
									</td>
								);
							})}
						</tr>
					</tfoot>
				</table>
			</div>
		</div>
	);
}
