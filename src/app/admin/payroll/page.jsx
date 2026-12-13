'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import { useSession } from '@/context/SessionContext';
import { R, add, toNumber } from '@/lib/money';
import { formatCurrency, formatMonth, formatNumber } from '@/lib/format';
import { normalizedSlipFigures, recordedSlipComponents } from '@/lib/payroll';
import { PAYMENT_STATUS, paymentStatusBadge } from '@/lib/payment-status';
import { apiGet, apiPost } from '@/lib/api-client';
import { downloadFile } from '@/lib/download';
import { InlineSpinner } from '@/components/LoadingSpinner';
import { PayrollCompanySheetGrid } from '@/components/payroll/PayrollCompanySheetGrid';
import { PayrollRunRoster } from '@/components/payroll/PayrollRunRoster';
import {
	PayrollDraftReview,
	generationFailuresFromResults,
	staleReasonLabel,
} from '@/components/payroll/PayrollDraftReview';
import { PayrollCalculationSnapshot } from '@/components/payroll/PayrollCalculationSnapshot';
import { PayrollIncomeTaxEvidence } from '@/components/payroll/PayrollIncomeTaxEvidence';
import { PayrollAdjustmentForm } from '@/components/payroll/PayrollAdjustmentForm';
import { PayrollIndividualPayment } from '@/components/payroll/PayrollIndividualPayment';
import { PayrollOvertimePreview } from '@/components/payroll/PayrollOvertimePreview';
import { MonthlyPayrollPreview } from '@/components/payroll/MonthlyPayrollPreview';
import {
	ArrowDownTrayIcon,
	ArrowPathIcon,
	BanknotesIcon,
	CalendarIcon,
	CheckCircleIcon,
	CurrencyRupeeIcon,
	DocumentDuplicateIcon,
	DocumentTextIcon,
	ExclamationCircleIcon,
	UsersIcon,
} from '@heroicons/react/24/outline';

/**
 * Payroll Run — the one dashboard for a month's Payroll Slips (issue #241).
 *
 * Replaces the former salary-sheet run page and the near-duplicate slips list:
 * a month picker, a Payroll | Contract pay-stream toggle that filters the
 * rows and scopes Generate and the Excel/PDF exports, and one row per employee
 * with payment status. Each row opens its Payroll Slip on the detail route,
 * which owns inspecting and printing a single slip.
 */
/**
 * payroll_runs.status → badge. A month with no run row has never been
 * generated, so it says so rather than pretending to be a draft.
 *
 * `paid` is not a stored status: it is derived from the month's Payroll Slips
 * (100% paid), which is why the header reads it from the summary rather than
 * from the run row — the two can then never disagree.
 */
const RUN_STATUSES = {
	draft: { label: 'Draft', badge: 'bg-slate-100 text-slate-700' },
	finalized: { label: 'Finalized', badge: 'bg-green-100 text-green-700' },
	paid: { label: 'Paid', badge: 'bg-emerald-100 text-emerald-700' },
};

const runStatus = (run) =>
	run
		? RUN_STATUSES[run.status] || {
				label: run.status,
				badge: 'bg-gray-100 text-gray-700',
			}
		: { label: 'Not generated', badge: 'bg-gray-100 text-gray-600' };

/** Today as a `type="date"` input wants it — local, like the month picker. */
const todayInput = () => {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
		2,
		'0'
	)}-${String(now.getDate()).padStart(2, '0')}`;
};

const STREAMS = [
	{ value: 'payroll', label: 'Payroll' },
	{ value: 'contract', label: 'Contract' },
];

/**
 * The month's Payroll Run and the summary of the slips behind it: the run row
 * carries the month's lock, while the paid indicator and the reopen block come
 * from those slips, not from the run row. A month that was never generated
 * reads as two nulls.
 */
const readRun = async (month) => {
	const data = await apiGet('/api/payroll/runs', { month });
	return data.success
		? {
				run: data.data?.run ?? null,
				summary: data.data?.summary ?? null,
				readiness: data.data?.readiness ?? null,
			}
		: { run: null, summary: null, readiness: null };
};

export default function PayrollRunDashboard() {
	const [month, setMonth] = useState(() => {
		const now = new Date();
		return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
	});
	const [stream, setStream] = useState('payroll');
	const [exporting, setExporting] = useState(false);
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');
	const [paymentDate, setPaymentDate] = useState(todayInput);
	// Per-employee failures of the last Generate (#510), named with the
	// server's message so one blocked employee never hides behind a count.
	const [generationFailures, setGenerationFailures] = useState([]);
	const [regeneratingEmployeeId, setRegeneratingEmployeeId] = useState(null);
	// The Payroll Slip whose recorded calculation snapshot HR is inspecting.
	const [snapshotSlipId, setSnapshotSlipId] = useState('');
	const { user } = useSession();
	const queryClient = useQueryClient();

	// The month and the Salary Type pay stream are the reads' query keys, so the pickers
	// still drive what the page shows — only now the cache is the one place the
	// table, the header badge and the DA column come from.
	const runQuery = useQuery({
		queryKey: ['payroll', 'run', month],
		queryFn: () => readRun(month),
	});

	const slipsQuery = useQuery({
		queryKey: ['payroll', 'slips', month, stream],
		queryFn: async () => {
			// The company-sheet projection is the Payroll stream's format. The
			// Contract stream keeps its existing table and its ordinary listing.
			const data = await apiGet('/api/payroll/slips', {
				month,
				salary_type: stream,
				...(stream === 'payroll' ? { include: 'company-sheet' } : {}),
			});
			return data.success
				? { rows: data.data || [], meta: data.company_sheet ?? null }
				: { rows: [], meta: null };
		},
	});

	const run = runQuery.data?.run ?? null;
	const summary = runQuery.data?.summary ?? null;
	const readiness = runQuery.data?.readiness ?? null;
	const slips = slipsQuery.data?.rows || [];
	// "Loading" has always meant "a slips read is in flight": the first one, the
	// one a month or stream change starts, and the refetch a write triggers.
	const loading = slipsQuery.isFetching;
	// A refused slips read keeps the message the hand-rolled fetch showed; the
	// message state below still belongs to the actions.
	const readError = slipsQuery.error
		? slipsQuery.error.message || 'Failed to fetch payroll data'
		: '';
	// Payroll renders the company sheet from the listing's opt-in projection.
	// Contract keeps its existing columns, so it never asks for or reads it.
	const companySheetRows =
		stream === 'payroll'
			? slips
					.filter((slip) => slip.company_sheet)
					.map((slip) => ({
						sheet: slip.company_sheet,
						payment_status: slip.payment_status,
						payment_date: slip.payment_date,
					}))
			: [];
	const missingCompanySheet =
		stream === 'payroll' &&
		slips.length > 0 &&
		companySheetRows.length !== slips.length;
	const companySheetMeta =
		stream === 'payroll' ? (slipsQuery.data?.meta ?? null) : null;

	const currentStream = STREAMS.find((s) => s.value === stream) || STREAMS[0];
	const streamLabel = currentStream.label;
	const monthSlug = month.substring(0, 7);
	const isFinalized = run?.status === 'finalized';
	// Derived from the month's slips, never stored on the run: paid means every
	// slip is paid, so it drops off the moment one slip leaves `paid`.
	const isPaid = !!summary?.is_paid;
	const runBadge = isPaid ? RUN_STATUSES.paid : runStatus(run);
	// Bulk payment belongs to a locked month, and reopening is for the
	// super-admin who has to unlock it — and only while no slip is paid, since
	// a paid month is permanent.
	// A legacy stored `paid` run locks the month exactly like a finalized one.
	const isLocked = isFinalized || run?.status === 'paid';
	// Saved drafts priced from older terms/time, or with no calculation
	// snapshot at all (#510). Readiness names them; Finalize refuses them.
	const staleEmployees = readiness?.stale_employees ?? [];
	const canMarkPaid = isFinalized && !isPaid;
	const canReopen =
		isFinalized && summary?.paid_slips === 0 && !!user?.is_super_admin;

	/**
	 * A write moved the month's Payroll Run and the slips behind it, so both
	 * reads refetch. The slips key stops at the month rather than at the Employee
	 * Type on screen: a bulk mark-paid and a reopen move every slip of the
	 * month, whichever stream the picker happens to be showing.
	 */
	const invalidateRunAndSlips = (monthKey) => {
		queryClient.invalidateQueries({ queryKey: ['payroll', 'run', monthKey] });
		queryClient.invalidateQueries({
			queryKey: ['payroll', 'slips', monthKey],
		});
	};

	const generateMutation = useMutation({
		mutationFn: ({ month: runMonth, salary_type }) =>
			apiPost('/api/payroll/generate', {
				month: runMonth,
				all: true,
				salary_type,
			}),
		onSuccess: (_data, variables) => invalidateRunAndSlips(variables.month),
	});

	// Explicit per-employee regeneration (#510): the server replaces only
	// that employee's draft Payroll Slip, and only while the month is a
	// draft. Ordinary Generate still skips saved slips.
	const regenerateMutation = useMutation({
		mutationFn: ({ month: runMonth, employee_id }) =>
			apiPost('/api/payroll/generate', {
				employee_id,
				month: runMonth,
				regenerate: true,
			}),
		onSuccess: (_data, variables) => invalidateRunAndSlips(variables.month),
	});

	const finalizeMutation = useMutation({
		mutationFn: ({ month: runMonth }) =>
			apiPost('/api/payroll/runs/finalize', { month: runMonth }),
		onSuccess: (_data, variables) => invalidateRunAndSlips(variables.month),
	});

	const markPaidMutation = useMutation({
		mutationFn: ({ month: runMonth, payment_date }) =>
			apiPost('/api/payroll/runs/mark-paid', {
				month: runMonth,
				payment_date,
			}),
		onSuccess: (_data, variables) => invalidateRunAndSlips(variables.month),
	});

	const reopenMutation = useMutation({
		mutationFn: ({ month: runMonth }) =>
			apiPost('/api/payroll/runs/reopen', { month: runMonth }),
		onSuccess: (_data, variables) => invalidateRunAndSlips(variables.month),
	});

	const generateSlips = async () => {
		if (
			!confirm(
				`Generate Payroll Slips for all ${streamLabel} employees for ${formatMonth(month)}?`
			)
		)
			return;

		try {
			setError('');
			setSuccess('');

			// A first generate also creates the month's Payroll Run; the mutation's
			// onSuccess refetches the run and the slips, so the header, the reopen
			// block and the mark-paid confirmation read the month as it now is.
			const data = await generateMutation.mutateAsync({
				month,
				salary_type: stream,
			});
			const results = data.results || {};
			const failures = generationFailuresFromResults(results);
			setGenerationFailures(failures);
			const failedCount =
				typeof results.failed === 'number' ? results.failed : failures.length;
			setSuccess(
				`Payroll Slips generated for ${streamLabel} employees: ${results.success || 0} created, ${results.skipped || 0} skipped, ${failedCount} failed`
			);
		} catch (err) {
			setError(err.message || 'Failed to generate payroll');
		}
	};

	/**
	 * Regenerate one stale draft (#510). Explicit by design: the confirm
	 * names the employee and month, the post carries `regenerate: true`, and
	 * a locked month offers no button at all — saved slips are never silently
	 * overwritten, and finalized/paid history is never touched.
	 */
	const regenerateSlip = async (employee) => {
		if (
			!confirm(
				`Regenerate the Payroll Slip for ${employee.employee_name} for ${formatMonth(month)}?\n\n` +
					`Reason: ${staleReasonLabel(employee.reason)}\n\n` +
					'The saved draft for this employee will be replaced with a freshly calculated one. Other employees are unchanged.'
			)
		)
			return;

		try {
			setError('');
			setSuccess('');
			setRegeneratingEmployeeId(employee.employee_id);
			const data = await regenerateMutation.mutateAsync({
				month,
				employee_id: employee.employee_id,
			});
			setGenerationFailures((failures) =>
				failures.filter(
					(failure) => failure.employee_id !== employee.employee_id
				)
			);
			setSuccess(
				data.message ||
					`Payroll Slip regenerated for ${employee.employee_name}.`
			);
		} catch (err) {
			setError(err.message || 'Failed to regenerate the Payroll Slip');
		} finally {
			setRegeneratingEmployeeId(null);
		}
	};

	const finalizeRun = async () => {
		try {
			setError('');
			setSuccess('');

			// Re-read the run so the confirmation signs off on current numbers.
			// Through the cache, so the badge above and the dialog can never quote
			// two different months; `staleTime: 0` because "current" means the read
			// that just happened, not a cache entry the mount left behind.
			const {
				run: monthRun,
				summary: monthSummary,
				readiness: monthReadiness,
			} = await queryClient.fetchQuery({
				queryKey: ['payroll', 'run', month],
				queryFn: () => readRun(month),
				staleTime: 0,
			});

			if (!monthRun) {
				setError(
					`No Payroll Run exists for ${formatMonth(month)} yet — generate Payroll Slips first.`
				);
				return;
			}

			// Readiness blocks a stale draft (#510): an older or out-of-date
			// Payroll Slip must be regenerated explicitly, never finalized as
			// it stands. The server re-checks this under the run lock.
			const freshStale = monthReadiness?.stale_employees ?? [];
			if (freshStale.length > 0) {
				setError(
					`Cannot finalize ${formatMonth(month)}: ${freshStale.length} ` +
						`${freshStale.length === 1 ? 'Payroll Slip is' : 'Payroll Slips are'} ` +
						`old or stale — ${freshStale
							.map(
								(employee) =>
									`${employee.employee_name}: ${staleReasonLabel(employee.reason)}`
							)
							.join('; ')}. Regenerate each one explicitly first.`
				);
				return;
			}

			if (
				!confirm(
					`Finalize the Payroll Run for ${formatMonth(month)}?\n\n` +
						`Eligible employees: ${formatNumber(monthReadiness?.eligible_count)}\n` +
						`Payroll Slips: ${formatNumber(monthSummary.headcount)}\n` +
						`Total Gross: ${formatCurrency(monthSummary.total_gross)}\n` +
						`Total Deductions: ${formatCurrency(monthSummary.total_deductions)}\n` +
						`Net Pay: ${formatCurrency(monthSummary.total_net_pay)}\n\n` +
						'Finalizing saves the validated employee roster and freezes cost allocation. Payroll Slips can no longer be generated.'
				)
			)
				return;

			// The mutation refetches the run and the slips on success, so the
			// locked month and its summary land in the cache the dialog read.
			const data = await finalizeMutation.mutateAsync({ month });
			setSuccess(data.message);
		} catch (err) {
			setError(err.message || 'Failed to finalize the Payroll Run');
		}
	};

	/**
	 * One bank batch, one action: every Payroll Slip of the month becomes paid
	 * on the chosen date, and each change is audit-logged slip by slip.
	 */
	const markMonthPaid = async () => {
		try {
			setError('');
			setSuccess('');

			// Re-read the run before asking, the way Finalize does: the
			// confirmation names the number of slips this batch will touch, so it
			// must not quote a summary the month has already moved past. Through
			// the cache, so the badge above cannot quote a different one.
			const { run: monthRun, summary: monthSummary } =
				await queryClient.fetchQuery({
					queryKey: ['payroll', 'run', month],
					queryFn: () => readRun(month),
					staleTime: 0,
				});

			if (!monthRun || monthRun.status !== 'finalized') {
				setError(
					`${formatMonth(month)} has no finalized Payroll Run — finalize the month before marking it paid.`
				);
				return;
			}

			if (
				!confirm(
					`Mark all ${monthSummary.headcount} Payroll Slips for ${formatMonth(
						month
					)} paid on ${paymentDate}?\n\n` +
						'Every slip of the month is set to paid with that payment date, and each change is audit-logged.'
				)
			)
				return;

			// Both reads refetch on success: the run's paid indicator moves, and so
			// does the payment status of every row behind it.
			const data = await markPaidMutation.mutateAsync({
				month,
				payment_date: paymentDate,
			});
			setSuccess(data.message);
		} catch (err) {
			setError(err.message || 'Failed to mark the month paid');
		}
	};

	/**
	 * Super-admin unlock: the month returns to draft, so a pre-payment error can
	 * be corrected and Generate works again.
	 */
	const reopenRun = async () => {
		if (
			!confirm(
				`Reopen the finalized Payroll Run for ${formatMonth(month)}?\n\n` +
					'The month returns to draft and its Payroll Slips can be generated again. The reopen is audit-logged.'
			)
		)
			return;

		try {
			setError('');
			setSuccess('');

			// The mutation refetches the run and the slips on success: the month is
			// draft again and its slips are back in play.
			const data = await reopenMutation.mutateAsync({ month });
			setSuccess(data.message);
		} catch (err) {
			setError(err.message || 'Failed to reopen the Payroll Run');
		}
	};

	const exportToExcel = async () => {
		try {
			setExporting(true);
			setError('');

			await downloadFile(
				`/api/payroll/export-sheet?month=${month}&salary_type=${stream}`,
				`${streamLabel}_Run_${monthSlug}.xlsx`
			);

			setSuccess('Excel file downloaded successfully');
		} catch (err) {
			setError(err.message || 'Failed to export Excel');
		} finally {
			setExporting(false);
		}
	};

	const exportBulkPDF = async () => {
		try {
			setExporting(true);
			setError('');

			await downloadFile(
				`/api/payroll/bulk-pdf?month=${month}&salary_type=${stream}`,
				`${streamLabel}_Slips_${monthSlug}.pdf`
			);

			setSuccess(`PDF downloaded for ${formatMonth(month)}`);
		} catch (err) {
			setError(err.message || 'Failed to export PDF');
		} finally {
			setExporting(false);
		}
	};

	// Calculate summary stats.
	//
	// Stored amounts stand verbatim in every month, February included: no
	// reader re-prices PT at display time (#513). Every total goes through
	// the money library — never float arithmetic (AGENTS.md), because these
	// are the numbers finance signs off on.
	// Every money column reads the shared slip figures (src/lib/payroll.js),
	// which are the Payroll Slip's own snapshot: Basic, DA, Gross, Deductions
	// and Net Pay as the month was computed and paid. The listing already
	// derived Basic and DA, so this reads them back rather than deriving again —
	// re-deriving is how this page reported a Net the slip's own document and
	// the Finalize confirmation both contradicted.
	const figures = (s) => normalizedSlipFigures(s);
	// The one recorded-components read (#513): stored PT, overtime amount,
	// loan/advance/other recoveries, the signed adjustment and employer cost
	// the PDFs and Excel print — from the slip's stored columns and snapshot,
	// never re-priced.
	const components = (s) => recordedSlipComponents(s, { figures: figures(s) });
	const calcBasic = (s) => figures(s).basic;
	const calcDa = (s) => figures(s).da;
	const calcGross = (s) => components(s).gross;
	const calcOvertime = (s) => components(s).overtimeAmount;
	const calcAdjustment = (s) => components(s).adjustmentAmount;
	/** What the slip actually deducts this month, PT correction included. */
	const calcDeductions = (s) => components(s).deductionsTotal;
	/** What the slip actually pays out this month. */
	const calcNet = (s) => components(s).net;
	const calcLoan = (s) => components(s).loanRecovery;
	const calcAdvance = (s) => components(s).advanceDeduction;
	const calcOtherDeductions = (s) => components(s).otherDeductions;
	const calcEmployerCost = (s) => components(s).employerCost;

	const sumBy = (fn) =>
		toNumber(slips.reduce((sum, s) => add(sum, fn(s)), R(0)));
	/** The footer total for one Payroll Slip column, summed the same way. */
	const columnTotal = (column) => sumBy((slip) => slip[column]);
	const totalGross = sumBy(calcGross);
	const totalNet = sumBy(calcNet);
	const totalDeductions = sumBy(calcDeductions);
	/** Paid project hours across the month's slips — what the Gross was bought with. */
	const totalHours = sumBy((slip) => slip.logged_hours);
	const statusCounts = slips.reduce((counts, s) => {
		const status = s.payment_status || 'pending';
		counts[status] = (counts[status] || 0) + 1;
		return counts;
	}, {});

	return (
		<div className="min-h-screen bg-gray-50">
			<Navbar />

			<div className="w-full px-4 sm:px-6 lg:px-8 py-6">
				{/* Header */}
				<div className="mb-6">
					<div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
						<div>
							<h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
								<DocumentTextIcon className="w-7 h-7 text-[#64126D]" />
								Payroll Run
								<span
									className={`inline-flex px-2.5 py-1 rounded-full text-xs font-medium ${runBadge.badge}`}
								>
									{runBadge.label}
								</span>
							</h1>
							<p className="text-sm text-gray-500 mt-0.5">
								Review the month&apos;s Payroll Slips, generate, finalize and
								export
							</p>
						</div>

						<div className="flex flex-wrap items-center gap-3">
							<Link
								href="/admin/payroll/salary-profiles"
								className="inline-flex items-center px-4 py-2 bg-white border border-[#64126D] text-[#64126D] rounded-lg hover:bg-purple-50 transition-colors text-sm font-medium"
							>
								<UsersIcon className="w-4 h-4 mr-2" />
								Salary Profiles
							</Link>

							<button
								onClick={generateSlips}
								disabled={generateMutation.isPending || isFinalized}
								title={
									isFinalized
										? 'The month is locked by its finalized Payroll Run'
										: undefined
								}
								className="inline-flex items-center px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
							>
								{generateMutation.isPending ? (
									<InlineSpinner className="w-4 h-4 mr-2" />
								) : (
									<CurrencyRupeeIcon className="w-4 h-4 mr-2" />
								)}
								Generate Payroll Slips
							</button>

							<button
								onClick={finalizeRun}
								disabled={finalizeMutation.isPending || isFinalized}
								title={
									isFinalized ? 'This month is already finalized' : undefined
								}
								className="inline-flex items-center px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 transition-colors text-sm font-medium"
							>
								{finalizeMutation.isPending ? (
									<InlineSpinner className="w-4 h-4 mr-2" />
								) : (
									<CheckCircleIcon className="w-4 h-4 mr-2" />
								)}
								Finalize Payroll Run
							</button>

							{canMarkPaid && (
								<>
									<label
										htmlFor="payroll-payment-date"
										className="text-sm font-medium text-gray-700"
									>
										Payment date:
									</label>
									<input
										id="payroll-payment-date"
										type="date"
										value={paymentDate}
										onChange={(e) => setPaymentDate(e.target.value)}
										className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
									/>
									<button
										onClick={markMonthPaid}
										disabled={markPaidMutation.isPending || !paymentDate}
										className="inline-flex items-center px-4 py-2 bg-[#7F2487] text-white rounded-lg hover:bg-[#86288F] disabled:opacity-50 transition-colors text-sm font-medium"
									>
										{markPaidMutation.isPending ? (
											<InlineSpinner className="w-4 h-4 mr-2" />
										) : (
											<BanknotesIcon className="w-4 h-4 mr-2" />
										)}
										Mark month paid
									</button>
								</>
							)}

							{canReopen && (
								<button
									onClick={reopenRun}
									disabled={reopenMutation.isPending}
									title="Super-admin only — returns the month to draft so its slips can be regenerated"
									className="inline-flex items-center px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50 transition-colors text-sm font-medium"
								>
									{reopenMutation.isPending ? (
										<InlineSpinner className="w-4 h-4 mr-2" />
									) : (
										<ArrowPathIcon className="w-4 h-4 mr-2" />
									)}
									Reopen
								</button>
							)}

							<button
								onClick={exportToExcel}
								disabled={exporting || slips.length === 0}
								className="inline-flex items-center px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors text-sm font-medium"
							>
								{exporting ? (
									<InlineSpinner className="w-4 h-4 mr-2" />
								) : (
									<ArrowDownTrayIcon className="w-4 h-4 mr-2" />
								)}
								Export Excel
							</button>

							<button
								onClick={exportBulkPDF}
								disabled={exporting || slips.length === 0}
								className="inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors text-sm font-medium"
							>
								{exporting ? (
									<InlineSpinner className="w-4 h-4 mr-2" />
								) : (
									<DocumentDuplicateIcon className="w-4 h-4 mr-2" />
								)}
								Download All PDFs
							</button>
						</div>
					</div>
				</div>

				{/* Alerts */}
				{(error || readError) && (
					<div
						role="alert"
						className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-red-700"
					>
						<ExclamationCircleIcon className="w-5 h-5 flex-shrink-0" />
						<span className="text-sm">{error || readError}</span>
					</div>
				)}

				{success && (
					<div
						role="status"
						className="mb-4 p-3 bg-green-50 border border-green-200 rounded-lg flex items-center gap-2 text-green-700"
					>
						<CheckCircleIcon className="w-5 h-5 flex-shrink-0" />
						<span className="text-sm">{success}</span>
					</div>
				)}

				{/* Filters */}
				<div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 mb-6">
					<div className="flex flex-wrap items-center gap-4">
						<div className="flex items-center gap-2">
							<CalendarIcon className="w-5 h-5 text-gray-400" />
							<label
								htmlFor="payroll-run-month"
								className="text-sm font-medium text-gray-700"
							>
								Month:
							</label>
							<input
								id="payroll-run-month"
								type="month"
								value={monthSlug}
								onChange={(e) => setMonth(`${e.target.value}-01`)}
								className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							/>
						</div>

						<fieldset className="flex items-center gap-2">
							<legend className="sr-only">Pay stream</legend>
							<div className="inline-flex rounded-lg border border-gray-300 bg-gray-100 p-0.5">
								{STREAMS.map((s) => (
									<button
										key={s.value}
										type="button"
										onClick={() => setStream(s.value)}
										aria-pressed={stream === s.value}
										className={`px-4 py-1.5 text-sm font-medium rounded-md transition-colors ${
											stream === s.value
												? 'bg-white text-gray-900 shadow-sm'
												: 'text-gray-600 hover:text-gray-900'
										}`}
									>
										{s.label}
									</button>
								))}
							</div>
						</fieldset>
					</div>
				</div>

				<section
					aria-labelledby="payroll-completeness-heading"
					className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
				>
					<h2
						id="payroll-completeness-heading"
						className="text-sm font-semibold text-gray-900"
					>
						Payroll completeness
					</h2>
					{runQuery.isError ? (
						<p role="alert" className="mt-2 text-sm text-red-700">
							Unable to check payroll completeness. Refresh the page before
							finalizing.
						</p>
					) : !readiness ? (
						<p className="mt-2 text-sm text-gray-600">
							Checking employee eligibility…
						</p>
					) : readiness.basis === 'legacy' ? (
						<p className="mt-2 text-sm text-gray-700">
							This historical run has no saved employee roster. Existing slips
							and payments remain recorded, but employee coverage cannot be
							verified.
						</p>
					) : (
						<>
							<p className="mt-1 text-sm text-gray-600">
								{readiness.basis === 'frozen'
									? 'Employee coverage saved at finalization. Later employee changes do not change this roster.'
									: 'Eligibility follows employment dates for this month, across Payroll and Contract pay streams.'}
							</p>
							<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-3 text-sm">
								<div>
									<dt className="text-gray-600">Eligible employees</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.eligible_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Payroll Slips</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.slip_count)}
									</dd>
								</div>
								{readiness.basis === 'live' && (
									<>
										<div>
											<dt className="text-gray-600">Missing slips</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(readiness.missing_slip_count)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">Missing profiles</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(readiness.missing_profile_count)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">
												Conflicting agreements
											</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(
													readiness.ambiguous_salary_count ?? 0
												)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">
												Agreements without explicit pay terms
											</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(
													readiness.unpriced_salary_count ?? 0
												)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">
												Employment dates to review
											</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(readiness.employment_issue_count)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">
												Slips outside eligibility
											</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(readiness.unexpected_slip_count)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">Employees excluded</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(readiness.excluded_count)}
											</dd>
										</div>
										<div>
											<dt className="text-gray-600">
												Old or stale drafts
											</dt>
											<dd className="font-semibold text-gray-900">
												{formatNumber(
													(readiness.stale_employees ?? []).length
												)}
											</dd>
										</div>
									</>
								)}
							</dl>
							{readiness.basis === 'live' && (
								<p className="mt-3 text-sm text-gray-700">
									{readiness.can_finalize
										? 'Every eligible employee has a covering Salary Profile and Payroll Slip. The run is ready for final review.'
										: (readiness.stale_employees ?? []).length > 0
											? 'Regenerate each old or stale Payroll Slip explicitly before finalizing. Resolve missing profiles, slips, or employment-date issues too — Finalize names the employees needing attention.'
											: 'Resolve missing profiles, slips, or employment-date issues before finalizing. Finalize names the employees needing attention.'}
								</p>
							)}
						</>
					)}
				</section>

				{/* Whole-month roster review (issue #506): both streams, employment
				    dates, partial months and named blockers. It receives no stream
				    filter, so the Payroll/Contract toggle below cannot hide a
				    readiness problem in the other stream. */}
				<PayrollRunRoster
					readiness={readiness}
					monthLabel={formatMonth(month)}
				/>

				{/* Stale drafts and named generation failures (issue #510):
				    old or stale Payroll Slips are regenerated one employee at a
				    time through the explicit command; a locked month offers no
				    regeneration. Failures name the employee and the message. */}
				<PayrollDraftReview
					staleEmployees={staleEmployees}
					generationFailures={generationFailures}
					onRegenerate={regenerateSlip}
					regeneratingEmployeeId={regeneratingEmployeeId}
					regenerateDisabled={isLocked || regenerateMutation.isPending}
				/>

				{/* Daily overtime preview (issue #507): per-day regular/overtime
				    split at eight hours, priced at the explicit Overtime rate.
				    It edits the roster members for the selected month and reads
				    its own preview endpoint, so it never reprices a slip. */}
				<PayrollOvertimePreview
					month={monthSlug}
					monthLabel={formatMonth(month)}
					members={readiness?.roster?.members ?? []}
				/>

				{/* Monthly earnings preview (issue #508): payable days and
				    prorated explicit components for one roster employee. It
				    fetches its own preview, so a failure here never breaks
				    the run dashboard, and overtime stays separate. */}
				<MonthlyPayrollPreview
					month={month}
					members={(readiness?.roster?.members || []).map((member) => ({
						employee_id: member.employee_id,
						employee_code: member.employee_code,
						name: member.name,
					}))}
				/>

				{/* Income tax evidence (issue #512): HR-reviewed opening
				    taxable earnings and tax deducted for the selected month's
				    tax period. Saving figures here resolves slab-evidence
				    blockers before generation; recorded slips keep their
				    saved deduction either way. */}
				<PayrollIncomeTaxEvidence
					month={month}
					members={(readiness?.roster?.members || []).map((member) => ({
						employee_id: member.employee_id,
						employee_code: member.employee_code,
						name: member.name,
					}))}
				/>
				{/* Individual dated payment (issue #514): only a locked month can
				    pay, one slip at a time ahead of the bulk batch. The server
				    owns the run-lock and paid-slip safeguards. */}
				{isLocked && (
					<PayrollIndividualPayment
						month={month}
						onRecorded={() => invalidateRunAndSlips(month)}
					/>
				)}

				{/* Signed adjustment from an existing paid slip into this open
				    month (issue #515): recorded here, priced once into the
				    target slip at generation; the original is never rewritten. */}
				<PayrollAdjustmentForm targetMonth={month} />

				{/* Calculation snapshot inspection (issue #510): the recorded
				    terms, time evidence, components and totals one Payroll Slip
				    was priced from — read back, never recomputed. */}
				{slips.length > 0 && (
					<section
						aria-labelledby="payroll-calculation-snapshot-heading"
						className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
					>
						<div className="flex flex-wrap items-center gap-3">
							<h2
								id="payroll-calculation-snapshot-heading"
								className="text-sm font-semibold text-gray-900"
							>
								Calculation snapshot
							</h2>
							<label
								htmlFor="payroll-snapshot-slip"
								className="text-sm font-medium text-gray-700"
							>
								Payroll Slip:
							</label>
							<select
								id="payroll-snapshot-slip"
								value={
									slips.find(
										(slip) => String(slip.id) === snapshotSlipId
									)?.id ?? slips[0].id
								}
								onChange={(e) => setSnapshotSlipId(e.target.value)}
								className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							>
								{slips.map((slip) => (
									<option key={slip.id} value={slip.id}>
										{slip.employee_name}
										{slip.employee_code ? ` (${slip.employee_code})` : ''}
									</option>
								))}
							</select>
						</div>
						<div className="mt-3">
							{(() => {
								const selectedSlip =
									slips.find(
										(slip) => String(slip.id) === snapshotSlipId
									) ?? slips[0];
								return (
									<PayrollCalculationSnapshot
										employeeName={selectedSlip.employee_name}
										snapshot={selectedSlip.calculation_snapshot}
									/>
								);
							})()}
						</div>
					</section>
				)}

				{/* Stats Cards */}
				<div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 lg:gap-4">
					<div className="bg-white rounded-xl shadow-sm border border-gray-200 min-w-0 px-3 py-2">
						<div className="text-lg font-bold text-blue-600">
							{slips.length}
						</div>
						<div className="text-xs text-gray-600">Employees</div>
					</div>

					<div className="bg-white rounded-xl shadow-sm border border-gray-200 min-w-0 px-3 py-2">
						<div className="text-lg font-bold text-green-600 break-words">
							{formatCurrency(totalGross)}
						</div>
						<div className="text-xs text-gray-600">Total Gross</div>
					</div>

					<div className="bg-white rounded-xl shadow-sm border border-gray-200 min-w-0 px-3 py-2">
						<div className="text-lg font-bold text-red-600 break-words">
							{formatCurrency(totalDeductions)}
						</div>
						<div className="text-xs text-gray-600">Deductions</div>
					</div>

					<div className="bg-white rounded-xl shadow-sm border border-gray-200 min-w-0 px-3 py-2">
						<div className="text-lg font-bold text-indigo-600 break-words">
							{formatCurrency(totalNet)}
						</div>
						<div className="text-xs text-gray-600">Net Pay</div>
					</div>

					<div className="bg-white rounded-xl shadow-sm border border-gray-200 min-w-0 px-3 py-2 col-span-2 sm:col-span-1">
						<div className="text-lg font-bold flex flex-wrap items-baseline gap-x-2">
							{slips.length === 0 ? (
								<span className="text-gray-400">—</span>
							) : (
								Object.entries(PAYMENT_STATUS)
									.filter(([key]) => statusCounts[key])
									.map(([key, { label, text }]) => (
										<span key={key} className={text}>
											{statusCounts[key]} {label}
										</span>
									))
							)}
						</div>
						<div className="text-xs text-gray-600">Payment</div>
					</div>
				</div>

				{/* Table */}
				<div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
					<div
						role="status"
						className="px-4 py-3 border-b border-gray-200 text-sm text-gray-600"
					>
						{loading
							? `Loading Payroll Slips...`
							: `Showing ${slips.length} ${stream} ${slips.length === 1 ? 'employee' : 'employees'} for ${formatMonth(month)}`}
					</div>

					{loading ? (
						<div className="flex items-center justify-center py-12">
							<InlineSpinner className="w-8 h-8" />
						</div>
					) : slips.length === 0 ? (
						<div className="text-center py-12 text-gray-500">
							<DocumentTextIcon className="w-12 h-12 mx-auto mb-3 text-gray-300" />
							<p className="font-medium">No Payroll Slips found</p>
							<p className="text-sm mt-1">
								Generate Payroll Slips for {formatMonth(month)} to see data
								here.
							</p>
						</div>
					) : stream === 'payroll' ? (
						<>
							{missingCompanySheet && (
								<p
									role="alert"
									className="border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
								>
									Company sheet details could not be loaded for every row.
									Refresh the page. Recorded Payroll Slip amounts are unchanged.
								</p>
							)}
							{companySheetMeta?.issues?.length > 0 && (
								<div
									role="status"
									className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
								>
									<p className="font-medium">Company sheet data needs review</p>
									<ul className="mt-1 list-disc space-y-1 pl-5">
										{companySheetMeta.issues.map((issue, index) => (
											<li key={`${issue.code}-${index}`}>{issue.message}</li>
										))}
									</ul>
								</div>
							)}
							{companySheetRows.length > 0 && (
								<PayrollCompanySheetGrid rows={companySheetRows} />
							)}
						</>
					) : (
						<div className="overflow-x-auto">
							<table className="w-full text-sm">
								<thead className="bg-gray-50 border-b border-gray-200">
									<tr>
										<th className="px-3 py-3 text-left font-semibold text-gray-700 sticky left-0 bg-gray-50 z-10">
											#
										</th>
										<th className="px-3 py-3 text-left font-semibold text-gray-700 sticky left-8 bg-gray-50 z-10 min-w-[160px]">
											Employee
										</th>
										<th className="px-3 py-3 text-left font-semibold text-gray-700 min-w-[100px]">
											Department
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Days
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Present
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											Hrs Logged
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Rate/Hr
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Basic
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											HRA
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											DA
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Conveyance
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Call Allow
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Other Allow
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Bonus
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Incentive
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											OT Amount
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Adjustments
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px] bg-green-50">
											Gross
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											PF
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											ESIC
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[60px]">
											PT
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											MLWF
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[70px]">
											TDS
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Retention
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											LOP
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Loan
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[80px]">
											Advance
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px]">
											Other Ded.
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[90px] bg-red-50">
											Deductions
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[100px] bg-green-100 sticky right-0 z-10">
											Net Pay
										</th>
										<th className="px-3 py-3 text-right font-semibold text-gray-700 min-w-[100px]">
											Employer Cost
										</th>
										<th className="px-3 py-3 text-center font-semibold text-gray-700 min-w-[80px]">
											Status
										</th>
									</tr>
								</thead>
								<tbody className="divide-y divide-gray-100">
									{slips.map((slip, idx) => (
										<tr key={slip.id} className="hover:bg-gray-50">
											<td className="px-3 py-3 text-gray-500 sticky left-0 bg-white z-10">
												{idx + 1}
											</td>
											<td className="px-3 py-3 sticky left-8 bg-white z-10">
												<Link
													href={`/admin/payroll/slips/${slip.id}`}
													className="font-medium text-gray-900 hover:text-[#64126D] hover:underline"
												>
													{slip.employee_name}
												</Link>
												<div className="text-xs text-gray-500">
													{slip.employee_code}
												</div>
											</td>
											<td className="px-3 py-3 text-gray-600">
												{slip.department || '-'}
											</td>
											<td className="px-3 py-3 text-right text-gray-600">
												{slip.standard_working_days || 0}
											</td>
											<td className="px-3 py-3 text-right text-gray-600">
												{slip.payable_days || slip.standard_working_days || 0}
											</td>
											<td className="px-3 py-3 text-right text-gray-600">
												{slip.logged_hours || 0}
											</td>
											<td className="px-3 py-3 text-right text-gray-600">
												{slip.hourly_rate
													? formatCurrency(slip.hourly_rate)
													: '—'}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(calcBasic(slip))}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.hra)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(calcDa(slip))}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.conveyance)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.call_allowance)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.other_allowances)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.bonus)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(slip.incentive)}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(calcOvertime(slip))}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(calcAdjustment(slip))}
											</td>
											<td className="px-3 py-3 text-right font-semibold text-gray-900 bg-green-50">
												{formatCurrency(calcGross(slip))}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.pf_employee)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.esic_employee)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(components(slip).pt)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.mlwf)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.tds)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.retention)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(slip.lop_deduction)}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(calcLoan(slip))}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(calcAdvance(slip))}
											</td>
											<td className="px-3 py-3 text-right text-red-600">
												{formatCurrency(calcOtherDeductions(slip))}
											</td>
											<td className="px-3 py-3 text-right font-semibold text-red-600 bg-red-50">
												{formatCurrency(calcDeductions(slip))}
											</td>
											<td className="px-3 py-3 text-right font-bold text-green-700 bg-green-100 sticky right-0 z-10">
												{formatCurrency(calcNet(slip))}
											</td>
											<td className="px-3 py-3 text-right text-gray-900">
												{formatCurrency(calcEmployerCost(slip))}
											</td>
											<td className="px-3 py-3 text-center">
												<span
													className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${paymentStatusBadge(slip.payment_status).badge}`}
												>
													{paymentStatusBadge(slip.payment_status).label}
												</span>
											</td>
										</tr>
									))}
								</tbody>
								<tfoot className="bg-gray-50 border-t-2 border-gray-200">
									<tr className="font-bold">
										<td
											colSpan="3"
											className="px-3 py-3 text-right text-gray-700 sticky left-0 bg-gray-50 z-10"
										>
											TOTALS:
										</td>
										<td colSpan="2" className="px-3 py-3"></td>
										<td className="px-3 py-3 text-right text-gray-900">
											{totalHours}
										</td>
										<td className="px-3 py-3"></td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(sumBy(calcBasic))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('hra'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(sumBy(calcDa))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('conveyance'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('call_allowance'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('other_allowances'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('bonus'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(columnTotal('incentive'))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(sumBy(calcOvertime))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(sumBy(calcAdjustment))}
										</td>
										<td className="px-3 py-3 text-right text-gray-900 bg-green-50">
											{formatCurrency(totalGross)}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('pf_employee'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('esic_employee'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(
												sumBy((s) => components(s).pt)
											)}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('mlwf'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('tds'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('retention'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(columnTotal('lop_deduction'))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(sumBy(calcLoan))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(sumBy(calcAdvance))}
										</td>
										<td className="px-3 py-3 text-right text-red-600">
											{formatCurrency(sumBy(calcOtherDeductions))}
										</td>
										<td className="px-3 py-3 text-right text-red-600 bg-red-50">
											{formatCurrency(totalDeductions)}
										</td>
										<td className="px-3 py-3 text-right text-green-700 bg-green-100 sticky right-0 z-10">
											{formatCurrency(totalNet)}
										</td>
										<td className="px-3 py-3 text-right text-gray-900">
											{formatCurrency(sumBy(calcEmployerCost))}
										</td>
										<td></td>
									</tr>
								</tfoot>
							</table>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
