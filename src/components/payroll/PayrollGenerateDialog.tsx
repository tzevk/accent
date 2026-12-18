/**
 * PayrollGenerateDialog — the explicit Generate confirmation with the
 * salary-sheet bonus option. The server prices a configured bonus only when
 * `include_bonus` is sent, and limits it to `bonus_employee_ids`; this dialog
 * lets HR opt in and choose exactly which employees receive their configured
 * bonus before generating. It never calculates a bonus itself.
 */

'use client';

import { useMemo, useState } from 'react';
import Modal from '@/components/ui/modal';
import { formatCurrency } from '@/lib/format';

export interface PayrollBonusCandidate {
	employee_id: number;
	employee_code: string;
	name: string;
	pay_stream: string;
	bonus: number;
}

export interface PayrollGenerateOptions {
	includeBonus: boolean;
	bonusEmployeeIds: number[];
}

export interface PayrollGenerateDialogProps {
	open: boolean;
	monthLabel: string;
	stream: 'payroll' | 'contract';
	streamLabel: string;
	candidates?: readonly PayrollBonusCandidate[];
	busy?: boolean;
	onCancel: () => void;
	onConfirm: (options: PayrollGenerateOptions) => void;
}

export function PayrollGenerateDialog({
	open,
	monthLabel,
	stream,
	streamLabel,
	candidates = [],
	busy = false,
	onCancel,
	onConfirm,
}: PayrollGenerateDialogProps) {
	const [includeBonus, setIncludeBonus] = useState(false);
	const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
	const [search, setSearch] = useState('');

	const streamCandidates = useMemo(
		() => candidates.filter((candidate) => candidate.pay_stream === stream),
		[candidates, stream]
	);
	const visibleCandidates = useMemo(() => {
		const query = search.trim().toLowerCase();
		if (query === '') return streamCandidates;
		return streamCandidates.filter((candidate) =>
			`${candidate.name} ${candidate.employee_code}`
				.toLowerCase()
				.includes(query)
		);
	}, [streamCandidates, search]);
	const selectedCount = selectedIds.size;
	const confirmDisabled = busy || (includeBonus && selectedCount === 0);

	const toggleCandidate = (employeeId: number) => {
		setSelectedIds((current) => {
			const next = new Set(current);
			if (next.has(employeeId)) next.delete(employeeId);
			else next.add(employeeId);
			return next;
		});
	};

	const selectVisible = () => {
		setSelectedIds((current) => {
			const next = new Set(current);
			for (const candidate of visibleCandidates) {
				next.add(candidate.employee_id);
			}
			return next;
		});
	};

	const clearSelected = () => setSelectedIds(new Set());

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!busy) onCancel();
			}}
			title={
				stream === 'contract'
					? 'Generate Contract Payroll Slips'
					: 'Generate Payroll Slips'
			}
			size="lg"
			dismissible={!busy}
			footer={
				<>
					<button
						type="button"
						onClick={onCancel}
						disabled={busy}
						className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						Cancel
					</button>
					<button
						type="button"
						onClick={() =>
							onConfirm({
								includeBonus,
								bonusEmployeeIds: includeBonus ? [...selectedIds] : [],
							})
						}
						disabled={confirmDisabled}
						className="inline-flex h-9 items-center rounded-md bg-[#64126D] px-3 text-sm font-medium text-white transition-colors hover:bg-[#52105a] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{busy ? 'Generating…' : 'Generate Payroll Slips'}
					</button>
				</>
			}
		>
			<div className="space-y-4 text-sm text-foreground">
				<p>
					Generate Payroll Slips for all {streamLabel} employees for{' '}
					{monthLabel}?
				</p>
				<div className="rounded-lg border border-border bg-muted/40 p-3">
					<label className="flex items-start gap-2">
						<input
							type="checkbox"
							checked={includeBonus}
							onChange={(event) => {
								const checked = event.target.checked;
								setIncludeBonus(checked);
								if (!checked) setSelectedIds(new Set());
							}}
							disabled={busy}
							className="mt-0.5 size-4 accent-[#64126D]"
						/>
						<span>
							<span className="font-medium">
								Include configured bonus for selected employees
							</span>
							<span className="mt-0.5 block text-xs text-muted-foreground">
								Employees not selected receive no bonus for this run.
							</span>
						</span>
					</label>

					{includeBonus && (
						<div className="mt-3 space-y-2">
							{streamCandidates.length === 0 ? (
								<p className="text-xs text-muted-foreground">
									No {streamLabel} employee has a positive configured bonus.
								</p>
							) : (
								<>
									<div className="flex flex-wrap items-center gap-2">
										<label htmlFor="payroll-bonus-search" className="sr-only">
											Search bonus-eligible employees
										</label>
										<input
											id="payroll-bonus-search"
											type="search"
											value={search}
											onChange={(event) => setSearch(event.target.value)}
											disabled={busy}
											placeholder="Search employee or code"
											className="min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
										/>
										<button
											type="button"
											onClick={selectVisible}
											disabled={busy || visibleCandidates.length === 0}
											className="rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
										>
											Select visible
										</button>
										<button
											type="button"
											onClick={clearSelected}
											disabled={busy || selectedCount === 0}
											className="rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
										>
											Clear
										</button>
									</div>
									<ul
										aria-label="Employees eligible for bonus"
										className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border bg-card"
									>
										{visibleCandidates.map((candidate) => {
											const checked = selectedIds.has(candidate.employee_id);
											return (
												<li key={candidate.employee_id}>
													<label className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-muted/50">
														<input
															type="checkbox"
															checked={checked}
															onChange={() =>
																toggleCandidate(candidate.employee_id)
															}
															disabled={busy}
															className="size-4 accent-[#64126D]"
														/>
														<span className="min-w-0 flex-1">
															<span className="block truncate font-medium">
																{candidate.name}
															</span>
															<span className="block text-xs text-muted-foreground">
																{candidate.employee_code}
															</span>
														</span>
														<span className="whitespace-nowrap tabular-nums">
															{formatCurrency(candidate.bonus)}
														</span>
													</label>
												</li>
											);
										})}
									</ul>
									<p className="text-xs text-muted-foreground">
										{selectedCount} employee
										{selectedCount === 1 ? '' : 's'} selected
										{selectedCount === 0
											? ' — select at least one to include bonus.'
											: '.'}
									</p>
								</>
							)}
						</div>
					)}
				</div>
			</div>
		</Modal>
	);
}
