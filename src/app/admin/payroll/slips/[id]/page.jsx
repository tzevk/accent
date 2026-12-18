'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { usePayrollPeriod } from '@/components/payroll/PayrollPeriod';
import { Button } from '@/components/ui/button';
import Navbar from '@/components/Navbar';
import { InlineSpinner } from '@/components/LoadingSpinner';
import PayrollSlipDocument from '@/components/payroll/PayrollSlipDocument';
import { PayrollTabs } from '@/components/payroll/PayrollTabs';
import PayrollSlipDetails from '@/components/payroll/PayrollSlipDetails';
import { formatMonth } from '@/lib/format';
import { apiGet } from '@/lib/api-client';
import { downloadFile } from '@/lib/download';
import { payrollSlipPdfRequest } from '@/lib/payroll';
import { ArrowLeft, Download, Printer } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
/**
 * Single Payroll Slip — the focused inspect/print view for one slip id.
 * Reached from the Payroll Run dashboard's rows or the Payroll Slips
 * directory. The recorded slip is read in tabs (PayrollSlipDetails); the
 * printable document is PayrollSlipDocument, shown in Print Preview and
 * again in a print-only copy, so printing from any tab prints the slip.
 */
export default function PayrollSlipDetailPage() {
	return (
		<>
			<Navbar />
			<Suspense fallback={<p role="status">Loading payroll slip…</p>}>
				<SlipDetail />
			</Suspense>
		</>
	);
}
function SlipDetail() {
	const paramsFromList = useSearchParams();
	const { period, directory } = usePayrollPeriod();
	const fromDirectory = paramsFromList.get('from') === 'slips';
	const params = useParams();
	const slipId = params?.id;

	const [downloadError, setDownloadError] = useState('');
	const [downloading, setDownloading] = useState(false);
	const [activeTab, setActiveTab] = useState('details');

	const slipQuery = useQuery({
		queryKey: ['payroll', 'slip', slipId],
		// apiGet throws with the server's message, so a refusal reads the same
		// here as it does in the API's own tests. The endpoint answers a listing,
		// filtered down to this one id.
		queryFn: () => apiGet('/api/payroll/slips', { id: slipId }),
		enabled: !!slipId,
	});

	const slip = slipQuery.data?.data?.[0] ?? null;
	// An unknown id is a 200 with an empty list, not a failure, so "not found"
	// is this page's own reading of a successful query with no row in it.
	const loadError = slipQuery.isError
		? slipQuery.error?.message || 'Failed to load payroll slip'
		: slipQuery.isSuccess && !slip
			? 'Payroll slip not found'
			: '';
	const loading = slipQuery.isPending;
	const error = loadError || downloadError;

	const downloadPDF = async () => {
		try {
			setDownloading(true);
			setDownloadError('');

			const { url, filename } = payrollSlipPdfRequest(slip);
			await downloadFile(url, filename);
		} catch (err) {
			setDownloadError(err.message || 'Failed to export PDF');
		} finally {
			setDownloading(false);
		}
	};

	const fromRun = paramsFromList.get('from') === 'run';
	const back = fromDirectory
		? `/admin/payroll/slips?${directory}`
		: fromRun || paramsFromList.has('month')
			? `/admin/payroll?${period}&view=employees`
			: slip?.month
				? `/admin/payroll?month=${slip.month.slice(0, 7)}&stream=${slip.salary_context?.salary_type === 'contract' ? 'contract' : 'payroll'}&view=employees`
				: '/admin/payroll';
	return (
		<div className="mx-auto w-full min-w-0 max-w-5xl px-4 pb-10 pt-6 text-foreground sm:px-6 print:max-w-none print:p-0">
			<header className="mb-5 print:hidden">
				<Link
					href={back}
					className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
				>
					<ArrowLeft className="size-4" />
					Back to {fromDirectory ? 'Payroll Slips' : 'Payroll Run'}
				</Link>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="min-w-0">
						<h1 className="text-2xl font-semibold">Payroll Slip</h1>
						{slip && (
							<p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
								{slip.employee_name} · {formatMonth(slip.month)}
							</p>
						)}
					</div>
					{slip && (
						<div className="flex flex-wrap gap-2">
							<Button variant="outline" onClick={() => window.print()}>
								<Printer className="size-4" />
								Print
							</Button>
							<Button
								className="bg-[#64126D] text-white hover:bg-[#52105a]"
								onClick={downloadPDF}
								disabled={downloading}
							>
								{downloading ? (
									<InlineSpinner className="size-4" />
								) : (
									<Download className="size-4" />
								)}
								Download PDF
							</Button>
						</div>
					)}
				</div>
			</header>
			{error && (
				<div
					role="alert"
					className="mb-4 flex flex-wrap items-center gap-3 text-sm text-destructive print:hidden"
				>
					{error}
					{slipQuery.isError && (
						<Button variant="outline" onClick={() => slipQuery.refetch()}>
							Retry
						</Button>
					)}
				</div>
			)}
			{loading && (
				<p
					role="status"
					className="py-10 text-center text-sm text-muted-foreground"
				>
					Loading payroll slip…
				</p>
			)}
			{slip && (
				<>
					<div className="print:hidden">
						<PayrollTabs
							label="Payroll Slip"
							active={activeTab}
							onChange={setActiveTab}
							items={[
								{
									id: 'details',
									label: 'Details',
									content: <PayrollSlipDetails slip={slip} section="details" />,
								},
								{
									id: 'payment-days',
									label: 'Payment Days',
									content: (
										<PayrollSlipDetails slip={slip} section="payment-days" />
									),
								},
								{
									id: 'earnings-deductions',
									label: 'Earnings & Deductions',
									content: (
										<PayrollSlipDetails
											slip={slip}
											section="earnings-deductions"
										/>
									),
								},
								{
									id: 'net-pay-info',
									label: 'Net Pay Info',
									content: (
										<PayrollSlipDetails slip={slip} section="net-pay-info" />
									),
								},
								{
									id: 'print-preview',
									label: 'Print Preview',
									content: (
										<div
											className="overflow-x-auto print:overflow-visible"
											role="region"
											aria-label="Payroll slip document"
											tabIndex={0}
										>
											<PayrollSlipDocument slip={slip} />
										</div>
									),
								},
							]}
						/>
					</div>
					{/* Print-only copy: hidden on screen, so window.print() from any
					    tab prints the full document, not the open panel. */}
					<div
						className="hidden print:block"
						role="region"
						aria-label="Payroll slip document"
					>
						<PayrollSlipDocument slip={slip} />
					</div>
				</>
			)}
		</div>
	);
}
