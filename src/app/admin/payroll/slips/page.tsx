'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { ArrowLeft, FileText, Search } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import { useSessionRBAC } from '@/utils/client-rbac';
import {
	PayrollPeriod,
	usePayrollPeriod,
} from '@/components/payroll/PayrollPeriod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
	Table,
	TableHeader,
	TableHead,
	TableBody,
	TableRow,
	TableCell,
} from '@/components/ui/table';
import { apiGet } from '@/lib/api-client';
import { formatCurrency, formatMonth } from '@/lib/format';
import { paymentStatusBadge } from '@/lib/payment-status';
import { cn } from '@/lib/cn';

interface Slip {
	id: number;
	employee_name: string | null;
	employee_code: string | null;
	total_earnings: number;
	total_deductions: number;
	net_pay: number;
	payment_status: string | null;
}

function SlipDirectory() {
	const filters = usePayrollPeriod();
	const { month, stream, q, period, directory, change } = filters;
	const { loading, user, can } = useSessionRBAC();
	const allowed = Boolean(user?.is_super_admin) || can('payroll', 'read');
	const query = useQuery({
		queryKey: ['payroll', 'slip-directory', month, stream],
		enabled: !loading && allowed,
		queryFn: async () => {
			const result = await apiGet<{
				success: boolean;
				data: Slip[];
				error?: string;
			}>('/api/payroll/slips', { month: `${month}-01`, salary_type: stream });
			if (!result.success)
				throw new Error(result.error || 'Could not load payroll slips.');
			return result.data;
		},
	});
	const search = q.trim().toLowerCase();
	const rows = search
		? query.data?.filter((row) =>
				`${row.employee_name ?? ''} ${row.employee_code ?? ''}`
					.toLowerCase()
					.includes(search)
			)
		: query.data;
	const run = `/admin/payroll?${period}`;
	if (loading) return <p role="status">Checking payroll access…</p>;
	if (!allowed)
		return <p role="alert">You don’t have permission to view payroll slips.</p>;
	return (
		<>
			<header className="mb-5 flex flex-wrap items-center justify-between gap-3">
				<h1 className="text-2xl font-semibold">Payroll Slips</h1>
				<Link
					href={run}
					className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted"
				>
					<ArrowLeft className="size-4" />
					Payroll Run
				</Link>
			</header>
			<section
				aria-label="Payroll slips"
				className="min-w-0 rounded-xl border border-border bg-card"
			>
				<div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
					<PayrollPeriod {...filters} />
					<label className="relative min-w-0 grow sm:ml-auto sm:max-w-xs">
						<Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
						<Input
							type="search"
							aria-label="Search employees"
							placeholder="Employee name or code"
							className="h-9 pl-9"
							value={q}
							onChange={(event) => change('q', event.target.value)}
						/>
					</label>
				</div>
				{query.isError ? (
					<div
						role="alert"
						className="flex flex-wrap items-center justify-center gap-3 p-6"
					>
						{query.error.message}
						<Button variant="outline" onClick={() => query.refetch()}>
							Retry
						</Button>
					</div>
				) : query.isPending ? (
					<p role="status" className="p-6 text-center text-muted-foreground">
						Loading payroll slips…
					</p>
				) : !rows?.length ? (
					<div className="flex flex-col items-center gap-3 px-4 py-10 text-center text-sm">
						<p role="status">
							{query.data.length
								? 'No employees match this search.'
								: `No ${stream} slips for ${formatMonth(`${month}-01`)}.`}
						</p>
						{query.data.length ? (
							<Button variant="outline" onClick={() => change('q', '')}>
								Clear search
							</Button>
						) : (
							<Link
								className="font-medium text-primary underline underline-offset-4"
								href={run}
							>
								Open Payroll Run
							</Link>
						)}
					</div>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Employee</TableHead>
								<TableHead className="hidden text-right lg:table-cell">
									Gross
								</TableHead>
								<TableHead className="hidden text-right lg:table-cell">
									Deductions
								</TableHead>
								<TableHead className="text-right">Net pay</TableHead>
								<TableHead className="hidden sm:table-cell">Payment</TableHead>
								<TableHead className="hidden sm:table-cell">
									<span className="sr-only">Slip</span>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((slip) => {
								const status = paymentStatusBadge(slip.payment_status);
								const link = (
									<Link
										href={`/admin/payroll/slips/${slip.id}?from=slips&${directory}`}
										className="inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-md text-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
									>
										<FileText className="size-4" />
										View slip
										<span className="sr-only">
											{' '}
											for {slip.employee_name || slip.employee_code}
										</span>
									</Link>
								);
								return (
									<TableRow key={slip.id}>
										<TableCell className="max-w-48 whitespace-normal [overflow-wrap:anywhere]">
											<div className="font-medium">
												{slip.employee_name || '—'}
											</div>
											<div className="text-xs text-muted-foreground">
												{slip.employee_code}
											</div>
											<div className="sm:hidden">{link}</div>
										</TableCell>
										<TableCell className="hidden text-right tabular-nums lg:table-cell">
											{formatCurrency(slip.total_earnings)}
										</TableCell>
										<TableCell className="hidden text-right tabular-nums lg:table-cell">
											{formatCurrency(slip.total_deductions)}
										</TableCell>
										<TableCell className="text-right font-semibold tabular-nums">
											{formatCurrency(slip.net_pay)}
											<span className="block text-xs font-normal capitalize text-muted-foreground sm:hidden">
												{status.label}
											</span>
										</TableCell>
										<TableCell className="hidden sm:table-cell">
											<span
												className={cn(
													'inline-flex rounded-full px-2 py-0.5 text-xs font-medium capitalize',
													status.badge
												)}
											>
												{status.label}
											</span>
										</TableCell>
										<TableCell className="hidden text-right sm:table-cell">
											{link}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</section>
		</>
	);
}

export default function PayrollSlipsPage() {
	return (
		<>
			<Navbar />
			<div className="min-w-0 px-4 pb-8 pt-6 text-foreground sm:px-6 lg:px-8">
				<Suspense fallback={<p role="status">Loading payroll slips…</p>}>
					<SlipDirectory />
				</Suspense>
			</div>
		</>
	);
}
