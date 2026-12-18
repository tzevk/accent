/**
 * PayrollSlipDetails — the on-screen, tabbed reading of one Payroll Slip.
 *
 * The Payroll Slip detail page mounts these panels under PayrollTabs
 * (Details, Payment Days, Earnings &amp; Deductions, Net Pay Info); the
 * printable PayrollSlipDocument stays the fifth, Print Preview, panel.
 * Every figure here is read off the recorded slip row the page fetched —
 * fields that are absent on the row are omitted, never defaulted or
 * invented. Earnings and deductions reuse the one recorded-components
 * derivation PayrollSlipDocument prints from
 * (`recordedSlipComponents(slip, { figures: normalizedSlipFigures(slip) })`),
 * so a tab can never disagree with the printed slip.
 */

import type { ReactNode } from 'react';
import {
	formatCurrency,
	formatDate,
	formatDateNumeric,
	formatDateTime,
	formatMonth,
	formatNumber,
} from '@/lib/format';
import {
	normalizedSlipFigures,
	recordedSlipComponents,
	tdsRoundingDetail,
} from '@/lib/payroll';
import { paymentStatusBadge } from '@/lib/payment-status';
import { cn } from '@/lib/cn';

/** One recorded Payroll Slip row, as `/api/payroll/slips` returns it. */
export interface PayrollSlipRow {
	[field: string]: unknown;
	id?: number | string | null;
	employee_code?: string | null;
	employee_name?: string | null;
	month?: string | Date | null;
	designation?: string | null;
	position?: string | null;
	department?: string | null;
	joining_date?: string | Date | null;
	pf_number?: string | null;
	esic_number?: string | null;
	uan_number?: string | null;
	pan_number?: string | null;
	salary_profile_id?: number | string | null;
	salary_context?: {
		salary_type?: string | null;
		stream?: string | null;
		state?: string | null;
	} | null;
	calculation_snapshot?: unknown;
	total_earnings?: number | string | null;
	gross?: number | string | null;
	total_deductions?: number | string | null;
	net_pay?: number | string | null;
	payment_status?: string | null;
	payment_date?: string | Date | null;
	payment_reference?: string | null;
	payment_mode?: string | null;
	total_employer_contributions?: number | string | null;
	employer_cost?: number | string | null;
	created_at?: string | Date | null;
	updated_at?: string | Date | null;
	remarks?: string | null;
}

/** Which Payroll Slip tab panel to render; omit to render every panel. */
export type PayrollSlipDetailSection =
	| 'details'
	| 'payment-days'
	| 'earnings-deductions'
	| 'net-pay-info';

export interface PayrollSlipDetailsProps {
	slip: PayrollSlipRow;
	/** The single tab panel to render, or every panel when omitted. */
	section?: PayrollSlipDetailSection;
}

interface DetailRow {
	label: string;
	value: ReactNode;
}

interface ComponentRow {
	code: string;
	label: string;
	amount: number;
	detail?: string;
}

/** A column value counts as recorded only when it is actually there. */
const isPresent = (value: unknown): boolean =>
	value !== null && value !== undefined && value !== '';

const numberOf = (value: unknown): number => {
	const n = Number(value);
	return Number.isFinite(n) ? n : Number.NaN;
};

const textOf = (value: unknown): string | null =>
	isPresent(value) ? String(value) : null;

function pushText(rows: DetailRow[], label: string, value: unknown): void {
	const text = textOf(value);
	if (text !== null) rows.push({ label, value: text });
}

function pushCount(
	rows: DetailRow[],
	label: string,
	value: unknown,
	{ positiveOnly = false }: { positiveOnly?: boolean } = {}
): void {
	if (!isPresent(value)) return;
	const n = numberOf(value);
	if (Number.isNaN(n) || (positiveOnly && n <= 0)) return;
	rows.push({ label, value: formatNumber(n) });
}

function pushMoney(
	rows: DetailRow[],
	label: string,
	value: unknown,
	{ positiveOnly = false }: { positiveOnly?: boolean } = {}
): void {
	if (!isPresent(value)) return;
	const n = numberOf(value);
	if (Number.isNaN(n) || (positiveOnly && n <= 0)) return;
	rows.push({ label, value: formatCurrency(n) });
}

function recordOf(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'string') {
		try {
			return recordOf(JSON.parse(value) as unknown);
		} catch {
			return null;
		}
	}
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** The pay basis recorded in the slip's calculation snapshot, if any. */
function payBasisOf(slip: PayrollSlipRow): string | null {
	const snapshot = recordOf(slip.calculation_snapshot);
	const terms = recordOf(snapshot?.pay_terms);
	return textOf(snapshot?.pay_basis) ?? textOf(terms?.pay_basis);
}

function DetailList({
	rows,
	emptyMessage,
}: {
	rows: DetailRow[];
	emptyMessage?: string;
}) {
	if (rows.length === 0) {
		return emptyMessage ? (
			<p className="text-sm text-muted-foreground">{emptyMessage}</p>
		) : null;
	}
	return (
		<dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
			{rows.map((row) => (
				<div
					key={row.label}
					className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5"
				>
					<dt className="text-muted-foreground">{row.label}</dt>
					<dd className="font-medium text-foreground [overflow-wrap:anywhere]">
						{row.value}
					</dd>
				</div>
			))}
		</dl>
	);
}

function DetailSection({ title, rows }: { title: string; rows: DetailRow[] }) {
	if (rows.length === 0) return null;
	return (
		<section>
			<h3 className="text-sm font-semibold text-foreground">{title}</h3>
			<div className="mt-2">
				<DetailList rows={rows} />
			</div>
		</section>
	);
}

/** Identity, salary basis, and the slip record's own metadata. */
function DetailsPanel({ slip }: { slip: PayrollSlipRow }) {
	const identity: DetailRow[] = [];
	pushText(identity, 'Employee name', slip.employee_name);
	pushText(identity, 'Employee code', slip.employee_code);
	pushText(
		identity,
		'Designation',
		textOf(slip.designation) ?? textOf(slip.position)
	);
	pushText(identity, 'Department', slip.department);
	if (isPresent(slip.joining_date)) {
		identity.push({
			label: 'Date of joining',
			value: formatDateNumeric(slip.joining_date as string),
		});
	}
	pushText(identity, 'PF number', slip.pf_number);
	pushText(identity, 'ESIC number', slip.esic_number);
	pushText(identity, 'UAN number', slip.uan_number);
	pushText(identity, 'PAN number', slip.pan_number);

	// The salary basis stored 0 is the default for a slip priced on the
	// other basis, so basis-only figures show only when one was recorded.
	const basis: DetailRow[] = [];
	pushText(basis, 'Pay stream', slip.salary_context?.stream);
	pushText(basis, 'Salary type', slip.salary_context?.salary_type);
	pushText(basis, 'Pay basis', payBasisOf(slip));
	pushMoney(basis, 'Full-month gross', slip.full_month_gross, {
		positiveOnly: true,
	});
	pushMoney(basis, 'CTC used', slip.ctc_used, { positiveOnly: true });
	pushCount(basis, 'Basis hours', slip.basis_hours, { positiveOnly: true });
	pushCount(basis, 'Hours logged', slip.logged_hours, { positiveOnly: true });
	pushMoney(basis, 'Hourly rate', slip.hourly_rate, { positiveOnly: true });

	const record: DetailRow[] = [];
	pushText(record, 'Slip ID', slip.id);
	if (isPresent(slip.month)) {
		record.push({
			label: 'Month',
			value: formatMonth(slip.month as string),
		});
	}
	pushText(record, 'Salary profile ID', slip.salary_profile_id);
	if (isPresent(slip.created_at)) {
		record.push({
			label: 'Created',
			value: formatDateTime(slip.created_at as string),
		});
	}
	if (isPresent(slip.updated_at)) {
		record.push({
			label: 'Updated',
			value: formatDateTime(slip.updated_at as string),
		});
	}
	pushText(record, 'Remarks', slip.remarks);

	const sections = [
		{ title: 'Identity', rows: identity },
		{ title: 'Salary basis', rows: basis },
		{ title: 'Record', rows: record },
	].filter((section) => section.rows.length > 0);

	if (sections.length === 0) {
		return (
			<p className="text-sm text-muted-foreground">No slip details recorded.</p>
		);
	}
	return (
		<div className="space-y-5">
			{sections.map((section) => (
				<DetailSection
					key={section.title}
					title={section.title}
					rows={section.rows}
				/>
			))}
		</div>
	);
}

/** Attendance and paid-leave counts recorded on the slip row. */
function PaymentDaysPanel({ slip }: { slip: PayrollSlipRow }) {
	const rows: DetailRow[] = [];
	pushCount(rows, 'Days present', slip.days_present);
	pushCount(rows, 'Standard working days', slip.standard_working_days);
	pushCount(rows, 'Payable days', slip.payable_days);
	pushCount(rows, 'Days absent', slip.days_absent);
	pushCount(rows, 'Days leave', slip.days_leave);
	pushCount(rows, 'Loss-of-pay days', slip.lop_days);
	pushCount(rows, 'Total paid leaves', slip.pl_total);
	pushCount(rows, 'Paid leave used', slip.pl_used);
	pushCount(rows, 'Paid leave balance', slip.pl_balance);
	pushCount(rows, 'Overtime hours', slip.overtime_hours, {
		positiveOnly: true,
	});
	pushMoney(rows, 'Loss-of-pay deduction', slip.lop_deduction, {
		positiveOnly: true,
	});
	return (
		<DetailList rows={rows} emptyMessage="No payment day details recorded." />
	);
}

function ComponentTable({
	title,
	rows,
	totalLabel,
	total,
}: {
	title: string;
	rows: ComponentRow[];
	totalLabel: string;
	total: number;
}) {
	return (
		<section>
			<h3 className="text-sm font-semibold text-foreground">{title}</h3>
			{rows.length === 0 ? (
				<p className="mt-2 text-sm text-muted-foreground">
					No {title.toLowerCase()} recorded.
				</p>
			) : (
				<div className="mt-2 overflow-x-auto rounded-xl border border-border bg-card">
					<table className="w-full text-sm">
						<thead className="border-b border-border bg-muted">
							<tr>
								<th className="px-3 py-2 text-left font-medium text-foreground">
									Component
								</th>
								<th className="px-3 py-2 text-right font-medium text-foreground">
									Amount
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr
									key={row.code}
									className="border-b border-border last:border-b-0"
								>
									<td className="px-3 py-2 text-foreground">{row.label}</td>
									<td className="px-3 py-2 text-right tabular-nums text-foreground">
										<div>{formatCurrency(row.amount)}</div>
										{row.detail ? (
											<div className="text-xs font-normal text-muted-foreground">
												{row.detail}
											</div>
										) : null}
									</td>
								</tr>
							))}
						</tbody>
						<tfoot>
							<tr className="border-t border-border font-semibold">
								<td className="px-3 py-2 text-foreground">{totalLabel}</td>
								<td className="px-3 py-2 text-right tabular-nums text-foreground">
									{formatCurrency(total)}
								</td>
							</tr>
						</tfoot>
					</table>
				</div>
			)}
		</section>
	);
}

/** Recorded earnings and deductions, at the derivation the slip prints. */
function EarningsPanel({ slip }: { slip: PayrollSlipRow }) {
	const figures = normalizedSlipFigures(slip);
	const components = recordedSlipComponents(slip, { figures });
	const earnings = (components.earnings as ComponentRow[]).filter(
		(row) => Number(row.amount) !== 0
	);
	const tdsRounding = tdsRoundingDetail(slip);
	const deductions = (components.deductions as ComponentRow[])
		.filter((row) => Number(row.amount) !== 0)
		.map((row) =>
			row.code === 'tds' &&
			tdsRounding !== null &&
			Math.abs(tdsRounding.unrounded - tdsRounding.applied) >= 0.005
				? {
						...row,
						detail: `Calculated ${formatCurrency(tdsRounding.unrounded)}; rounded to nearest ₹100`,
					}
				: row
		);
	return (
		<div className="space-y-5">
			<ComponentTable
				title="Earnings"
				rows={earnings}
				totalLabel="Gross pay"
				total={components.gross}
			/>
			<ComponentTable
				title="Deductions"
				rows={deductions}
				totalLabel="Total deductions"
				total={components.deductionsTotal}
			/>
		</div>
	);
}

const EMPLOYER_LABELS: ReadonlyArray<readonly [string, string]> = [
	['pf_employer', 'Employer PF'],
	['esic_employer', 'Employer ESIC'],
	['mlwf_employer', 'Employer MLWF'],
	['insurance', 'Employer insurance'],
	['gratuity', 'Employer gratuity'],
	['pf_admin', 'PF admin charges'],
	['edli', 'EDLI charges'],
];

/** Net pay, its payment record, and any employer contributions. */
function NetPayPanel({ slip }: { slip: PayrollSlipRow }) {
	const figures = normalizedSlipFigures(slip);
	const components = recordedSlipComponents(slip, { figures });

	const rows: DetailRow[] = [];
	if (isPresent(slip.total_earnings) || isPresent(slip.gross)) {
		rows.push({
			label: 'Gross pay',
			value: formatCurrency(components.gross),
		});
	}
	if (isPresent(slip.total_deductions)) {
		rows.push({
			label: 'Total deductions',
			value: formatCurrency(components.deductionsTotal),
		});
	}
	if (isPresent(slip.net_pay)) {
		rows.push({ label: 'Net pay', value: formatCurrency(components.net) });
	}
	if (isPresent(slip.payment_status)) {
		const status = paymentStatusBadge(slip.payment_status);
		rows.push({
			label: 'Payment status',
			value: (
				<span
					className={cn(
						'inline-flex rounded-full px-2 py-0.5 text-xs font-medium capitalize',
						status.badge
					)}
				>
					{status.label}
				</span>
			),
		});
	}
	if (isPresent(slip.payment_date)) {
		rows.push({
			label: 'Payment date',
			value: formatDate(slip.payment_date as string),
		});
	}
	pushText(rows, 'Payment reference', slip.payment_reference);
	pushText(rows, 'Payment mode', slip.payment_mode);

	const employer = (components.employer ?? {}) as Record<string, unknown>;
	const employerRows: DetailRow[] = [];
	for (const [key, label] of EMPLOYER_LABELS) {
		const amount = numberOf(employer[key]);
		if (!Number.isNaN(amount) && amount !== 0) {
			employerRows.push({ label, value: formatCurrency(amount) });
		}
	}
	if (isPresent(slip.total_employer_contributions) || employerRows.length > 0) {
		employerRows.push({
			label: 'Total employer contributions',
			value: formatCurrency(components.totalEmployerContributions),
		});
	}
	pushMoney(employerRows, 'Employer cost', slip.employer_cost);

	return (
		<div className="space-y-5">
			<DetailList rows={rows} emptyMessage="No net pay details recorded." />
			<DetailSection title="Employer contributions" rows={employerRows} />
		</div>
	);
}

/**
 * The tabbed details of one Payroll Slip. With `section` omitted every
 * panel renders stacked; the Payroll Slip page passes one section per
 * PayrollTabs item and leaves printing to PayrollSlipDocument.
 */
export function PayrollSlipDetails({ slip, section }: PayrollSlipDetailsProps) {
	if (!slip) return null;
	switch (section) {
		case 'details':
			return <DetailsPanel slip={slip} />;
		case 'payment-days':
			return <PaymentDaysPanel slip={slip} />;
		case 'earnings-deductions':
			return <EarningsPanel slip={slip} />;
		case 'net-pay-info':
			return <NetPayPanel slip={slip} />;
		default:
			return (
				<div className="space-y-8">
					<section aria-label="Details">
						<h3 className="mb-3 text-base font-semibold text-foreground">
							Details
						</h3>
						<DetailsPanel slip={slip} />
					</section>
					<section aria-label="Payment Days">
						<h3 className="mb-3 text-base font-semibold text-foreground">
							Payment Days
						</h3>
						<PaymentDaysPanel slip={slip} />
					</section>
					<section aria-label="Earnings & Deductions">
						<h3 className="mb-3 text-base font-semibold text-foreground">
							Earnings &amp; Deductions
						</h3>
						<EarningsPanel slip={slip} />
					</section>
					<section aria-label="Net Pay Info">
						<h3 className="mb-3 text-base font-semibold text-foreground">
							Net Pay Info
						</h3>
						<NetPayPanel slip={slip} />
					</section>
				</div>
			);
	}
}

export default PayrollSlipDetails;
