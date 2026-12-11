'use client';

import { useEffect, useId, useRef, useState } from 'react';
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
	amountKind: NonNullable<PayrollAgreementComponent['amountKind']>;
	amount: string;
	formula: string;
	condition: string;
	proration: PayrollAgreementComponent['proration'];
	statistical: boolean;
	excludeFromTotal: boolean;
	variableBasedOnTaxableSalary: boolean;
	removeIfZero: boolean;
	roundToInteger: boolean;
	precision: string;
};

type ComponentFlagField = Extract<
	keyof ComponentDraft,
	| 'statistical'
	| 'excludeFromTotal'
	| 'variableBasedOnTaxableSalary'
	| 'removeIfZero'
	| 'roundToInteger'
>;

type FieldError = {
	path: readonly PropertyKey[];
	message: string;
	key: string;
};

const COMPONENT_FLAG_CONTROLS: ReadonlyArray<{
	field: ComponentFlagField;
	suffix: string;
	label: string;
	summary: string;
}> = [
	{
		field: 'statistical',
		suffix: 'statistical',
		label: 'statistical (reference only)',
		summary: 'statistical',
	},
	{
		field: 'excludeFromTotal',
		suffix: 'exclude-from-total',
		label: 'exclude from total',
		summary: 'excluded from total',
	},
	{
		field: 'variableBasedOnTaxableSalary',
		suffix: 'variable-based-on-taxable-salary',
		label: 'variable based on taxable salary',
		summary: 'variable based on taxable salary',
	},
	{
		field: 'removeIfZero',
		suffix: 'remove-if-zero',
		label: 'remove if zero',
		summary: 'removed if zero',
	},
	{
		field: 'roundToInteger',
		suffix: 'round-to-integer',
		label: 'round to integer',
		summary: 'rounds to an integer',
	},
];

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
	amountKind: 'fixed',
	amount: '',
	formula: '',
	condition: '',
	proration: 'payment_days',
	statistical: false,
	excludeFromTotal: false,
	variableBasedOnTaxableSalary: false,
	removeIfZero: false,
	roundToInteger: false,
	precision: '2',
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
		// Legacy components arrive without calculation rules. The form shows
		// the values they were priced with (precision 2, every flag off) as
		// visible draft values; saving records them explicitly for review.
		components: terms
			? terms.components.map((component) => ({
					code: component.code,
					kind: component.kind,
					amountKind: component.amountKind ?? 'fixed',
					amount: component.amount ?? '',
					formula: component.formula ?? '',
					condition: component.condition ?? '',
					proration: component.proration,
					statistical: component.statistical ?? false,
					excludeFromTotal: component.excludeFromTotal ?? false,
					variableBasedOnTaxableSalary:
						component.variableBasedOnTaxableSalary ?? false,
					removeIfZero: component.removeIfZero ?? false,
					roundToInteger: component.roundToInteger ?? false,
					precision:
						component.precision !== undefined
							? String(component.precision)
							: '2',
				}))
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

function componentRuleSummary(component: PayrollAgreementComponent): string[] {
	const parts: string[] = [];
	if (component.condition) parts.push(`condition ${component.condition}`);
	if (component.precision !== undefined) {
		parts.push(`precision ${component.precision}`);
	}
	const flagByField: Record<ComponentFlagField, string> = {
		statistical: 'statistical',
		excludeFromTotal: 'excluded from total',
		variableBasedOnTaxableSalary: 'variable based on taxable salary',
		removeIfZero: 'removed if zero',
		roundToInteger: 'rounds to an integer',
	};
	for (const { field, summary } of COMPONENT_FLAG_CONTROLS) {
		if (component[field]) parts.push(flagByField[field] ?? summary);
	}
	return parts;
}

const FIELD_SUFFIX_BY_SCHEMA_FIELD: Record<string, string> = {
	amountKind: 'amount-kind',
	excludeFromTotal: 'exclude-from-total',
	variableBasedOnTaxableSalary: 'variable-based-on-taxable-salary',
	removeIfZero: 'remove-if-zero',
	roundToInteger: 'round-to-integer',
};

const FIELD_LABEL_BY_SCHEMA_FIELD: Record<string, string> = {
	code: 'code',
	kind: 'kind',
	amount: 'amount',
	amountKind: 'calculation type',
	formula: 'formula',
	condition: 'condition',
	proration: 'proration',
	statistical: 'statistical',
	excludeFromTotal: 'exclude from total',
	variableBasedOnTaxableSalary: 'variable based on taxable salary',
	removeIfZero: 'remove if zero',
	roundToInteger: 'round to integer',
	precision: 'precision',
};

export function PayrollAgreementsPanel({ employeeId }: { employeeId: number }) {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
	const query = usePayrollAgreements(employeeId);
	const command = usePayrollAgreementCommand(employeeId);
	const [editing, setEditing] = useState<EditingAgreement | null>(null);
	const [draft, setDraft] = useState<AgreementDraft | null>(null);
	const [formErrors, setFormErrors] = useState<FieldError[]>([]);
	const errorSummaryRef = useRef<HTMLDivElement>(null);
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
		setFormErrors([]);
		setActionError('');
		setStatus('');
	};

	const closeForm = () => {
		setEditing(null);
		setDraft(null);
		setFormErrors([]);
	};

	const updateDraft = (patch: Partial<AgreementDraft>) => {
		setDraft((previous) => (previous ? { ...previous, ...patch } : previous));
		setFormErrors([]);
	};

	const updateComponent = (
		index: number,
		field: Exclude<keyof ComponentDraft, ComponentFlagField>,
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
		setFormErrors([]);
	};

	const updateComponentFlag = (
		index: number,
		field: ComponentFlagField,
		checked: boolean
	) => {
		setDraft((previous) =>
			previous
				? {
						...previous,
						components: previous.components.map((component, i) =>
							i === index ? { ...component, [field]: checked } : component
						),
					}
				: previous
		);
		setFormErrors([]);
	};

	useEffect(() => {
		if (formErrors.length > 0) errorSummaryRef.current?.focus();
	}, [formErrors]);

	const componentFieldId = (index: number, suffix: string) =>
		`${prefix}-component-${index}-${suffix}`;
	const fieldIdForPath = (path: readonly PropertyKey[]): string => {
		if (typeof path[1] === 'number') {
			const field = typeof path[2] === 'string' ? path[2] : 'code';
			// The original four controls keep their existing ids.
			if (
				field === 'code' ||
				field === 'kind' ||
				field === 'amount' ||
				field === 'proration'
			) {
				return `${prefix}-${field}-${path[1]}`;
			}
			return componentFieldId(
				path[1],
				FIELD_SUFFIX_BY_SCHEMA_FIELD[field] ?? field
			);
		}
		if (path[0] === 'hourlyWageComponentCode')
			return `${prefix}-wage-component`;
		if (path[0] === 'hourlyWage') return `${prefix}-wage`;
		if (path[0] === 'components') return `${prefix}-components`;
		return `${prefix}-form-heading`;
	};
	const errorLabelForPath = (path: readonly PropertyKey[]): string => {
		if (typeof path[1] === 'number') {
			const field = typeof path[2] === 'string' ? path[2] : '';
			const label = FIELD_LABEL_BY_SCHEMA_FIELD[field] ?? field;
			return label
				? `Component ${path[1] + 1} ${label}`
				: `Component ${path[1] + 1}`;
		}
		if (path[0] === 'hourlyWageComponentCode')
			return 'Hourly wage component code';
		if (path[0] === 'hourlyWage') return 'Agreed Hourly Wage';
		if (path[0] === 'components') return 'Pay components';
		return 'Pay terms';
	};
	const componentFieldError = (
		index: number,
		schemaField: string
	): string | undefined =>
		formErrors.find(
			(error) =>
				error.path[0] === 'components' &&
				error.path[1] === index &&
				error.path[2] === schemaField
		)?.message;
	const describedByFor = (
		index: number,
		suffix: string,
		helpId?: string
	): string | undefined => {
		const ids = [
			helpId,
			componentFieldError(
				index,
				Object.keys(FIELD_SUFFIX_BY_SCHEMA_FIELD).find(
					(field) => FIELD_SUFFIX_BY_SCHEMA_FIELD[field] === suffix
				) ?? suffix
			)
				? `${componentFieldId(index, suffix)}-error`
				: undefined,
		].filter(Boolean);
		return ids.length > 0 ? ids.join(' ') : undefined;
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
		// Every component leaves the form with explicit calculation rules:
		// a fixed amount or a formula (never both), an optional condition,
		// and a recorded precision and flag set.
		const components: PayrollAgreementTerms['components'] =
			draft.components.map((component) => ({
				code: component.code,
				kind: component.kind,
				amountKind: component.amountKind,
				...(component.amountKind === 'fixed'
					? { amount: component.amount }
					: { formula: component.formula.trim() }),
				...(component.condition.trim()
					? { condition: component.condition.trim() }
					: {}),
				proration: component.proration,
				statistical: component.statistical,
				excludeFromTotal: component.excludeFromTotal,
				variableBasedOnTaxableSalary: component.variableBasedOnTaxableSalary,
				removeIfZero: component.removeIfZero,
				roundToInteger: component.roundToInteger,
				...(component.precision.trim() !== ''
					? { precision: Number(component.precision.trim()) }
					: {}),
			}));
		const candidate: PayrollAgreementTerms =
			draft.payBasis === 'hourly'
				? {
						payBasis: 'hourly',
						payStream: draft.payStream,
						hourlyWage: draft.hourlyWage,
						hourlyWageComponentCode: draft.hourlyWageComponentCode,
						components,
					}
				: {
						payBasis: 'monthly',
						payStream: draft.payStream,
						components,
					};
		const parsed = payrollAgreementTermsSchema.safeParse(candidate);
		if (!parsed.success) {
			setFormErrors(
				parsed.error.issues.map((issue, issueIndex) => ({
					path: issue.path,
					message: issue.message || 'Check the entered terms for this field.',
					key: `${issue.path.join('.')}-${issueIndex}`,
				}))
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
																{component.amountKind === 'formula' &&
																component.formula
																	? `formula ${component.formula}`
																	: formatCurrency(component.amount ?? '')}{' '}
																·{' '}
																{component.proration === 'fixed'
																	? 'fixed amount'
																	: 'prorated by payment days'}
																{componentRuleSummary(component).length > 0 &&
																	` · ${componentRuleSummary(component).join(' · ')}`}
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

					<fieldset id={`${prefix}-components`} className="mt-4">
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
												aria-invalid={
													componentFieldError(index, 'code') ? true : undefined
												}
												aria-describedby={describedByFor(index, 'code')}
												className={FIELD_CLASS}
											/>
											{componentFieldError(index, 'code') && (
												<p
													id={`${componentFieldId(index, 'code')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'code')}
												</p>
											)}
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
												aria-invalid={
													componentFieldError(index, 'kind') ? true : undefined
												}
												aria-describedby={describedByFor(index, 'kind')}
												className={FIELD_CLASS}
											>
												<option value="earning">Earning</option>
												<option value="deduction">Deduction</option>
												<option value="employer_contribution">
													Employer contribution
												</option>
											</select>
											{componentFieldError(index, 'kind') && (
												<p
													id={`${componentFieldId(index, 'kind')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'kind')}
												</p>
											)}
										</div>
										<div>
											<label
												htmlFor={componentFieldId(index, 'amount-kind')}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} calculation type
											</label>
											<select
												id={componentFieldId(index, 'amount-kind')}
												name={`componentAmountKind${index}`}
												disabled={busy}
												value={component.amountKind}
												onChange={(event) =>
													updateComponent(
														index,
														'amountKind',
														event.target.value as ComponentDraft['amountKind']
													)
												}
												aria-invalid={
													componentFieldError(index, 'amountKind')
														? true
														: undefined
												}
												aria-describedby={describedByFor(index, 'amount-kind')}
												className={FIELD_CLASS}
											>
												<option value="fixed">Fixed amount</option>
												<option value="formula">Formula</option>
											</select>
											{componentFieldError(index, 'amountKind') && (
												<p
													id={`${componentFieldId(index, 'amount-kind')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'amountKind')}
												</p>
											)}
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
												aria-invalid={
													componentFieldError(index, 'proration')
														? true
														: undefined
												}
												aria-describedby={describedByFor(index, 'proration')}
												className={FIELD_CLASS}
											>
												<option value="payment_days">
													Prorated by payment days
												</option>
												<option value="fixed">Fixed amount</option>
											</select>
											{componentFieldError(index, 'proration') && (
												<p
													id={`${componentFieldId(index, 'proration')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'proration')}
												</p>
											)}
										</div>
									</div>
									<div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
										{component.amountKind === 'fixed' ? (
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
													aria-invalid={
														componentFieldError(index, 'amount')
															? true
															: undefined
													}
													aria-describedby={describedByFor(index, 'amount')}
													className={FIELD_CLASS}
												/>
												{componentFieldError(index, 'amount') && (
													<p
														id={`${componentFieldId(index, 'amount')}-error`}
														className="mt-1 text-xs font-medium text-red-700"
													>
														{componentFieldError(index, 'amount')}
													</p>
												)}
											</div>
										) : (
											<div>
												<label
													htmlFor={componentFieldId(index, 'formula')}
													className="mb-1 block text-sm font-medium text-foreground"
												>
													Component {index + 1} formula
												</label>
												<input
													id={componentFieldId(index, 'formula')}
													name={`componentFormula${index}`}
													type="text"
													disabled={busy}
													value={component.formula}
													onChange={(event) =>
														updateComponent(
															index,
															'formula',
															event.target.value
														)
													}
													autoCapitalize="none"
													autoCorrect="off"
													spellCheck={false}
													aria-invalid={
														componentFieldError(index, 'formula')
															? true
															: undefined
													}
													aria-describedby={describedByFor(
														index,
														'formula',
														`${componentFieldId(index, 'formula')}-help`
													)}
													className={FIELD_CLASS}
												/>
												<p
													id={`${componentFieldId(index, 'formula')}-help`}
													className="mt-1 text-xs text-muted-foreground"
												>
													Use numbers, earlier component codes, payment_days,
													total_working_days, gross_pay, or leave_without_pay
													with + - * / and parentheses, or min, max, ceil,
													floor. Example: basic * 0.5
												</p>
												{componentFieldError(index, 'formula') && (
													<p
														id={`${componentFieldId(index, 'formula')}-error`}
														className="mt-1 text-xs font-medium text-red-700"
													>
														{componentFieldError(index, 'formula')}
													</p>
												)}
											</div>
										)}
										<div>
											<label
												htmlFor={componentFieldId(index, 'condition')}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} condition
											</label>
											<input
												id={componentFieldId(index, 'condition')}
												name={`componentCondition${index}`}
												type="text"
												disabled={busy}
												value={component.condition}
												onChange={(event) =>
													updateComponent(
														index,
														'condition',
														event.target.value
													)
												}
												autoCapitalize="none"
												autoCorrect="off"
												spellCheck={false}
												aria-invalid={
													componentFieldError(index, 'condition')
														? true
														: undefined
												}
												aria-describedby={describedByFor(
													index,
													'condition',
													`${componentFieldId(index, 'condition')}-help`
												)}
												className={FIELD_CLASS}
											/>
											<p
												id={`${componentFieldId(index, 'condition')}-help`}
												className="mt-1 text-xs text-muted-foreground"
											>
												Leave blank to always apply. Use comparisons with
												earlier codes and context fields such as payment_days,
												joined by and, or, not. Example: basic &gt; 0
											</p>
											{componentFieldError(index, 'condition') && (
												<p
													id={`${componentFieldId(index, 'condition')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'condition')}
												</p>
											)}
										</div>
										<div>
											<label
												htmlFor={componentFieldId(index, 'precision')}
												className="mb-1 block text-sm font-medium text-foreground"
											>
												Component {index + 1} precision
											</label>
											<input
												id={componentFieldId(index, 'precision')}
												name={`componentPrecision${index}`}
												type="text"
												inputMode="numeric"
												disabled={busy}
												value={component.precision}
												onChange={(event) =>
													updateComponent(
														index,
														'precision',
														event.target.value
													)
												}
												aria-invalid={
													componentFieldError(index, 'precision')
														? true
														: undefined
												}
												aria-describedby={describedByFor(
													index,
													'precision',
													`${componentFieldId(index, 'precision')}-help`
												)}
												className={FIELD_CLASS}
											/>
											<p
												id={`${componentFieldId(index, 'precision')}-help`}
												className="mt-1 text-xs text-muted-foreground"
											>
												Whole number from 0 to 6. 2 matches amounts entered to
												two decimal places.
											</p>
											{componentFieldError(index, 'precision') && (
												<p
													id={`${componentFieldId(index, 'precision')}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, 'precision')}
												</p>
											)}
										</div>
									</div>
									<fieldset className="mt-3">
										<legend className="text-xs font-medium text-muted-foreground">
											Component {index + 1} flags
										</legend>
										<div className="mt-1 flex flex-wrap gap-x-4 gap-y-2">
											{COMPONENT_FLAG_CONTROLS.map((control) => (
												<span
													key={control.field}
													className="inline-flex items-center gap-1.5"
												>
													<input
														id={componentFieldId(index, control.suffix)}
														name={`component${control.field}${index}`}
														type="checkbox"
														disabled={busy}
														checked={component[control.field]}
														onChange={(event) =>
															updateComponentFlag(
																index,
																control.field,
																event.target.checked
															)
														}
														aria-invalid={
															componentFieldError(index, control.field)
																? true
																: undefined
														}
														aria-describedby={describedByFor(
															index,
															control.suffix
														)}
													/>
													<label
														htmlFor={componentFieldId(index, control.suffix)}
														className="text-sm text-foreground"
													>
														Component {index + 1} {control.label}
													</label>
												</span>
											))}
										</div>
										{COMPONENT_FLAG_CONTROLS.map((control) =>
											componentFieldError(index, control.field) ? (
												<p
													key={`${control.field}-error`}
													id={`${componentFieldId(index, control.suffix)}-error`}
													className="mt-1 text-xs font-medium text-red-700"
												>
													{componentFieldError(index, control.field)}
												</p>
											) : null
										)}
									</fieldset>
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

					{formErrors.length > 0 && (
						<div
							ref={errorSummaryRef}
							tabIndex={-1}
							role="alert"
							className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 focus:outline-none focus:ring-2 focus:ring-ring"
						>
							<p className="font-medium">
								Check the entered terms before saving:
							</p>
							<ul className="mt-1 list-disc space-y-1 pl-5">
								{formErrors.map((error) => (
									<li key={error.key}>
										<a
											href={`#${fieldIdForPath(error.path)}`}
											className="underline"
										>
											{errorLabelForPath(error.path)}: {error.message}
										</a>
									</li>
								))}
							</ul>
						</div>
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
