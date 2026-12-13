/**
 * PayrollIncomeTaxEvidence — HR entry for one employee's income-tax
 * evidence for a tax period (issue #512), rendered beside the previews on
 * the admin payroll page.
 *
 * The figures come from `GET /api/payroll/income-tax-evidence` (the
 * HR-reviewed opening row for the India tax period plus recorded prior
 * Payroll Slips summed into the openings). Saving posts the opening row
 * back (`POST`, `payroll:update`): blank amounts record a missing figure
 * and block the affected draft by name, while an explicit zero prices as
 * recorded evidence. This panel never prices a slip itself — generation
 * resolves the same figures server-side and saves the deduction, its
 * basis and an evidence fingerprint on the draft snapshot.
 *
 * The employee picker lists the whole-month roster members the page
 * already loaded, so the slips table's stream toggle cannot hide another
 * employee's missing evidence.
 */

'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import { formatCurrency } from '@/lib/format';

export interface IncomeTaxEvidenceMemberOption {
	employee_id: number;
	employee_code?: string;
	name: string;
}

export interface PayrollIncomeTaxEvidenceProps {
	/** Payroll month as YYYY-MM-01 or YYYY-MM. */
	month: string;
	members?: readonly IncomeTaxEvidenceMemberOption[];
}

interface FigureState {
	state: 'explicit' | 'missing' | 'unavailable';
	amount?: number;
}

interface TaxEvidenceData {
	employee_id: number;
	month: string;
	tax_period_start: string;
	evidence_engaged: boolean;
	opening: {
		tax_slab_name: string | null;
		opening_taxable_earnings: number | null;
		opening_tax_deducted: number | null;
		other_incomes: number | null;
		tds_exempt?: boolean;
		opening_through_month: string | null;
		note: string | null;
		recorded_by: number | null;
	} | null;
	opening_taxable_earnings: FigureState | null;
	opening_tax_deducted: FigureState | null;
	other_incomes: FigureState | null;
	tax_slab_name: string | null;
	prior_slips: Array<{
		month: string;
		tds: number | null;
		taxable_earnings: number | null;
	}>;
	missing_history_months: string[];
	unavailable: boolean;
	slabs: Array<{ name: string; effective_from: string }>;
}

const inputClassName =
	'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function amountText(value: number | null): string {
	return value === null ? '' : String(value);
}

function figureLabel(figure: FigureState | null): string {
	if (!figure) return 'Not recorded';
	if (figure.state === 'explicit') {
		return formatCurrency(figure.amount ?? 0);
	}
	return figure.state === 'unavailable' ? 'Unavailable' : 'Missing';
}

export function PayrollIncomeTaxEvidence({
	month,
	members = [],
}: PayrollIncomeTaxEvidenceProps) {
	const queryClient = useQueryClient();
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const selected =
		members.find((member) => member.employee_id === selectedId) ??
		members[0] ??
		null;

	const [taxSlabName, setTaxSlabName] = useState('');
	const [tdsExempt, setTdsExempt] = useState(false);
	const [openingTaxable, setOpeningTaxable] = useState('');
	const [openingDeducted, setOpeningDeducted] = useState('');
	const [otherIncomes, setOtherIncomes] = useState('');
	const [openingThrough, setOpeningThrough] = useState('');
	const [note, setNote] = useState('');
	const [savedMessage, setSavedMessage] = useState('');

	const evidenceQuery = useQuery({
		queryKey: [
			'payroll',
			'income-tax-evidence',
			month,
			selected?.employee_id,
		],
		enabled: selected !== null,
		queryFn: async (): Promise<TaxEvidenceData> => {
			const data = await apiGet<{ success: boolean; data?: TaxEvidenceData }>(
				'/api/payroll/income-tax-evidence',
				{ employee_id: selected!.employee_id, month }
			);
			if (!data.success || !data.data) {
				throw new Error('Income tax evidence failed to load');
			}
			return data.data;
		},
	});

	const evidence = evidenceQuery.data ?? null;

	useEffect(() => {
		setSavedMessage('');
		if (!evidence) return;
		setTaxSlabName(evidence.opening?.tax_slab_name ?? '');
		setTdsExempt(evidence.opening?.tds_exempt === true);
		setOpeningTaxable(amountText(evidence.opening?.opening_taxable_earnings ?? null));
		setOpeningDeducted(amountText(evidence.opening?.opening_tax_deducted ?? null));
		setOtherIncomes(amountText(evidence.opening?.other_incomes ?? null));
		setOpeningThrough(
			evidence.opening?.opening_through_month
				? evidence.opening.opening_through_month.slice(0, 7)
				: ''
		);
		setNote(evidence.opening?.note ?? '');
	}, [evidence]);

	const saveMutation = useMutation({
		mutationFn: async () => {
			const amount = (value: string): number | null =>
				value.trim() === '' ? null : Number(value);
			const data = await apiPost<{ success: boolean; data?: TaxEvidenceData }>(
				'/api/payroll/income-tax-evidence',
				{
					employee_id: selected!.employee_id,
					month,
					tax_slab_name: taxSlabName === '' ? null : taxSlabName,
					tds_exempt: tdsExempt,
					opening_taxable_earnings: amount(openingTaxable),
					opening_tax_deducted: amount(openingDeducted),
					other_incomes: amount(otherIncomes),
					opening_through_month:
						openingThrough === '' ? null : `${openingThrough}-01`,
					note: note.trim() === '' ? null : note.trim(),
				}
			);
			if (!data.success || !data.data) {
				throw new Error('Income tax evidence failed to save');
			}
			return data.data;
		},
		onSuccess: async () => {
			setSavedMessage('Income tax evidence saved for this tax period.');
			await queryClient.invalidateQueries({
				queryKey: ['payroll', 'income-tax-evidence', month],
			});
		},
	});

	return (
		<section
			aria-labelledby="payroll-income-tax-evidence-heading"
			className="mb-6 rounded-xl border border-border bg-card p-4 shadow-sm sm:p-5"
		>
			<div className="flex flex-wrap items-end justify-between gap-3">
				<div>
					<h2
						id="payroll-income-tax-evidence-heading"
						className="text-base font-semibold text-foreground"
					>
						Income tax evidence
					</h2>
					<p className="mt-1 max-w-2xl text-sm text-muted-foreground">
						Opening taxable earnings and tax deducted for the tax
						period, before recorded Payroll Slips. Leave a figure
						blank only when it is genuinely unknown — the affected
						draft stays blocked by name. Enter 0 when the figure is
						known to be zero.
					</p>
				</div>
				{members.length > 0 ? (
					<div className="min-w-52">
						<label
							htmlFor="income-tax-evidence-employee"
							className="mb-1 block text-xs font-medium text-muted-foreground"
						>
							Employee
						</label>
						<select
							id="income-tax-evidence-employee"
							value={selected?.employee_id ?? ''}
							onChange={(event) =>
								setSelectedId(Number(event.target.value))
							}
							className={inputClassName}
						>
							{members.map((member) => (
								<option
									key={member.employee_id}
									value={member.employee_id}
								>
									{member.name}
									{member.employee_code
										? ` (${member.employee_code})`
										: ''}
								</option>
							))}
						</select>
					</div>
				) : null}
			</div>

			{evidenceQuery.isPending && selected ? (
				<p className="mt-4 text-sm text-muted-foreground">
					Loading income tax evidence…
				</p>
			) : evidenceQuery.isError ? (
				<p className="mt-4 text-sm text-red-600">
					Income tax evidence could not be loaded.
				</p>
			) : evidence ? (
				<>
					<dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
						<div>
							<dt className="text-muted-foreground">Tax period</dt>
							<dd className="font-medium text-foreground">
								{evidence.tax_period_start}
							</dd>
						</div>
						<div>
							<dt className="text-muted-foreground">
								Opening taxable earnings (incl. recorded slips)
							</dt>
							<dd className="font-medium text-foreground">
								{figureLabel(evidence.opening_taxable_earnings)}
							</dd>
						</div>
						<div>
							<dt className="text-muted-foreground">
								Tax deducted till date (incl. recorded slips)
							</dt>
							<dd className="font-medium text-foreground">
								{figureLabel(evidence.opening_tax_deducted)}
							</dd>
						</div>
					</dl>

					{evidence.prior_slips.length > 0 ? (
						<p className="mt-2 text-sm text-muted-foreground">
							Recorded slips in this period:{' '}
							{evidence.prior_slips.map((slip) => slip.month).join(', ')}
						</p>
					) : null}

					{evidence.missing_history_months.length > 0 ? (
						<p className="mt-2 text-sm text-red-600" role="alert">
							No recorded slip or opening cover for{' '}
							{evidence.missing_history_months.join(', ')} — record
							opening figures through those months before
							generating this draft.
						</p>
					) : null}

					{evidence.unavailable ? (
						<p className="mt-2 text-sm text-red-600" role="alert">
							Income tax evidence is unavailable, so the affected
							draft cannot be priced yet.
						</p>
					) : null}

					<form
						className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2"
						onSubmit={(event) => {
							event.preventDefault();
							saveMutation.mutate();
						}}
					>
						<div>
							<label
								htmlFor="income-tax-evidence-slab"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Tax slab
							</label>
							<select
								id="income-tax-evidence-slab"
								value={taxSlabName}
								onChange={(event) => setTaxSlabName(event.target.value)}
								className={inputClassName}
							>
								<option value="">
									Covering regime for the tax period
								</option>
								{evidence.slabs.map((slab) => (
									<option key={slab.name} value={slab.name}>
										{slab.name} (from {slab.effective_from})
									</option>
								))}
							</select>
						</div>
						<div className="flex items-end gap-2 pb-2">
							<input
								id="income-tax-evidence-exempt"
								type="checkbox"
								checked={tdsExempt}
								onChange={(event) =>
									setTdsExempt(event.target.checked)
								}
								className="h-4 w-4"
							/>
							<label
								htmlFor="income-tax-evidence-exempt"
								className="text-sm text-foreground"
							>
								Reviewed exempt from income tax for this period
								(selecting a slab above overrides the exemption)
							</label>
						</div>
						<div>
							<label
								htmlFor="income-tax-evidence-through"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Opening figures cover through
							</label>
							<input
								id="income-tax-evidence-through"
								type="month"
								value={openingThrough}
								onChange={(event) =>
									setOpeningThrough(event.target.value)
								}
								className={inputClassName}
							/>
						</div>
						<div>
							<label
								htmlFor="income-tax-evidence-taxable"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Opening taxable earnings
							</label>
							<input
								id="income-tax-evidence-taxable"
								type="number"
								min="0"
								step="0.01"
								value={openingTaxable}
								onChange={(event) =>
									setOpeningTaxable(event.target.value)
								}
								className={inputClassName}
							/>
						</div>
						<div>
							<label
								htmlFor="income-tax-evidence-deducted"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Opening tax deducted
							</label>
							<input
								id="income-tax-evidence-deducted"
								type="number"
								min="0"
								step="0.01"
								value={openingDeducted}
								onChange={(event) =>
									setOpeningDeducted(event.target.value)
								}
								className={inputClassName}
							/>
						</div>
						<div>
							<label
								htmlFor="income-tax-evidence-other"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Other-source income
							</label>
							<input
								id="income-tax-evidence-other"
								type="number"
								min="0"
								step="0.01"
								value={otherIncomes}
								onChange={(event) =>
									setOtherIncomes(event.target.value)
								}
								className={inputClassName}
							/>
						</div>
						<div>
							<label
								htmlFor="income-tax-evidence-note"
								className="mb-1 block text-xs font-medium text-muted-foreground"
							>
								Note
							</label>
							<input
								id="income-tax-evidence-note"
								type="text"
								maxLength={500}
								value={note}
								onChange={(event) => setNote(event.target.value)}
								className={inputClassName}
							/>
						</div>
						<div className="flex items-center gap-3 sm:col-span-2">
							<button
								type="submit"
								disabled={saveMutation.isPending}
								className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
							>
								{saveMutation.isPending
									? 'Saving…'
									: 'Save income tax evidence'}
							</button>
							{savedMessage ? (
								<p className="text-sm text-green-700">{savedMessage}</p>
							) : null}
							{saveMutation.isError ? (
								<p className="text-sm text-red-600">
									Income tax evidence failed to save.
								</p>
							) : null}
						</div>
					</form>
				</>
			) : null}
		</section>
	);
}
