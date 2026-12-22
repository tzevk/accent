'use client';

import { useId, useState } from 'react';
import {
	useMutation,
	useQuery,
	useQueryClient,
	keepPreviousData,
} from '@tanstack/react-query';
import toast from 'react-hot-toast';

import AccessGuard from '@/components/AccessGuard';
import Navbar from '@/components/Navbar';
import Modal from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { FieldGroup, Input, Select } from '@/components/ui/form-fields';
import {
	Table,
	TableHeader,
	TableBody,
	TableHead,
	TableRow,
	TableCell,
	TableEmpty,
} from '@/components/ui/table';
import { apiGet, apiPut, apiSend } from '@/lib/api-client';
import { currentLeaveYear } from '@/lib/leave-year';

interface Allowance {
	total: number;
	used: number;
	remaining: number;
}

interface EmployeeAllowance {
	employee_id: number;
	employee_code: string;
	employee_name: string;
	paid: Allowance;
	earned: Allowance;
}

interface AllowancesResponse {
	success: boolean;
	data: {
		year: number;
		paid_default: number;
		employees: EmployeeAllowance[];
	};
}

const COLUMN_COUNT = 8;

function PaidLeaveDefaultForm({ current }: { current: number }) {
	const queryClient = useQueryClient();
	const inputId = useId();
	const [days, setDays] = useState(String(current));
	const mutation = useMutation({
		mutationFn: () =>
			apiSend('/api/leaves/allowances', 'PATCH', { paid_days: Number(days) }),
		onSuccess: () => {
			toast.success('Yearly Paid Leave updated');
			queryClient.invalidateQueries({ queryKey: ['leaves'] });
		},
	});
	const unchanged = days === '' || Number(days) === current;

	return (
		<form
			className="rounded-xl border border-border bg-card p-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (!unchanged) mutation.mutate();
			}}
		>
			<div className="flex flex-wrap items-end gap-3">
				<FieldGroup
					label="Paid Leave per year (days)"
					htmlFor={inputId}
					className="w-56"
				>
					<Input
						id={inputId}
						type="number"
						min={0}
						max={365}
						step="0.5"
						required
						value={days}
						onChange={(event) => setDays(event.target.value)}
					/>
				</FieldGroup>
				<Button
					type="submit"
					disabled={unchanged || mutation.isPending}
					loading={mutation.isPending}
				>
					Save yearly total
				</Button>
			</div>
			<p className="mt-2 text-xs text-muted-foreground">
				Applies to everyone from the current financial year. Employees with
				their own total keep it. People who join during the year get a share for
				the months left until March.
			</p>
			{mutation.error ? (
				<p role="alert" className="mt-2 text-xs font-medium text-red-700">
					{mutation.error.message}
				</p>
			) : null}
		</form>
	);
}

function EditAllowanceForm({
	employee,
	year,
	onDone,
}: {
	employee: EmployeeAllowance;
	year: number;
	onDone: () => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const [paid, setPaid] = useState(String(employee.paid.total));
	const [earned, setEarned] = useState(String(employee.earned.total));
	const mutation = useMutation({
		mutationFn: () =>
			apiPut('/api/leaves/allowances', {
				employee_id: employee.employee_id,
				year,
				paid_days: Number(paid),
				earned_days: Number(earned),
			}),
		onSuccess: () => {
			toast.success(`Leave updated for ${employee.employee_name}`);
			queryClient.invalidateQueries({ queryKey: ['leaves'] });
			onDone();
		},
	});

	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				mutation.mutate();
			}}
		>
			<p className="text-sm text-muted-foreground">
				{employee.employee_name} · Apr {year} – Mar {year + 1}
			</p>
			<FieldGroup
				label="Paid Leave (days)"
				htmlFor={`${formId}-paid`}
				hint={`${employee.paid.used} already used`}
				required
			>
				<Input
					id={`${formId}-paid`}
					type="number"
					min={employee.paid.used}
					max={365}
					step="0.5"
					required
					value={paid}
					onChange={(event) => setPaid(event.target.value)}
				/>
			</FieldGroup>
			<FieldGroup
				label="Earned Leave (days)"
				htmlFor={`${formId}-earned`}
				hint={`${employee.earned.used} already used`}
				required
			>
				<Input
					id={`${formId}-earned`}
					type="number"
					min={employee.earned.used}
					max={365}
					step="0.5"
					required
					value={earned}
					onChange={(event) => setEarned(event.target.value)}
				/>
			</FieldGroup>
			{mutation.error ? (
				<p role="alert" className="text-xs font-medium text-red-700">
					{mutation.error.message}
				</p>
			) : null}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="outline"
					onClick={onDone}
					disabled={mutation.isPending}
				>
					Cancel
				</Button>
				<Button
					type="submit"
					disabled={mutation.isPending}
					loading={mutation.isPending}
				>
					Save
				</Button>
			</div>
		</form>
	);
}

function LeaveAllowances() {
	const thisYear = currentLeaveYear();
	const [year, setYear] = useState(thisYear);
	const [search, setSearch] = useState('');
	const [editing, setEditing] = useState<EmployeeAllowance | null>(null);
	const yearId = useId();
	const searchId = useId();

	const query = useQuery({
		queryKey: ['leaves', 'allowances', year],
		queryFn: () =>
			apiGet<AllowancesResponse>('/api/leaves/allowances', { year }),
		placeholderData: keepPreviousData,
	});
	const data = query.data?.data;
	const term = search.trim().toLowerCase();
	const employees = (data?.employees ?? []).filter((employee) =>
		`${employee.employee_name} ${employee.employee_code}`
			.toLowerCase()
			.includes(term)
	);

	return (
		<div className="min-h-screen bg-background">
			<Navbar />
			<div className="mx-auto w-full max-w-6xl space-y-4 px-4 pb-6 pt-6">
				<header>
					<h1 className="text-2xl font-bold text-foreground">
						Leave Allowances
					</h1>
					<p className="mt-0.5 text-sm text-muted-foreground">
						Set yearly Paid Leave and give employees Earned Leave. A leave year
						runs from April to March.
					</p>
				</header>

				{data ? (
					<PaidLeaveDefaultForm
						key={data.paid_default}
						current={data.paid_default}
					/>
				) : null}

				<div className="flex flex-wrap items-end gap-3">
					<FieldGroup label="Financial year" htmlFor={yearId} className="w-56">
						<Select
							id={yearId}
							value={year}
							onChange={(event) => setYear(Number(event.target.value))}
						>
							{[thisYear + 1, thisYear, thisYear - 1].map((option) => (
								<option key={option} value={option}>
									Apr {option} – Mar {option + 1}
								</option>
							))}
						</Select>
					</FieldGroup>
					<FieldGroup
						label="Find employee"
						htmlFor={searchId}
						className="w-full sm:w-72"
					>
						<Input
							id={searchId}
							type="search"
							placeholder="Name or code"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
						/>
					</FieldGroup>
				</div>

				<div className="overflow-x-auto rounded-xl border border-border bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Employee</TableHead>
								<TableHead className="text-right">Paid total</TableHead>
								<TableHead className="text-right">Paid used</TableHead>
								<TableHead className="text-right">Paid left</TableHead>
								<TableHead className="text-right">Earned total</TableHead>
								<TableHead className="text-right">Earned used</TableHead>
								<TableHead className="text-right">Earned left</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{query.isLoading ? (
								<TableEmpty colSpan={COLUMN_COUNT}>
									Loading leave allowances…
								</TableEmpty>
							) : query.isError ? (
								<TableEmpty colSpan={COLUMN_COUNT}>
									<span role="alert" className="text-red-700">
										{query.error.message}
									</span>{' '}
									<Button
										variant="outline"
										size="sm"
										onClick={() => query.refetch()}
									>
										Retry
									</Button>
								</TableEmpty>
							) : employees.length === 0 ? (
								<TableEmpty colSpan={COLUMN_COUNT}>
									No employees found.
								</TableEmpty>
							) : (
								employees.map((employee) => (
									<TableRow key={employee.employee_id}>
										<TableCell className="whitespace-nowrap font-medium text-foreground">
											{employee.employee_name}
											<span className="ml-1.5 text-xs font-normal text-muted-foreground">
												{employee.employee_code}
											</span>
										</TableCell>
										{[employee.paid, employee.earned].flatMap(
											(allowance, group) =>
												[
													allowance.total,
													allowance.used,
													allowance.remaining,
												].map((value, column) => (
													<TableCell
														key={`${group}-${column}`}
														className="text-right tabular-nums"
													>
														{value}
													</TableCell>
												))
										)}
										<TableCell className="text-right">
											<Button
												variant="outline"
												size="sm"
												aria-label={`Edit leave for ${employee.employee_name}`}
												disabled={query.isPlaceholderData}
												onClick={() => setEditing(employee)}
											>
												Edit
											</Button>
										</TableCell>
									</TableRow>
								))
							)}
						</TableBody>
					</Table>
				</div>
			</div>

			<Modal
				open={editing !== null}
				onClose={() => setEditing(null)}
				title="Edit leave allowance"
				size="sm"
			>
				{editing ? (
					<EditAllowanceForm
						key={editing.employee_id}
						employee={editing}
						year={year}
						onDone={() => setEditing(null)}
					/>
				) : null}
			</Modal>
		</div>
	);
}

export default function LeaveAllowancesPage() {
	return (
		<AccessGuard resource="leaves" permission="update" fallback={undefined}>
			<LeaveAllowances />
		</AccessGuard>
	);
}
