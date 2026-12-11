'use client';

import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import {
	isCompletePayrollAgreementTerms,
	payrollAgreementTermsSchema,
	type PayrollAgreement,
	type PayrollAgreementComponent,
	type PayrollAgreementTerms,
} from '@/lib/payroll-agreement';
import {
	usePayrollAgreementCommand,
	usePayrollAgreements,
} from '@/hooks/usePayrollAgreements';

/**
 * Reviewed Payroll Agreements for one Employee (#501, ADR-0040).
 *
 * Previous Salary Profiles stay read-only in `employee_salary_profile`.
 * The copy action records them here as unreviewed agreements; only the
 * explicit reviewed terms entered in this panel can price future payroll.
 */

const FIELD_CLASS =
	'rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg border border-input bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

type ComponentDraft = {
	code: string;
	kind: PayrollAgreementComponent['kind'];
	amount: string;
	proration: PayrollAgreementComponent['proration'];
};

interface AgreementDraft {
	effectiveFrom: string;
	effectiveTo: string;
	payBasis: 'monthly' | 'hourly';
	payStream: 'payroll' | 'contract';
	hourlyWage: string;
	hourlyWageComponentCode: string;
	components: ComponentDraft[];
}

interface EditingAgreement {
	agreementId: number | null;
	target: { id: number; version: number } | null;
	datesLocked: boolean;
}

const EMPTY_COMPONENT: ComponentDraft = {
	code: '',
	kind: 'earning',
	amount: '',
	proration: 'payment_days',
};

const REFERENCE_CURRENCY: ReadonlyArray<readonly [string, string]> = [
	['employer_cost', 'Recorded employer cost'],
	['gross_salary', 'Recorded gross salary'],
	['gross', 'Recorded gross'],
	['hourly_rate', 'Recorded hourly rate'],
];

function nextMonthBoundary(): string {
	const now = new Date();
	const first = new Date(now.getFullYear(), now.getMonth() + 1, 1);
	const month = String(first.getMonth() + 1).padStart(2, '0');
	return `${first.getFullYear()}-${month}-01`;
}

function draftFromAgreement(
	agreement: PayrollAgreement,
	mode: 'edit' | 'revision'
): AgreementDraft {
	const terms = agreement.terms;
	return {
		effectiveFrom:
			mode === 'revision'
				? nextMonthBoundary()
				: (agreement.effectiveFrom ?? ''),
		effectiveTo: mode === 'revision' ? '' : (agreement.effectiveTo ?? ''),
		payBasis: terms?.payBasis ?? 'monthly',
		payStream: terms?.payStream ?? 'payroll',
		hourlyWage: terms?.payBasis === 'hourly' ? terms.hourlyWage : '',
		hourlyWageComponentCode:
			terms?.payBasis === 'hourly' ? (terms.hourlyWageComponentCode ?? '') : '',
		components: terms
			? terms.components.map((component) => ({ ...component }))
			: [],
	};
}

function agreementStatus(agreement: PayrollAgreement): string {
	if (!agreement.isEligible) return 'Ineligible';
	// Pre-feature hourly terms can carry a reviewer yet stay unresolved until
	// the hourly wage component is recorded.
	return agreement.terms &&
		isCompletePayrollAgreementTerms(agreement.terms) &&
		agreement.reviewedAt &&
		agreement.reviewedBy
		? 'Reviewed'
		: 'Unreviewed';
}

function referenceRows(agreement: PayrollAgreement) {
	if (!agreement.legacySnapshot) return [];
	const rows: Array<{ label: string; value: string }> = [];
	for (const [key, label] of REFERENCE_CURRENCY) {
		const value = agreement.legacySnapshot[key];
		if (value !== null && value !== undefined && value !== '') {
			rows.push({ label, value: formatCurrency(value) });
		}
	}
	const salaryType = agreement.legacySnapshot.salary_type;
	if (salaryType !== null && salaryType !== undefined && salaryType !== '') {
		rows.push({ label: 'Recorded Salary Type', value: String(salaryType) });
	}
	return rows;
}

export function PayrollAgreementsPanel({ employeeId }: { employeeId: number }) {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
	const query = usePayrollAgreements(employeeId);
	const command = usePayrollAgreementCommand(employeeId);
	const [editing, setEditing] = useState<EditingAgreement | null>(null);
	const [draft, setDraft] = useState<AgreementDraft | null>(null);
	const [formError, setFormError] = useState('');
	const [status, setStatus] = useState('');
	const [actionError, setActionError] = useState('');

	const agreements = query.data?.data.agreements ?? [];
	const canUpdate = query.data?.data.canUpdate ?? false;
	const busy = command.isPending;

	const beginEdit = (
		agreement: PayrollAgreement,
		mode: 'edit' | 'revision'
	) => {
		setDraft(draftFromAgreement(agreement, mode));
		setEditing({
			agreementId: agreement.id,
			target:
				mode === 'edit'
					? { id: agreement.id, version: agreement.version }
					: null,
			datesLocked: mode === 'edit' && agreement.terms !== null,
		});
		setFormError('');
		setActionError('');
		setStatus('');
	};

	const closeForm = () => {
		setEditing(null);
		setDraft(null);
		setFormError('');
	};

	const updateDraft = (patch: Partial<AgreementDraft>) => {
		setDraft((previous) => (previous ? { ...previous, ...patch } : previous));
		setFormError('');
	};

	const updateComponent = (
		index: number,
		field: keyof ComponentDraft,
		value: string
	) => {
		setDraft((previous) =>
			previous
				? {
						...previous,
						components: previous.components.map((component, i) =>
							i === index ? { ...component, [field]: value } : component
						),
					}
				: previous
		);
		setFormError('');
	};

	const copyPrevious = async () => {
		setActionError('');
		setStatus('');
		try {
			const result = await command.mutateAsync({
				operation: 'copy',
				employeeId,
			});
			if (result.operation === 'copy') {
				setStatus(
					result.copied > 0
						? `Copied ${result.copied} previous Salary Profile(s) as unreviewed Payroll Agreements.`
						: 'No new previous Salary Profiles to copy. Existing copies were kept unchanged.'
				);
			}
		} catch (error) {
			setActionError(
				error instanceof Error
					? error.message
					: 'Previous Salary Profiles could not be copied.'
			);
		}
	};

	const saveReview = async (event: FormEvent) => {
		event.preventDefault();
		if (!editing || !draft || busy) return;
		const candidate: PayrollAgreementTerms =
			draft.payBasis === 'hourly'
				? {
						payBasis: 'hourly',
						payStream: draft.payStream,
						hourlyWage: draft.hourlyWage,
						hourlyWageComponentCode: draft.hourlyWageComponentCode,
						components: draft.components,
					}
				: {
						payBasis: 'monthly',
						payStream: draft.payStream,
						components: draft.components,
					};
		const parsed = payrollAgreementTermsSchema.safeParse(candidate);
		if (!parsed.success) {
			setFormError(
				parsed.error.issues[0]?.message ?? 'Check the entered terms.'
			);
			return;
		}
		setActionError('');
		setStatus('');
		try {
			await command.mutateAsync({
				operation: 'review',
				employeeId,
				target: editing.target,
				effectiveFrom: draft.effectiveFrom,
				effectiveTo: draft.effectiveTo === '' ? null : draft.effectiveTo,
				terms: parsed.data,
			});
			closeForm();
			setStatus('Payroll agreement reviewed and saved.');
		} catch (error) {
			setActionError(
				error instanceof Error
					? error.message
					: 'Payroll agreement was not saved.'
			);
		}
	};

	return (
		<section
			aria-labelledby={`${prefix}-heading`}
			className="rounded-xl border border-border bg-card p-4"
		>
			<h2
				id={`${prefix}-heading`}
				className="text-lg font-semibold text-foreground"
			>
				Payroll Agreements
			</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				Copies of previous Salary Profiles start unreviewed. Their recorded
				values stay references here, not pay terms, until you review them.
			</p>

			{query.isPending && (
				<p role="status" className="mt-3 text-sm text-muted-foreground">
					Loading payroll agreements…
				</p>
			)}

			{query.isError && (
				<div
					role="alert"
					className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
				>
					<p>Payroll agreements could not be loaded.</p>
					<button
						type="button"
						onClick={() => void query.refetch()}
						className={cn(SECONDARY_BUTTON, 'mt-2')}
					>
						Retry
					</button>
				</div>
			)}

			{status && (
				<p
					role="status"
					className="mt-3 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800"
				>
					{status}
				</p>
			)}
			{actionError && (
				<p
					role="alert"
					className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
				>
					{actionError}
				</p>
			)}

			{query.data && (
				<>
					{canUpdate ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => void copyPrevious()}
							className={cn(PRIMARY_BUTTON, 'mt-3')}
						>
							{busy ? 'Working…' : 'Copy previous Salary Profiles'}
						</button>
					) : (
						<p className="mt-3 text-sm text-muted-foreground">
							Your role can read payroll agreements but cannot change them.
						</p>
					)}

					{agreements.length === 0 ? (
						<p className="mt-3 text-sm text-muted-foreground">
							No Payroll Agreements yet. Copy the previous Salary Profiles to
							start their review.
						</p>
					) : (
						<ul className="mt-4 space-y-3">
							{agreements.map((agreement) => {
								const references = referenceRows(agreement);
								return (
									<li
										key={agreement.id}
										className="rounded-lg border border-border p-3"
									>
										<div className="flex flex-wrap items-baseline justify-between gap-2">
											<h3 className="text-sm font-semibold text-foreground">
												Agreement #{agreement.id}
											</h3>
											<p className="text-xs font-medium text-muted-foreground">
												{agreementStatus(agreement)}
											</p>
										</div>
										<dl className="mt-2 space-y-1 text-sm">
											<div className="flex flex-wrap justify-between gap-2">
												<dt className="text-muted-foreground">Effective</dt>
												<dd className="font-medium text-foreground">
													{agreement.effectiveFrom ?? 'Not set'} →{' '}
													{agreement.effectiveTo ?? 'open'}
												</dd>
											</div>
											<div className="flex flex-wrap justify-between gap-2">
												<dt className="text-muted-foreground">Source</dt>
												<dd className="font-medium text-foreground">
													{agreement.legacyProfileId
														? `Copied from previous Salary Profile #${agreement.legacyProfileId}`
														: 'Entered in Payroll Agreements'}
												</dd>
											</div>
											{agreement.reviewedBy !== null &&
												agreement.reviewedAt && (
													<div className="flex flex-wrap justify-between gap-2">
														<dt className="text-muted-foreground">Reviewed</dt>
														<dd className="font-medium text-foreground">
															by user #{agreement.reviewedBy} at{' '}
															{agreement.reviewedAt}
														</dd>
													</div>
												)}
										</dl>

										{references.length > 0 && (
											<div className="mt-2">
												<p className="text-xs text-muted-foreground">
													Recorded references, not reviewed pay terms:
												</p>
												<dl className="mt-1 space-y-1 text-sm">
													{references.map((row) => (
														<div
															key={row.label}
															className="flex flex-wrap justify-between gap-2"
														>
															<dt className="text-muted-foreground">
																{row.label}
															</dt>
															<dd className="font-medium text-foreground">
																{row.value}
															</dd>
														</div>
													))}
												</dl>
											</div>
										)}

										{agreement.terms && (
											<div className="mt-2">
												<p className="text-xs text-muted-foreground">
													Reviewed terms:
												</p>
												<p className="mt-1 text-sm text-foreground">
													{agreement.terms.payBasis} basis ·{' '}
													{agreement.terms.payStream} stream
													{agreement.terms.payBasis === 'hourly' &&
														` · Agreed Hourly Wage ${formatCurrency(agreement.terms.hourlyWage)} · Hourly wage component ${agreement.terms.hourlyWageComponentCode ?? 'not recorded'}`}
												</p>
												{agreement.terms.components.length > 0 && (
													<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-foreground">
														{agreement.terms.components.map((component) => (
															<li key={component.code}>
																{component.code} ({component.kind}) —{' '}
																{formatCurrency(component.amount)} ·{' '}
																{component.proration === 'fixed'
																	? 'fixed amount'
																	: 'prorated by payment days'}
															</li>
														))}
													</ul>
												)}
											</div>
										)}

										{canUpdate && agreement.isEligible && (
											<div className="mt-3 flex flex-wrap gap-2">
												{agreement.terms ? (
													<>
														<button
															type="button"
															disabled={busy}
															onClick={() => beginEdit(agreement, 'edit')}
															className={SECONDARY_BUTTON}
														>
															Edit terms for agreement #{agreement.id}
														</button>
														<button
															type="button"
															disabled={busy}
															onClick={() => beginEdit(agreement, 'revision')}
															className={SECONDARY_BUTTON}
														>
															Record dated revision for agreement #
															{agreement.id}
														</button>
													</>
												) : (
													<button
														type="button"
														disabled={busy}
														onClick={() => beginEdit(agreement, 'edit')}
														className={PRIMARY_BUTTON}
													>
														Review agreement #{agreement.id}
													</button>
												)}
											</div>
										)}
										{!agreement.isEligible && (
											<p className="mt-2 text-xs text-muted-foreground">
												This copied agreement is inactive or cancelled in the
												previous table, so it cannot be reviewed.
											</p>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</>
			)}

			{editing && draft && (
				<form
					aria-labelledby={`${prefix}-form-heading`}
					onSubmit={saveReview}
					className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
				>
					<h3
						id={`${prefix}-form-heading`}
						className="text-base font-semibold text-foreground"
					>
						{editing.target
							? `Review agreement #${editing.agreementId}`
							: `Record a dated revision from agreement #${editing.agreementId}`}
					</h3>

					<fieldset className="mt-3">
						<legend className="text-sm font-medium text-foreground">
							Effective dates
						</legend>
						<div className="mt-2 grid gap-3 sm:grid-cols-2">
							<div>
								<label
									htmlFor={`${prefix}-from`}
									className="mb-1 block text-sm font-medium text-foreground"
								>
									Effective from
								</label>
								<input
									id={`${prefix}-from`}
									name="effectiveFrom"
									type="date"
									required
									disabled={busy || editing.datesLocked}
									value={draft.effectiveFrom}
									onChange={(event) =>
										updateDraft({ effectiveFrom: event.target.value })
									}
									className={FIELD_CLASS}
								/>
							</div>
							<div>
								<label
									htmlFor={`${prefix}-to`}
									className="mb-1 block text-sm font-medium text-foreground"
								>
									Effective to (leave blank for open)
								</label>
								<input
									id={`${prefix}-to`}
									name="effectiveTo"
									type="date"
									disabled={busy || editing.datesLocked}
									value={draft.effectiveTo}
									onChange={(event) =>
										updateDraft({ effectiveTo: event.target.value })
									}
									className={FIELD_CLASS}
								/>
							</div>
						</div>
						{editing.datesLocked && (
							<p className="mt-2 text-xs text-muted-foreground">
								Reviewed dates cannot be changed here. Record a dated revision
								instead.
							</p>
						)}
					</fieldset>

					<fieldset className="mt-4">
						<legend className="text-sm font-medium text-foreground">
							Pay terms
						</legend>
						<div className="mt-2 grid gap-3 sm:grid-cols-2">
							<div>
								<label
									htmlFor={`${prefix}-basis`}
									className="mb-1 block text-sm font-medium text-foreground"
								>
									Pay basis
								</label>
								<select
									id={`${prefix}-basis`}
									name="payBasis"
									disabled={busy}
									value={draft.payBasis}
									onChange={(event) =>
										updateDraft({
											payBasis: event.target
												.value as AgreementDraft['payBasis'],
										})
									}
									className={FIELD_CLASS}
								>
									<option value="monthly">Monthly earnings</option>
									<option value="hourly">Agreed Hourly Wage</option>
								</select>
							</div>
							<div>
								<label
									htmlFor={`${prefix}-stream`}
									className="mb-1 block text-sm font-medium text-foreground"
								>
									Pay stream
								</label>
								<select
									id={`${prefix}-stream`}
									name="payStream"
									disabled={busy}
									value={draft.payStream}
									onChange={(event) =>
										updateDraft({
											payStream: event.target
												.value as AgreementDraft['payStream'],
										})
									}
									className={FIELD_CLASS}
								>
									<option value="payroll">Payroll</option>
									<option value="contract">Contract</option>
								</select>
							</div>
						</div>
						{draft.payBasis === 'hourly' && (
							<div className="mt-3 grid gap-3 sm:grid-cols-2">
								<div>
									<label
										htmlFor={`${prefix}-wage`}
										className="mb-1 block text-sm font-medium text-foreground"
									>
										Agreed Hourly Wage
									</label>
									<input
										id={`${prefix}-wage`}
										name="hourlyWage"
										type="text"
										inputMode="decimal"
										required
										disabled={busy}
										value={draft.hourlyWage}
										onChange={(event) =>
											updateDraft({ hourlyWage: event.target.value })
										}
										aria-describedby={`${prefix}-wage-help`}
										className={FIELD_CLASS}
									/>
									<p
										id={`${prefix}-wage-help`}
										className="mt-1 text-xs text-muted-foreground"
									>
										Enter 0.00 only when zero is the agreed wage.
									</p>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-wage-component`}
										className="mb-1 block text-sm font-medium text-foreground"
									>
										Hourly wage component code
									</label>
									<input
										id={`${prefix}-wage-component`}
										name="hourlyWageComponentCode"
										type="text"
										required
										disabled={busy}
										value={draft.hourlyWageComponentCode}
										onChange={(event) =>
											updateDraft({
												hourlyWageComponentCode: event.target.value,
											})
										}
										placeholder="basic_wage"
										autoCapitalize="none"
										autoCorrect="off"
										spellCheck={false}
										aria-describedby={`${prefix}-wage-component-help`}
										className={FIELD_CLASS}
									/>
									<p
										id={`${prefix}-wage-component-help`}
										className="mt-1 text-xs text-muted-foreground"
									>
										Earning priced by the wage × submitted Payable Hours. Use a
										code different from every fixed component.
									</p>
								</div>
							</div>
						)}
					</fieldset>

					<fieldset className="mt-4">
						<legend className="text-sm font-medium text-foreground">
							Pay components
						</legend>
						<div className="mt-2 space-y-3">
							{draft.components.map((component, index) => (
								<fieldset
									key={index}
									className="rounded-lg border border-border bg-card p-3"
								>
									<legend className="px-1 text-sm font-medium text-foreground">
										Component {index + 1}
									</legend>
									<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
										<div>
											<label
												htmlFor={`${prefix}-code-${index}`}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} code
											</label>
											<input
												id={`${prefix}-code-${index}`}
												name={`componentCode${index}`}
												type="text"
												disabled={busy}
												value={component.code}
												onChange={(event) =>
													updateComponent(index, 'code', event.target.value)
												}
												placeholder="basic"
												className={FIELD_CLASS}
											/>
										</div>
										<div>
											<label
												htmlFor={`${prefix}-kind-${index}`}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} kind
											</label>
											<select
												id={`${prefix}-kind-${index}`}
												name={`componentKind${index}`}
												disabled={busy}
												value={component.kind}
												onChange={(event) =>
													updateComponent(
														index,
														'kind',
														event.target.value as ComponentDraft['kind']
													)
												}
												className={FIELD_CLASS}
											>
												<option value="earning">Earning</option>
												<option value="deduction">Deduction</option>
												<option value="employer_contribution">
													Employer contribution
												</option>
											</select>
										</div>
										<div>
											<label
												htmlFor={`${prefix}-amount-${index}`}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} amount
											</label>
											<input
												id={`${prefix}-amount-${index}`}
												name={`componentAmount${index}`}
												type="text"
												inputMode="decimal"
												disabled={busy}
												value={component.amount}
												onChange={(event) =>
													updateComponent(index, 'amount', event.target.value)
												}
												className={FIELD_CLASS}
											/>
										</div>
										<div>
											<label
												htmlFor={`${prefix}-proration-${index}`}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} proration
											</label>
											<select
												id={`${prefix}-proration-${index}`}
												name={`componentProration${index}`}
												disabled={busy}
												value={component.proration}
												onChange={(event) =>
													updateComponent(
														index,
														'proration',
														event.target.value as ComponentDraft['proration']
													)
												}
												className={FIELD_CLASS}
											>
												<option value="payment_days">
													Prorated by payment days
												</option>
												<option value="fixed">Fixed amount</option>
											</select>
										</div>
									</div>
									<button
										type="button"
										disabled={busy}
										onClick={() =>
											updateDraft({
												components: draft.components.filter(
													(_, i) => i !== index
												),
											})
										}
										className={cn(SECONDARY_BUTTON, 'mt-3')}
									>
										Remove component {index + 1}
									</button>
								</fieldset>
							))}
						</div>
						<button
							type="button"
							disabled={busy || draft.components.length >= 40}
							onClick={() =>
								updateDraft({
									components: [...draft.components, { ...EMPTY_COMPONENT }],
								})
							}
							className={cn(SECONDARY_BUTTON, 'mt-3')}
						>
							Add component
						</button>
					</fieldset>

					{formError && (
						<p
							role="alert"
							className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
						>
							{formError}
						</p>
					)}

					<div className="mt-4 flex flex-wrap gap-2">
						<button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
							{busy
								? 'Saving…'
								: editing.target
									? 'Save reviewed terms'
									: 'Save dated revision'}
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={closeForm}
							className={SECONDARY_BUTTON}
						>
							Cancel review
						</button>
					</div>
				</form>
			)}
		</section>
	);
}
