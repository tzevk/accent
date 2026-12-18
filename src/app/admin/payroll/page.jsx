'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
	PayrollPeriod,
	usePayrollPeriod,
} from '@/components/payroll/PayrollPeriod';
import { cn } from '@/lib/cn';
import Modal from '@/components/ui/modal';
import { PayrollPaymentConfirmation } from '@/components/payroll/PayrollPaymentConfirmation';
import Navbar from '@/components/Navbar';
import { useSession } from '@/context/SessionContext';
import { R, add, sub, toNumber } from '@/lib/money';
import { formatCurrency, formatMonth, formatNumber } from '@/lib/format';
import {
	normalizedSlipFigures,
	recordedSlipComponents,
	tdsRoundingDetail,
} from '@/lib/payroll';
import { PAYMENT_STATUS, paymentStatusBadge } from '@/lib/payment-status';
import { apiGet, apiPost } from '@/lib/api-client';
import { downloadFile } from '@/lib/download';
import toast from 'react-hot-toast';
import { InlineSpinner } from '@/components/LoadingSpinner';
import { PayrollCompanySheetGrid } from '@/components/payroll/PayrollCompanySheetGrid';
import { PayrollTabs } from '@/components/payroll/PayrollTabs';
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
import { DeputationPayout } from '@/components/payroll/DeputationPayout';
import { PayrollOvertimePreview } from '@/components/payroll/PayrollOvertimePreview';
import { MonthlyPayrollPreview } from '@/components/payroll/MonthlyPayrollPreview';
import { PayrollGenerateDialog } from '@/components/payroll/PayrollGenerateDialog';
import {
	Download as ArrowDownTrayIcon,
	RotateCcw as ArrowPathIcon,
	Banknote as BanknotesIcon,
	CircleCheck as CheckCircleIcon,
	IndianRupee as CurrencyRupeeIcon,
	Files as DocumentDuplicateIcon,
	FileText as DocumentTextIcon,
	CircleAlert as ExclamationCircleIcon,
	Users as UsersIcon,
} from 'lucide-react';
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
				badge: 'bg-muted text-foreground',
			}
		: { label: 'Not generated', badge: 'bg-muted text-muted-foreground' };

/**
 * The Payroll Run views. `view` in the URL selects one, so the Employees sheet
 * is linkable (?view=employees) and a slip can return to it. Overview is the
 * default and keeps the URL clean by omitting the parameter.
 */
const PAYROLL_VIEWS = {
	overview: 'Overview',
	employees: 'Employees',
	'daily-overtime': 'Overtime Calculation',
	'monthly-earnings': 'Attendance & Salary Calculation',
	accounting: 'Accounting & Payment',
};

const viewFromParam = (value) =>
	typeof value === 'string' && Object.hasOwn(PAYROLL_VIEWS, value)
		? value
		: 'overview';

/** A completeness state: a coloured dot and its one-word label. */
function CompletenessState({ label, dot }) {
	return (
		<span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
			<span aria-hidden="true" className={cn('size-1.5 rounded-full', dot)} />
			{label}
		</span>
	);
}

/** Today as a `type="date"` input wants it — local, like the month picker. */
const todayInput = () => {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
		2,
		'0'
	)}-${String(now.getDate()).padStart(2, '0')}`;
};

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
	return (
		<Suspense fallback={<p role="status">Loading payroll…</p>}>
			<PayrollRun />
		</Suspense>
	);
}
function PayrollRun() {
	const filters = usePayrollPeriod();
	const { stream, period } = filters;
	const month = `${filters.month}-01`;
	const searchParams = useSearchParams();
	const view = viewFromParam(searchParams.get('view'));
	/**
	 * Keep every other query parameter: the month, the pay stream and any
	 * search stay exactly as the period picker left them.
	 */
	const changeView = (next) => {
		const url = new URL(window.location.href);
		if (next === 'overview') url.searchParams.delete('view');
		else url.searchParams.set('view', next);
		window.history.replaceState(null, '', url);
	};
	const [exporting, setExporting] = useState(false);
	const [error, setError] = useState('');
	const [paymentDate, setPaymentDate] = useState(todayInput);
	// Outcome of the last Generate (#510), keyed by month and stream so
	// switching either never leaves stale failures on screen. Failures keep
	// the server's message and blockers so users can see why generation failed.
	const [generationOutcome, setGenerationOutcome] = useState(null);
	const [generateDialogOpen, setGenerateDialogOpen] = useState(false);
	const [generateDialogBusy, setGenerateDialogBusy] = useState(false);
	const [regeneratingEmployeeId, setRegeneratingEmployeeId] = useState(null);
	// The employee whose missing slip is being generated from the roster.
	const [generatingEmployeeId, setGeneratingEmployeeId] = useState(null);
	// The Payroll Slip whose recorded calculation snapshot HR is inspecting.
	const [snapshotSlipId, setSnapshotSlipId] = useState('');
	// The one pending money-moving confirmation, shared by every action
	// below: { title, body lines, confirmLabel, danger?, action }.
	const [pendingConfirm, setPendingConfirm] = useState(null);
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

	const streamLabel = stream === 'contract' ? 'Contract' : 'Payroll';
	const monthSlug = month.substring(0, 7);
	const activeGenerationOutcome =
		generationOutcome &&
		generationOutcome.monthSlug === monthSlug &&
		generationOutcome.stream === stream
			? generationOutcome
			: null;
	const generationFailures = activeGenerationOutcome?.failures ?? [];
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
	const bonusCandidates = readiness?.bonus_candidates ?? [];
	// Regular batch payment (#520) pays only slips with no deputation stamp:
	// when every regular slip is already paid, the bulk action has nothing to
	// do, even while deputation slips await their separate payout. A summary
	// without `regular_payment` (an older cached read) keeps the whole-run
	// behaviour until the refetch lands.
	const regularPayment = summary?.regular_payment ?? null;
	const regularPendingCount = regularPayment
		? regularPayment.headcount - regularPayment.paid_slips
		: null;
	const canMarkPaid = isFinalized && !isPaid && regularPendingCount !== 0;
	const canReopen =
		isFinalized && summary?.paid_slips === 0 && !!user?.is_super_admin;

	/**
	 * A write moved the month's Payroll Run and the slips behind it, so both
	 * reads refetch. The slips key stops at the month rather than at the Employee
	 * Type on screen: a bulk mark-paid and a reopen move every slip of the
	 * month, whichever stream the picker happens to be showing.
	 */
	const invalidateRunAndSlips = (monthKey) =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: ['payroll', 'run', monthKey] }),
			queryClient.invalidateQueries({
				queryKey: ['payroll', 'slips', monthKey],
			}),
			queryClient.invalidateQueries({
				queryKey: ['payroll', 'slip-directory', monthKey],
			}),
			// Detail keys carry only a slip ID, not the month.
			queryClient.invalidateQueries({ queryKey: ['payroll', 'slip'] }),
		]);

	const generateMutation = useMutation({
		mutationFn: ({
			month: runMonth,
			salary_type,
			include_bonus,
			bonus_employee_ids,
		}) =>
			apiPost('/api/payroll/generate', {
				month: runMonth,
				all: true,
				salary_type,
				include_bonus: include_bonus === true,
				...(include_bonus === true
					? { bonus_employee_ids: bonus_employee_ids ?? [] }
					: {}),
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

	// Single-employee generate for a missing slip named by the roster
	// blocker: the same endpoint as regeneration, without its flag.
	const generateSlipMutation = useMutation({
		mutationFn: ({ month: runMonth, employee_id }) =>
			apiPost('/api/payroll/generate', {
				employee_id,
				month: runMonth,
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

	// One shared confirmation for every money-moving action below: the handler
	// stashes its copy and its action, and the Modal at the foot of the page
	// runs the action only on an explicit confirm. While a mutation is in
	// flight the modal stays open but inert — Escape, backdrop and both
	// buttons are disabled, so a slow write can never be half-cancelled.
	const confirmBusy =
		generateMutation.isPending ||
		regenerateMutation.isPending ||
		generateSlipMutation.isPending ||
		finalizeMutation.isPending ||
		markPaidMutation.isPending ||
		reopenMutation.isPending;
	const closeConfirm = () => {
		if (!confirmBusy) setPendingConfirm(null);
	};
	const runConfirm = async () => {
		const action = pendingConfirm?.action;
		if (!action || confirmBusy) return;
		await action();
		setPendingConfirm(null);
	};

	const generateSlips = async ({ includeBonus, bonusEmployeeIds }) => {
		try {
			setError('');
			setGenerationOutcome(null);
			setGenerateDialogBusy(true);

			// A first generate also creates the month's Payroll Run; the mutation's
			// onSuccess refetches the run and the slips, so the header, the reopen
			// block and the mark-paid confirmation read the month as it now is.
			const data = await generateMutation.mutateAsync({
				month,
				salary_type: stream,
				include_bonus: includeBonus,
				bonus_employee_ids: bonusEmployeeIds,
			});
			const results = data.results || {};
			const created = results.success || 0;
			const skipped = results.skipped || 0;
			const failures = generationFailuresFromResults(results);
			const failedCount =
				typeof results.failed === 'number' ? results.failed : failures.length;
			setGenerationOutcome({
				monthSlug,
				stream,
				created,
				skipped,
				failed: failedCount,
				failures,
			});
			setGenerateDialogOpen(false);
			if (failedCount > 0) {
				toast.error(
					created === 0
						? `No slips were generated for ${streamLabel} employees in ${formatMonth(month)}: ${failedCount} employee${failedCount === 1 ? '' : 's'} blocked. Check the blockers at the top of the page.`
						: `${created} slip${created === 1 ? '' : 's'} generated for ${streamLabel} employees in ${formatMonth(month)}; ${failedCount} blocked. Check the blockers at the top of the page.`
				);
			} else {
				toast.success(
					`Payroll Slips generated for ${streamLabel} employees: ${created} created, ${skipped} skipped, 0 failed`
				);
			}
		} catch (err) {
			setError(err.message || 'Failed to generate payroll');
			setGenerateDialogOpen(false);
		} finally {
			setGenerateDialogBusy(false);
		}
	};

	const clearGenerationFailure = (employeeId) => {
		setGenerationOutcome((previous) => {
			if (!previous) return previous;
			const failures = previous.failures.filter(
				(failure) => failure.employee_id !== employeeId
			);
			const removed = previous.failures.length - failures.length;
			if (removed === 0) return previous;
			return {
				...previous,
				failures,
				failed: Math.max(0, previous.failed - removed),
			};
		});
	};

	/**
	 * Regenerate one stale draft (#510). Explicit by design: the confirm
	 * names the employee and month, the post carries `regenerate: true`, and
	 * a locked month offers no button at all — saved slips are never silently
	 * overwritten, and finalized/paid history is never touched.
	 */
	const regenerateSlip = (employee) => {
		setPendingConfirm({
			title: 'Regenerate Payroll Slip',
			body: [
				`Regenerate the Payroll Slip for ${employee.employee_name} for ${formatMonth(month)}?`,
				`Reason: ${staleReasonLabel(employee.reason)}`,
				'The saved draft for this employee will be replaced with a freshly calculated one. Other employees are unchanged.',
			],
			confirmLabel: 'Regenerate',
			danger: true,
			action: async () => {
				try {
					setError('');
					setRegeneratingEmployeeId(employee.employee_id);
					const data = await regenerateMutation.mutateAsync({
						month,
						employee_id: employee.employee_id,
					});
					clearGenerationFailure(employee.employee_id);
					toast.success(
						data.message ||
							`Payroll Slip regenerated for ${employee.employee_name}.`
					);
				} catch (err) {
					setError(err.message || 'Failed to regenerate the Payroll Slip');
				} finally {
					setRegeneratingEmployeeId(null);
				}
			},
		});
	};

	/**
	 * Generate one missing slip from its roster blocker. Mirrors the
	 * regenerate handler above: named confirm, per-employee pending state,
	 * and the mutation's onSuccess refetches the run and slips.
	 */
	const generateSlip = (employee) => {
		const name = employee.employee_name ?? employee.name;
		setPendingConfirm({
			title: 'Generate Payroll Slip',
			body: [
				`Generate the Payroll Slip for ${name} for ${formatMonth(month)}?`,
			],
			confirmLabel: 'Generate slip',
			action: async () => {
				try {
					setError('');
					setGeneratingEmployeeId(employee.employee_id);
					const data = await generateSlipMutation.mutateAsync({
						month,
						employee_id: employee.employee_id,
					});
					clearGenerationFailure(employee.employee_id);
					toast.success(data.message || `Payroll Slip generated for ${name}.`);
				} catch (err) {
					setError(err.message || 'Failed to generate the Payroll Slip');
				} finally {
					setGeneratingEmployeeId(null);
				}
			},
		});
	};

	// A stale roster blocker names the employee as `name`; the regenerate
	// handler reads the stale entry's `employee_name`/`reason`, so adapt here.
	const regenerateRosterSlip = (blocker) => {
		const stale = staleEmployees.find(
			(employee) => employee.employee_id === blocker.employee_id
		);
		return regenerateSlip({
			employee_id: blocker.employee_id,
			employee_name: blocker.name,
			reason: stale?.reason ?? blocker.message,
		});
	};

	const finalizeRun = async () => {
		try {
			setError('');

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
						`stale — ${freshStale
							.map(
								(employee) =>
									`${employee.employee_name}: ${staleReasonLabel(employee.reason)}`
							)
							.join('; ')}. Regenerate each one first.`
				);
				return;
			}

			setPendingConfirm({
				title: 'Finalize Payroll Run',
				body: [
					`Finalize the Payroll Run for ${formatMonth(month)}?`,
					`Eligible employees: ${formatNumber(monthReadiness?.eligible_count)}`,
					`Payroll Slips: ${formatNumber(monthSummary.headcount)}`,
					`Total Gross: ${formatCurrency(monthSummary.total_gross)}`,
					`Total Deductions: ${formatCurrency(monthSummary.total_deductions)}`,
					`Net Pay: ${formatCurrency(monthSummary.total_net_pay)}`,
					'Finalizing saves the validated employee roster and freezes cost allocation. Payroll Slips can no longer be generated.',
				],
				confirmLabel: 'Finalize Payroll Run',
				action: async () => {
					try {
						// The mutation refetches the run and the slips on success, so the
						// locked month and its summary land in the cache the confirmation read.
						const data = await finalizeMutation.mutateAsync({ month });
						toast.success(data.message);
					} catch (err) {
						setError(err.message || 'Failed to finalize the Payroll Run');
					}
				},
			});
		} catch (err) {
			setError(err.message || 'Failed to finalize the Payroll Run');
		}
	};

	/**
	 * Only outstanding slips across both streams receive the batch date.
	 */
	const markMonthPaid = async () => {
		try {
			setError('');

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

			if (!monthSummary.headcount || monthSummary.is_paid) return;
			// Only deputation slips remain unpaid: the regular batch must not
			// open (and the server refuses it too, #520).
			if (
				monthSummary.regular_payment &&
				monthSummary.regular_payment.headcount -
					monthSummary.regular_payment.paid_slips ===
					0
			)
				return;
			setPendingConfirm({
				payment: {
					summary: monthSummary,
					month: formatMonth(month),
					paymentDate,
				},
				action: async () => {
					try {
						// Both reads refetch on success: the run's paid indicator moves, and so
						// does the payment status of every row behind it.
						const data = await markPaidMutation.mutateAsync({
							month,
							payment_date: paymentDate,
						});
						toast.success(data.message);
					} catch (err) {
						setError(err.message || 'Failed to mark the month paid');
					}
				},
			});
		} catch (err) {
			setError(err.message || 'Failed to mark the month paid');
		}
	};

	/**
	 * Super-admin unlock: the month returns to draft, so a pre-payment error can
	 * be corrected and Generate works again.
	 */
	const reopenRun = () => {
		setPendingConfirm({
			title: 'Reopen Payroll Run',
			body: [
				`Reopen the finalized Payroll Run for ${formatMonth(month)}?`,
				'The month returns to draft and its Payroll Slips can be generated again. The reopen is audit-logged.',
			],
			confirmLabel: 'Reopen',
			danger: true,
			action: async () => {
				try {
					setError('');

					// The mutation refetches the run and the slips on success: the month is
					// draft again and its slips are back in play.
					const data = await reopenMutation.mutateAsync({ month });
					toast.success(data.message);
				} catch (err) {
					setError(err.message || 'Failed to reopen the Payroll Run');
				}
			},
		});
	};

	const exportToExcel = async () => {
		try {
			setExporting(true);
			setError('');

			await downloadFile(
				`/api/payroll/export-sheet?month=${month}&salary_type=${stream}`,
				`${streamLabel}_Run_${monthSlug}.xlsx`
			);

			toast.success('Excel file downloaded successfully');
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

			toast.success(`PDF downloaded for ${formatMonth(month)}`);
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

	const salaryProfilesHref = `/admin/payroll/salary-profiles?stream=${stream}&date=${month}`;
	/** A short next step beside a blocker count, never a paragraph. */
	const blockerActionClass =
		'rounded text-xs font-medium text-primary underline underline-offset-2 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#64126D]';
	const employeesAction = (
		<button
			type="button"
			onClick={() => changeView('employees')}
			className={blockerActionClass}
		>
			View employees
		</button>
	);
	const salaryProfilesAction = (
		<Link href={salaryProfilesHref} className={blockerActionClass}>
			Salary Profiles
		</Link>
	);
	const missingSlipCount = readiness?.missing_slip_count ?? 0;
	const missingProfileCount = readiness?.missing_profile_count ?? 0;
	const conflictingAgreementCount = readiness?.ambiguous_salary_count ?? 0;
	const unpricedAgreementCount = readiness?.unpriced_salary_count ?? 0;
	const employmentIssueCount = readiness?.employment_issue_count ?? 0;
	const unexpectedSlipCount = readiness?.unexpected_slip_count ?? 0;
	const staleDraftCount = staleEmployees.length;
	/**
	 * Only non-zero problems render here; counts live in the Employees roster.
	 * Missing-profile and conflicting-agreement rows open that roster because
	 * the Salary Profiles directory lists agreement rows only and cannot show
	 * the blocked employees.
	 */
	const problemRows = [
		...(missingSlipCount > 0
			? [
					{
						key: 'missing-slips',
						label: `${missingSlipCount} missing slip${missingSlipCount === 1 ? '' : 's'}`,
						action: employeesAction,
					},
				]
			: []),
		...(missingProfileCount > 0
			? [
					{
						key: 'missing-profiles',
						label: `${missingProfileCount} missing profile${missingProfileCount === 1 ? '' : 's'}`,
						action: employeesAction,
					},
				]
			: []),
		...(conflictingAgreementCount > 0
			? [
					{
						key: 'conflicting-agreements',
						label: `${conflictingAgreementCount} conflicting agreement${conflictingAgreementCount === 1 ? '' : 's'}`,
						action: employeesAction,
					},
				]
			: []),
		...(unpricedAgreementCount > 0
			? [
					{
						key: 'unpriced-agreements',
						label: `${unpricedAgreementCount} agreement${unpricedAgreementCount === 1 ? '' : 's'} without explicit pay terms`,
						action: salaryProfilesAction,
					},
				]
			: []),
		...(employmentIssueCount > 0
			? [
					{
						key: 'employment-dates',
						label: `${employmentIssueCount} employment date${employmentIssueCount === 1 ? '' : 's'} to review`,
						action: employeesAction,
					},
				]
			: []),
		...(unexpectedSlipCount > 0
			? [
					{
						key: 'unexpected-slips',
						label: `${unexpectedSlipCount} slip${unexpectedSlipCount === 1 ? '' : 's'} outside eligibility`,
						action: employeesAction,
					},
				]
			: []),
		...(staleDraftCount > 0
			? [
					{
						key: 'stale-drafts',
						label: `${staleDraftCount} stale draft${staleDraftCount === 1 ? '' : 's'}`,
						action: (
							<a href="#payroll-draft-review" className={blockerActionClass}>
								Review drafts
							</a>
						),
					},
				]
			: []),
	];

	// Payment covers both streams, even when the sheet shows just one.
	const frozenPendingCount = summary && summary.headcount - summary.paid_slips;
	// The deputation remainder of the whole-run pending count (#520): whole
	// minus regular. Its amount is whole unpaid minus regular unpaid, through
	// the money library like every other total on this page.
	const deputationPendingCount =
		regularPendingCount === null
			? 0
			: Math.max(0, frozenPendingCount - regularPendingCount);
	const deputationUnpaidNetPay =
		regularPendingCount === null
			? 0
			: toNumber(
					sub(R(summary.unpaid_net_pay), R(regularPayment.unpaid_net_pay))
				);
	const refreshingPayments = isLocked && (runQuery.isFetching || loading);

	const overviewPanel = (
		<>
			<section
				aria-labelledby="payroll-completeness-heading"
				className="border-t border-border py-5"
			>
				<div className="flex flex-wrap items-center gap-2">
					<h2
						id="payroll-completeness-heading"
						className="text-sm font-semibold text-foreground"
					>
						Payroll completeness
					</h2>
					{!runQuery.isError && readiness && (
						<>
							<CompletenessState
								label={
									readiness.basis === 'legacy'
										? 'Historical'
										: readiness.basis === 'frozen'
											? 'Frozen'
											: 'Live'
								}
								dot={
									readiness.basis === 'legacy'
										? 'bg-muted-foreground'
										: readiness.basis === 'frozen'
											? 'bg-blue-500'
											: 'bg-primary'
								}
							/>
							{readiness.basis === 'live' && (
								<CompletenessState
									label={readiness.can_finalize ? 'Ready' : 'Blocked'}
									dot={readiness.can_finalize ? 'bg-green-600' : 'bg-amber-500'}
								/>
							)}
						</>
					)}
				</div>
				{runQuery.isError ? (
					<p
						role="alert"
						className="mt-2 flex flex-wrap items-center gap-2 text-sm text-red-700"
					>
						Completeness unavailable. Refresh before finalizing.
						<button
							type="button"
							onClick={() => runQuery.refetch()}
							className={blockerActionClass}
						>
							Retry
						</button>
					</p>
				) : !readiness ? (
					<p className="mt-2 text-sm text-muted-foreground">Checking…</p>
				) : readiness.basis === 'legacy' ? (
					<p className="mt-2 text-sm text-foreground">
						No saved roster; coverage cannot be verified.
					</p>
				) : readiness.basis === 'live' && problemRows.length > 0 ? (
					<ul className="mt-3 space-y-2">
						{problemRows.map((row) => (
							<li
								key={row.key}
								className="flex flex-wrap items-center gap-2 text-sm text-foreground"
							>
								<ExclamationCircleIcon
									aria-hidden="true"
									className="w-4 h-4 shrink-0 text-amber-600"
								/>
								<span>{row.label}</span>
								{row.action}
							</li>
						))}
					</ul>
				) : readiness.basis === 'live' && readiness.can_finalize ? (
					<>
						<div className="mt-3 flex items-center gap-2 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800">
							<CheckCircleIcon
								aria-hidden="true"
								className="w-4 h-4 shrink-0"
							/>
							Ready to finalize
						</div>
						<p className="mt-2 text-sm text-muted-foreground">
							All checks clear.
						</p>
					</>
				) : readiness.basis === 'frozen' ? (
					<>
						<h3
							id="payroll-payment-heading"
							className="mt-4 text-sm font-semibold text-foreground"
						>
							Payment
						</h3>
						{refreshingPayments ? (
							<p role="status">Updating payments…</p>
						) : summary?.is_paid ? (
							<div className="mt-2 text-sm font-medium text-foreground">
								Paid in full
							</div>
						) : (
							<>
								<div className="mt-2 text-sm text-foreground">
									{formatCurrency(summary.unpaid_net_pay)} unpaid ·{' '}
									{frozenPendingCount} employee
									{frozenPendingCount === 1 ? '' : 's'} pending
								</div>
								{regularPendingCount !== null && (
									<p className="mt-1 text-sm text-muted-foreground">
										{regularPendingCount > 0
											? `${formatCurrency(regularPayment.unpaid_net_pay)} of regular payment unpaid · ${regularPendingCount} pending`
											: 'Regular payment complete.'}
									</p>
								)}
								{deputationPendingCount > 0 && (
									<p className="mt-1 text-sm text-muted-foreground">
										{formatCurrency(deputationUnpaidNetPay)} deputation pay
										awaits separate payment after client receipt ·{' '}
										{deputationPendingCount} slip
										{deputationPendingCount === 1 ? '' : 's'}
									</p>
								)}
							</>
						)}
						<div className="mt-3 flex flex-wrap gap-2">
							{!summary?.is_paid && (
								<button
									type="button"
									onClick={() => changeView('accounting')}
									className="inline-flex h-9 items-center rounded-md bg-[#64126D] px-3 text-sm font-medium text-white transition-colors hover:bg-[#52105a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
								>
									Pay individually
								</button>
							)}
							<button
								type="button"
								onClick={() => changeView('employees')}
								className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
							>
								View employees
							</button>
						</div>
					</>
				) : null}
			</section>
		</>
	);

	const overtimePanel = (
		<PayrollOvertimePreview
			month={monthSlug}
			monthLabel={formatMonth(month)}
			members={readiness?.roster?.members ?? []}
		/>
	);

	const earningsPanel = (
		<MonthlyPayrollPreview
			month={month}
			members={(readiness?.roster?.members || []).map((member) => ({
				employee_id: member.employee_id,
				employee_code: member.employee_code,
				name: member.name,
			}))}
		/>
	);

	const accountingPanel = (
		<>
			<PayrollIncomeTaxEvidence
				month={month}
				members={(readiness?.roster?.members || []).map((member) => ({
					employee_id: member.employee_id,
					employee_code: member.employee_code,
					name: member.name,
				}))}
			/>
			<PayrollAdjustmentForm
				targetMonth={month}
				paidCount={summary?.paid_slips}
			/>
			{isLocked && isPaid && (
				<p role="status">All Payroll Slips for this month are paid.</p>
			)}
			{isLocked && !isPaid && (
				<PayrollIndividualPayment
					key={month}
					month={month}
					onRecorded={() => invalidateRunAndSlips(month)}
				/>
			)}
			{/* Separate deputation payout (#522): regular payment above never
			    pays deputation slips. The server releases each slip only on
			    full client receipt (zero-hour slips need none), and the
			    section re-reads its lists after recording, so the payout
			    cannot be sent twice from here. */}
			{isFinalized && (
				<DeputationPayout
					key={`deputation-payout-${month}`}
					month={month}
					onRecorded={() => invalidateRunAndSlips(month)}
				/>
			)}
		</>
	);

	return (
		<div className="min-h-screen min-w-0 bg-background text-foreground">
			<Navbar />

			<div className="w-full min-w-0 px-4 pb-8 pt-6 sm:px-6 lg:px-8">
				<header className="mb-4 flex flex-wrap items-center justify-between gap-3">
					<h1 className="text-2xl font-semibold text-foreground flex items-center gap-2">
						Payroll Run
						<span
							className={cn(
								'inline-flex rounded-full px-2.5 py-1 text-xs font-medium',
								runBadge.badge
							)}
						>
							{runBadge.label}
						</span>
					</h1>
					<div className="flex flex-wrap gap-4 text-sm font-medium text-primary">
						<Link
							href={`/admin/payroll/slips?${period}`}
							className="inline-flex items-center gap-1.5 hover:underline"
						>
							<DocumentTextIcon className="size-4" />
							Payroll Slips
						</Link>
						<Link
							href={`/admin/payroll/salary-profiles?stream=${stream}&date=${month}`}
							className="inline-flex items-center gap-1.5 hover:underline"
						>
							<UsersIcon className="size-4" />
							Salary Profiles
						</Link>
					</div>
				</header>
				<div className="mb-4 flex flex-wrap items-center justify-between gap-3">
					<div className="flex flex-wrap items-center gap-3">
						<PayrollPeriod {...filters} />
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<button
							onClick={() => setGenerateDialogOpen(true)}
							disabled={
								generateDialogBusy || generateMutation.isPending || isFinalized
							}
							title={
								isFinalized
									? 'The month is locked by its finalized Payroll Run'
									: undefined
							}
							className="inline-flex items-center h-9 px-3 bg-[#64126D] text-white rounded-md hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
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
							className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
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
									className="text-sm font-medium text-foreground"
								>
									Payment date:
								</label>
								<input
									id="payroll-payment-date"
									type="date"
									value={paymentDate}
									onChange={(e) => setPaymentDate(e.target.value)}
									className="px-3 py-2 border border-input rounded-md text-sm focus:ring-2 focus:ring-ring focus:border-ring"
								/>
								<button
									onClick={markMonthPaid}
									disabled={markPaidMutation.isPending || !paymentDate}
									className="inline-flex items-center h-9 px-3 bg-[#64126D] text-white rounded-md hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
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
								className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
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
							className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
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
							className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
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
				{/* Alerts */}
				{(error || readError) && (
					<div
						role="alert"
						className="mb-4 p-3 bg-red-50 border border-red-200 rounded-md flex items-center gap-2 text-red-700"
					>
						<ExclamationCircleIcon className="w-5 h-5 flex-shrink-0" />
						<span className="text-sm">{error || readError}</span>
					</div>
				)}

				<div className="grid grid-cols-2 gap-3 border-t border-border py-3 sm:grid-cols-3 lg:grid-cols-5">
					<div className="min-w-0 tabular-nums">
						<div className="text-base font-semibold text-foreground">
							{slips.length}
						</div>
						<div className="text-xs text-muted-foreground">Employees</div>
					</div>

					<div className="min-w-0 tabular-nums">
						<div className="text-base font-semibold text-foreground break-words">
							{formatCurrency(totalGross)}
						</div>
						<div className="text-xs text-muted-foreground">Total Gross</div>
					</div>

					<div className="min-w-0 tabular-nums">
						<div className="text-base font-semibold text-foreground break-words">
							{formatCurrency(totalDeductions)}
						</div>
						<div className="text-xs text-muted-foreground">Deductions</div>
					</div>

					<div className="min-w-0 tabular-nums">
						<div className="text-base font-semibold text-foreground break-words">
							{formatCurrency(totalNet)}
						</div>
						<div className="text-xs text-muted-foreground">Net Pay</div>
					</div>

					<div className="min-w-0 tabular-nums col-span-2 sm:col-span-1">
						<div className="text-base font-semibold flex flex-wrap items-baseline gap-x-2">
							{refreshingPayments ? (
								<span className="text-muted-foreground">Updating…</span>
							) : slips.length === 0 ? (
								<span className="text-muted-foreground">—</span>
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
						<div className="text-xs text-muted-foreground">Payment</div>
					</div>
				</div>

				<div id="payroll-draft-review">
					<PayrollDraftReview
						staleEmployees={staleEmployees}
						generationFailures={generationFailures}
						generationSummary={
							activeGenerationOutcome
								? {
										created: activeGenerationOutcome.created,
										skipped: activeGenerationOutcome.skipped,
										failed: activeGenerationOutcome.failed,
										monthLabel: formatMonth(month),
										streamLabel,
									}
								: null
						}
						onRegenerate={regenerateSlip}
						regeneratingEmployeeId={regeneratingEmployeeId}
						regenerateDisabled={isLocked || regenerateMutation.isPending}
					/>
				</div>

				<PayrollTabs
					label="Payroll Run"
					active={view}
					onChange={changeView}
					items={[
						{
							id: 'overview',
							label: PAYROLL_VIEWS.overview,
							content: overviewPanel,
						},
						{
							id: 'employees',
							label: PAYROLL_VIEWS.employees,
							content: (
								<>
									{/* Table */}
									<div className="mb-5 overflow-hidden rounded-xl border border-border bg-card">
										<div
											role="status"
											className="px-4 py-3 border-b border-border text-sm text-muted-foreground"
										>
											{loading
												? 'Loading Payroll Slips…'
												: `${slips.length} ${stream} ${slips.length === 1 ? 'employee' : 'employees'} · ${formatMonth(month)}`}
										</div>

										{loading ? (
											<div className="flex items-center justify-center py-12">
												<InlineSpinner className="w-8 h-8" />
											</div>
										) : slips.length === 0 ? (
											<div className="text-center py-12 text-muted-foreground">
												<p>
													No {stream} slips for {formatMonth(month)}.
												</p>
											</div>
										) : stream === 'payroll' ? (
											<>
												{missingCompanySheet && (
													<p
														role="alert"
														className="border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
													>
														Company sheet details missing for some rows.
														Refresh. Recorded Payroll Slip amounts are
														unchanged.
													</p>
												)}
												{companySheetMeta?.issues?.length > 0 && (
													<div
														role="status"
														className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
													>
														<p className="font-medium">
															Company sheet data needs review
														</p>
														<ul className="mt-1 list-disc space-y-1 pl-5">
															{companySheetMeta.issues.map((issue, index) => (
																<li key={`${issue.code}-${index}`}>
																	{issue.message}
																</li>
															))}
														</ul>
													</div>
												)}
												{companySheetRows.length > 0 && (
													<PayrollCompanySheetGrid
														rows={companySheetRows}
														period={period}
													/>
												)}
											</>
										) : (
											<div className="overflow-x-auto">
												<table className="w-full text-sm">
													<thead className="bg-muted border-b border-border">
														<tr>
															<th className="px-3 py-3 text-left font-semibold text-foreground sticky left-0 bg-muted z-10">
																#
															</th>
															<th className="px-3 py-3 text-left font-semibold text-foreground sticky left-8 bg-muted z-10 min-w-[160px]">
																Employee
															</th>
															<th className="px-3 py-3 text-left font-semibold text-foreground min-w-[100px]">
																Department
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Days
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Present
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																Hrs Logged
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Rate/Hr
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Basic
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																HRA
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																DA
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Conveyance
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Call Allow
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Other Allow
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Bonus
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Incentive
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																OT Amount
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Adjustments
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px] bg-green-50">
																Gross
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																PF
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																ESIC
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[60px]">
																PT
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																MLWF
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[70px]">
																TDS
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Retention
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																LOP
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Loan
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[80px]">
																Advance
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px]">
																Other Ded.
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[90px] bg-red-50">
																Deductions
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[100px] bg-green-100 sticky right-0 z-10">
																Net Pay
															</th>
															<th className="px-3 py-3 text-right font-semibold text-foreground min-w-[100px]">
																Employer Cost
															</th>
															<th className="px-3 py-3 text-center font-semibold text-foreground min-w-[80px]">
																Status
															</th>
														</tr>
													</thead>
													<tbody className="divide-y divide-border">
														{slips.map((slip, idx) => (
															<tr key={slip.id} className="hover:bg-muted">
																<td className="px-3 py-3 text-muted-foreground sticky left-0 bg-card z-10">
																	{idx + 1}
																</td>
																<td className="px-3 py-3 sticky left-8 bg-card z-10">
																	<Link
																		href={`/admin/payroll/slips/${slip.id}?from=run&${period}`}
																		className="font-medium text-foreground hover:text-primary hover:underline"
																	>
																		{slip.employee_name}
																	</Link>
																	<div className="text-xs text-muted-foreground">
																		{slip.employee_code}{' '}
																		<Link
																			className="ml-2 font-medium text-primary underline underline-offset-2"
																			href={`/admin/payroll/slips/${slip.id}?from=run&${period}`}
																		>
																			View slip
																			<span className="sr-only">
																				{' '}
																				for {slip.employee_name}
																			</span>
																		</Link>
																	</div>
																</td>
																<td className="px-3 py-3 text-muted-foreground">
																	{slip.department || '-'}
																</td>
																<td className="px-3 py-3 text-right text-muted-foreground">
																	{slip.standard_working_days || 0}
																</td>
																<td className="px-3 py-3 text-right text-muted-foreground">
																	{slip.payable_days ||
																		slip.standard_working_days ||
																		0}
																</td>
																<td className="px-3 py-3 text-right text-muted-foreground">
																	{slip.logged_hours || 0}
																</td>
																<td className="px-3 py-3 text-right text-muted-foreground">
																	{slip.hourly_rate
																		? formatCurrency(slip.hourly_rate)
																		: '—'}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(calcBasic(slip))}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.hra)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(calcDa(slip))}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.conveyance)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.call_allowance)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.other_allowances)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.bonus)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(slip.incentive)}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(calcOvertime(slip))}
																</td>
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(calcAdjustment(slip))}
																</td>
																<td className="px-3 py-3 text-right font-semibold text-foreground bg-green-50">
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
																	<div>{formatCurrency(slip.tds)}</div>
																	{(() => {
																		const rounding = tdsRoundingDetail(slip);
																		if (
																			!rounding ||
																			Math.abs(
																				rounding.unrounded - rounding.applied
																			) < 0.005
																		) {
																			return null;
																		}
																		return (
																			<div className="text-[11px] font-normal text-muted-foreground">
																				calculated{' '}
																				{formatCurrency(rounding.unrounded)}
																			</div>
																		);
																	})()}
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
																<td className="px-3 py-3 text-right text-foreground">
																	{formatCurrency(calcEmployerCost(slip))}
																</td>
																<td className="px-3 py-3 text-center">
																	<span
																		className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${paymentStatusBadge(slip.payment_status).badge}`}
																	>
																		{
																			paymentStatusBadge(slip.payment_status)
																				.label
																		}
																	</span>
																</td>
															</tr>
														))}
													</tbody>
													<tfoot className="bg-muted border-t-2 border-border">
														<tr className="font-bold">
															<td
																colSpan="3"
																className="px-3 py-3 text-right text-foreground sticky left-0 bg-muted z-10"
															>
																TOTALS:
															</td>
															<td colSpan="2" className="px-3 py-3"></td>
															<td className="px-3 py-3 text-right text-foreground">
																{totalHours}
															</td>
															<td className="px-3 py-3"></td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(sumBy(calcBasic))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(columnTotal('hra'))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(sumBy(calcDa))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(columnTotal('conveyance'))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(columnTotal('call_allowance'))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(
																	columnTotal('other_allowances')
																)}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(columnTotal('bonus'))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(columnTotal('incentive'))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(sumBy(calcOvertime))}
															</td>
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(sumBy(calcAdjustment))}
															</td>
															<td className="px-3 py-3 text-right text-foreground bg-green-50">
																{formatCurrency(totalGross)}
															</td>
															<td className="px-3 py-3 text-right text-red-600">
																{formatCurrency(columnTotal('pf_employee'))}
															</td>
															<td className="px-3 py-3 text-right text-red-600">
																{formatCurrency(columnTotal('esic_employee'))}
															</td>
															<td className="px-3 py-3 text-right text-red-600">
																{formatCurrency(sumBy((s) => components(s).pt))}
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
															<td className="px-3 py-3 text-right text-foreground">
																{formatCurrency(sumBy(calcEmployerCost))}
															</td>
															<td></td>
														</tr>
													</tfoot>
												</table>
											</div>
										)}
									</div>

									{/* Whole-month roster review (issue #506): both streams, employment
				    dates, partial months and named blockers. It receives no stream
				    filter, so the Payroll/Contract toggle below cannot hide a
				    readiness problem in the other stream. */}
									<PayrollRunRoster
										readiness={readiness}
										monthLabel={formatMonth(month)}
										onGenerateSlip={generateSlip}
										onRegenerateSlip={regenerateRosterSlip}
										generateDisabled={
											isLocked ||
											generateSlipMutation.isPending ||
											generateMutation.isPending
										}
										regenerateDisabled={
											isLocked || regenerateMutation.isPending
										}
										generatingEmployeeId={generatingEmployeeId}
										regeneratingEmployeeId={regeneratingEmployeeId}
									/>

									{/* Calculation snapshot inspection (issue #510): the recorded
				    terms, time evidence, components and totals one Payroll Slip
				    was priced from — read back, never recomputed. */}
									{slips.length > 0 && (
										<section
											aria-labelledby="payroll-calculation-snapshot-heading"
											className="border-t border-border py-5"
										>
											<div className="flex flex-wrap items-center gap-3">
												<h2
													id="payroll-calculation-snapshot-heading"
													className="text-sm font-semibold text-foreground"
												>
													Calculation snapshot
												</h2>
												<label
													htmlFor="payroll-snapshot-slip"
													className="text-sm font-medium text-foreground"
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
													className="max-w-full px-3 py-1.5 border border-input rounded-md text-sm focus:ring-2 focus:ring-ring focus:border-ring"
												>
													{slips.map((slip) => (
														<option key={slip.id} value={slip.id}>
															{slip.employee_name}
															{slip.employee_code
																? ` (${slip.employee_code})`
																: ''}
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
								</>
							),
						},
						{
							id: 'daily-overtime',
							label: PAYROLL_VIEWS['daily-overtime'],
							content: overtimePanel,
						},
						{
							id: 'monthly-earnings',
							label: PAYROLL_VIEWS['monthly-earnings'],
							content: earningsPanel,
						},
						{
							id: 'accounting',
							label: PAYROLL_VIEWS.accounting,
							content: accountingPanel,
						},
					]}
				/>
				{generateDialogOpen && (
					<PayrollGenerateDialog
						open
						monthLabel={formatMonth(month)}
						stream={stream}
						streamLabel={streamLabel}
						candidates={bonusCandidates}
						busy={generateDialogBusy || generateMutation.isPending}
						onCancel={() => {
							if (!generateDialogBusy && !generateMutation.isPending) {
								setGenerateDialogOpen(false);
							}
						}}
						onConfirm={generateSlips}
					/>
				)}
				{pendingConfirm?.payment && (
					<PayrollPaymentConfirmation
						{...pendingConfirm.payment}
						busy={confirmBusy}
						onCancel={closeConfirm}
						onConfirm={runConfirm}
					/>
				)}
				<Modal
					open={!!pendingConfirm && !pendingConfirm.payment}
					onClose={closeConfirm}
					title={pendingConfirm?.title}
					size="md"
					dismissible={!confirmBusy}
					footer={
						<>
							<button
								type="button"
								onClick={closeConfirm}
								disabled={confirmBusy}
								className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								Cancel
							</button>
							<button
								type="button"
								onClick={runConfirm}
								disabled={confirmBusy}
								className={
									pendingConfirm?.danger
										? 'inline-flex h-9 items-center rounded-md bg-red-700 px-3 text-sm font-medium text-white transition-colors hover:bg-red-800 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
										: 'inline-flex h-9 items-center rounded-md bg-[#64126D] px-3 text-sm font-medium text-white transition-colors hover:bg-[#52105a] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
								}
							>
								{pendingConfirm?.confirmLabel}
							</button>
						</>
					}
				>
					<div className="space-y-2 text-sm text-foreground">
						{(pendingConfirm?.body ?? []).map((line, index) => (
							<p key={index}>{line}</p>
						))}
					</div>
				</Modal>
			</div>
		</div>
	);
}
