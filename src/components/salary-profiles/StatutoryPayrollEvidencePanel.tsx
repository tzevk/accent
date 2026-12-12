'use client';

import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import {
	statutoryCompanySettingsSchema,
	statutoryEmployeeEligibilitySchema,
	statutoryOpeningsSchema,
	type StatutoryCompanySettings,
	type StatutoryCompanySettingsRecord,
	type StatutoryEmployeeEligibility,
	type StatutoryEmployeeEligibilityRecord,
	type StatutoryOpeningRecord,
	type StatutoryOpenings,
} from '@/lib/statutory-payroll-evidence';
import {
	useStatutoryPayrollEvidence,
	useStatutoryPayrollEvidenceCommand,
} from '@/hooks/useStatutoryPayrollEvidence';

/**
 * Reviewed statutory payroll evidence for one Employee (#501, ADR-0040).
 *
 * Operators record dated company settings, dated employee eligibility,
 * and reviewed opening figures here. The previous Salary Profiles table
 * stays read-only; nothing in this panel writes it. The company key is
 * entered explicitly by the operator — it is never resolved or defaulted.
 * A blank opening amount asserts nothing; an explicit `0.00` is a
 * recorded zero and stays distinct from missing evidence.
 */

const FIELD_CLASS =
	'w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg border border-input bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
const LABEL_CLASS = 'mb-1 block text-sm font-medium text-foreground';
const HELP_CLASS = 'mt-1 text-xs text-muted-foreground';
const ALERT_CLASS =
	'mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800';
const STATUS_CLASS =
	'mt-3 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800';

type YesNo = '' | 'true' | 'false';
type Target = { id: number; version: number } | null;

interface Editing {
	target: Target;
	recordId: number | null;
	datesLocked: boolean;
}

interface EligibilityDraft {
	effectiveFrom: string;
	effectiveTo: string;
	epfApplicable: YesNo;
	contributeOnActualPfWage: YesNo;
	isPersonWithDisability: YesNo;
	lwfExempted: YesNo;
	employmentState: string;
	vpfKind: 'none' | 'amount' | 'percentage';
	vpfValue: string;
}

interface CompanyDraft {
	effectiveFrom: string;
	effectiveTo: string;
	epfEnabled: YesNo;
	esicEnabled: YesNo;
	professionalTaxEnabled: YesNo;
	lwfEnabled: YesNo;
	multiCompanyEnabled: YesNo;
	companyConfigured: YesNo;
}

interface OpeningDraft {
	fiscalYearStart: string;
	taxableAmount: string;
	taxableFrom: string;
	taxableThrough: string;
	taxAmount: string;
	taxFrom: string;
	taxThrough: string;
	ptGrossAmount: string;
	ptTaxAmount: string;
	ptFrom: string;
	ptThrough: string;
	otherIncomes: string;
}

const EMPTY_ELIGIBILITY: EligibilityDraft = {
	effectiveFrom: '',
	effectiveTo: '',
	epfApplicable: '',
	contributeOnActualPfWage: '',
	isPersonWithDisability: '',
	lwfExempted: '',
	employmentState: '',
	vpfKind: 'none',
	vpfValue: '',
};

const EMPTY_COMPANY: CompanyDraft = {
	effectiveFrom: '',
	effectiveTo: '',
	epfEnabled: '',
	esicEnabled: '',
	professionalTaxEnabled: '',
	lwfEnabled: '',
	multiCompanyEnabled: '',
	companyConfigured: '',
};

const EMPTY_OPENING: OpeningDraft = {
	fiscalYearStart: '',
	taxableAmount: '',
	taxableFrom: '',
	taxableThrough: '',
	taxAmount: '',
	taxFrom: '',
	taxThrough: '',
	ptGrossAmount: '',
	ptTaxAmount: '',
	ptFrom: '',
	ptThrough: '',
	otherIncomes: '',
};

function boolValue(value: boolean | undefined): YesNo {
	return value === undefined ? '' : value ? 'true' : 'false';
}

function parseBool(value: YesNo): boolean | null {
	if (value === 'true') return true;
	if (value === 'false') return false;
	return null;
}

function monthInputValue(isoDate: string | null | undefined): string {
	return isoDate ? isoDate.slice(0, 7) : '';
}

function toMonthStart(value: string): string {
	const trimmed = value.trim();
	return /^\d{4}-\d{2}$/.test(trimmed) ? `${trimmed}-01` : trimmed;
}

function boolLabel(value: boolean | null | undefined): string {
	if (value === null || value === undefined) return 'Not recorded';
	return value ? 'Yes' : 'No';
}

function reviewedLabel(
	reviewedBy: number | null,
	reviewedAt: string | null
): string {
	return reviewedBy !== null && reviewedAt ? 'Reviewed' : 'Unreviewed';
}

function eligibilityDraftFrom(
	record: StatutoryEmployeeEligibilityRecord,
	mode: 'edit' | 'revision'
): EligibilityDraft {
	const terms = record.eligibility;
	return {
		effectiveFrom: mode === 'revision' ? '' : (record.effectiveFrom ?? ''),
		effectiveTo: mode === 'revision' ? '' : (record.effectiveTo ?? ''),
		epfApplicable: boolValue(terms?.epfApplicable),
		contributeOnActualPfWage: boolValue(terms?.contributeOnActualPfWage),
		isPersonWithDisability: boolValue(terms?.isPersonWithDisability),
		lwfExempted: boolValue(terms?.lwfExempted),
		employmentState: terms?.employmentState ?? '',
		vpfKind: terms?.vpf ? terms.vpf.kind : 'none',
		vpfValue: terms?.vpf
			? terms.vpf.kind === 'amount'
				? terms.vpf.amount
				: terms.vpf.percentage
			: '',
	};
}

function companyDraftFrom(
	record: StatutoryCompanySettingsRecord,
	mode: 'edit' | 'revision'
): CompanyDraft {
	const terms = record.settings;
	return {
		effectiveFrom: mode === 'revision' ? '' : (record.effectiveFrom ?? ''),
		effectiveTo: mode === 'revision' ? '' : (record.effectiveTo ?? ''),
		epfEnabled: boolValue(terms?.epfEnabled),
		esicEnabled: boolValue(terms?.esicEnabled),
		professionalTaxEnabled: boolValue(terms?.professionalTaxEnabled),
		lwfEnabled: boolValue(terms?.lwfEnabled),
		multiCompanyEnabled: boolValue(terms?.multiCompanyEnabled),
		companyConfigured: boolValue(terms?.companyConfigured),
	};
}

function openingDraftFrom(record: StatutoryOpeningRecord): OpeningDraft {
	const terms = record.openings;
	return {
		fiscalYearStart: record.fiscalYearStart,
		taxableAmount: terms.taxableEarningsOpening?.amount ?? '',
		taxableFrom: monthInputValue(terms.taxableEarningsOpening?.coversFromMonth),
		taxableThrough: monthInputValue(
			terms.taxableEarningsOpening?.coversThroughMonth
		),
		taxAmount: terms.taxDeductedOpening?.amount ?? '',
		taxFrom: monthInputValue(terms.taxDeductedOpening?.coversFromMonth),
		taxThrough: monthInputValue(terms.taxDeductedOpening?.coversThroughMonth),
		ptGrossAmount: terms.professionalTaxOpening?.grossAmount ?? '',
		ptTaxAmount: terms.professionalTaxOpening?.professionalTaxAmount ?? '',
		ptFrom: monthInputValue(terms.professionalTaxOpening?.coversFromMonth),
		ptThrough: monthInputValue(
			terms.professionalTaxOpening?.coversThroughMonth
		),
		otherIncomes: terms.otherIncomes ?? '',
	};
}

function BoolSelect({
	id,
	label,
	value,
	disabled,
	help,
	onChange,
}: {
	id: string;
	label: string;
	value: YesNo;
	disabled: boolean;
	help?: string;
	onChange: (value: YesNo) => void;
}) {
	return (
		<div>
			<label htmlFor={id} className={LABEL_CLASS}>
				{label}
			</label>
			<select
				id={id}
				name={id}
				required
				disabled={disabled}
				value={value}
				aria-describedby={help ? `${id}-help` : undefined}
				onChange={(event) => onChange(event.target.value as YesNo)}
				className={FIELD_CLASS}
			>
				<option value="">Choose</option>
				<option value="true">Yes</option>
				<option value="false">No</option>
			</select>
			{help && (
				<p id={`${id}-help`} className={HELP_CLASS}>
					{help}
				</p>
			)}
		</div>
	);
}

function RecordRow({
	title,
	status,
	rows,
	children,
}: {
	title: string;
	status: string;
	rows: ReadonlyArray<readonly [string, string]>;
	children?: ReactNode;
}) {
	return (
		<li className="rounded-lg border border-border p-3">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h4 className="text-sm font-semibold text-foreground">{title}</h4>
				<p className="text-xs font-medium text-muted-foreground">{status}</p>
			</div>
			<dl className="mt-2 space-y-1 text-sm">
				{rows.map(([label, value]) => (
					<div key={label} className="flex flex-wrap justify-between gap-2">
						<dt className="text-muted-foreground">{label}</dt>
						<dd className="font-medium text-foreground">{value}</dd>
					</div>
				))}
			</dl>
			{children}
		</li>
	);
}

export function StatutoryPayrollEvidencePanel({
	employeeId,
}: {
	employeeId: number;
}) {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');

	const [companyKeyInput, setCompanyKeyInput] = useState('');
	const [appliedCompanyKey, setAppliedCompanyKey] = useState('');
	const [fiscalYearInput, setFiscalYearInput] = useState('');
	const [appliedFiscalYear, setAppliedFiscalYear] = useState('');
	const [monthInput, setMonthInput] = useState('');
	const [appliedMonth, setAppliedMonth] = useState('');
	const [loadError, setLoadError] = useState('');

	const query = useStatutoryPayrollEvidence(employeeId, {
		companyKey: appliedCompanyKey || undefined,
		fiscalYearStart: appliedFiscalYear || undefined,
		month: appliedMonth || undefined,
	});
	const command = useStatutoryPayrollEvidenceCommand(employeeId);
	const busy = command.isPending;

	const [eligibilityEditing, setEligibilityEditing] = useState<Editing | null>(
		null
	);
	const [eligibilityDraft, setEligibilityDraft] =
		useState<EligibilityDraft | null>(null);
	const [companyEditing, setCompanyEditing] = useState<Editing | null>(null);
	const [companyDraft, setCompanyDraft] = useState<CompanyDraft | null>(null);
	const [openingEditing, setOpeningEditing] = useState<Editing | null>(null);
	const [openingDraft, setOpeningDraft] = useState<OpeningDraft | null>(null);

	const [eligibilityError, setEligibilityError] = useState('');
	const [companyError, setCompanyError] = useState('');
	const [openingError, setOpeningError] = useState('');
	const [actionError, setActionError] = useState('');
	const [status, setStatus] = useState('');

	const data = query.data?.data;
	const canUpdate = data?.canUpdate ?? false;
	const eligibilityRecords = data?.employeeEligibility ?? [];
	const companyRecords = data?.companySettings ?? [];
	const openingRecords = data?.openings ?? [];
	const readiness = data?.readiness ?? null;

	const applyLoad = (event: FormEvent) => {
		event.preventDefault();
		setLoadError('');
		const key = companyKeyInput.trim();
		const fiscalYear = fiscalYearInput.trim();
		const month = monthInput.trim();
		if (month !== '' && key === '') {
			setLoadError(
				'Enter the company key to check statutory evidence for a month.'
			);
			return;
		}
		if (fiscalYear !== '' && !/^\d{4}-04-01$/.test(fiscalYear)) {
			setLoadError('Enter the fiscal year start as 1 April (YYYY-04-01).');
			return;
		}
		if (month !== '' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
			setLoadError('Enter the readiness month as YYYY-MM.');
			return;
		}
		setAppliedCompanyKey(key);
		setAppliedFiscalYear(fiscalYear);
		setAppliedMonth(month);
	};

	const beginEligibility = (
		record: StatutoryEmployeeEligibilityRecord | null,
		mode: 'new' | 'edit' | 'revision'
	) => {
		setEligibilityError('');
		setActionError('');
		setStatus('');
		if (record === null) {
			setEligibilityDraft({ ...EMPTY_ELIGIBILITY });
			setEligibilityEditing({
				target: null,
				recordId: null,
				datesLocked: false,
			});
			return;
		}
		setEligibilityDraft(
			eligibilityDraftFrom(record, mode === 'revision' ? 'revision' : 'edit')
		);
		setEligibilityEditing({
			target:
				mode === 'edit' ? { id: record.id, version: record.version } : null,
			recordId: record.id,
			datesLocked: mode === 'edit' && record.eligibility !== null,
		});
	};

	const beginCompany = (
		record: StatutoryCompanySettingsRecord | null,
		mode: 'new' | 'edit' | 'revision'
	) => {
		setCompanyError('');
		setActionError('');
		setStatus('');
		if (record === null) {
			setCompanyDraft({ ...EMPTY_COMPANY });
			setCompanyEditing({ target: null, recordId: null, datesLocked: false });
			return;
		}
		setCompanyDraft(
			companyDraftFrom(record, mode === 'revision' ? 'revision' : 'edit')
		);
		setCompanyEditing({
			target:
				mode === 'edit' ? { id: record.id, version: record.version } : null,
			recordId: record.id,
			datesLocked: mode === 'edit' && record.settings !== null,
		});
	};

	const beginOpening = (record: StatutoryOpeningRecord | null) => {
		setOpeningError('');
		setActionError('');
		setStatus('');
		if (record === null) {
			setOpeningDraft({ ...EMPTY_OPENING, fiscalYearStart: appliedFiscalYear });
			setOpeningEditing({ target: null, recordId: null, datesLocked: false });
			return;
		}
		setOpeningDraft(openingDraftFrom(record));
		setOpeningEditing({
			target: { id: record.id, version: record.version },
			recordId: record.id,
			datesLocked: true,
		});
	};

	const closeEligibility = () => {
		setEligibilityEditing(null);
		setEligibilityDraft(null);
		setEligibilityError('');
	};
	const closeCompany = () => {
		setCompanyEditing(null);
		setCompanyDraft(null);
		setCompanyError('');
	};
	const closeOpening = () => {
		setOpeningEditing(null);
		setOpeningDraft(null);
		setOpeningError('');
	};

	const saveEligibility = async (event: FormEvent) => {
		event.preventDefault();
		if (!eligibilityEditing || !eligibilityDraft || busy) return;
		const epfApplicable = parseBool(eligibilityDraft.epfApplicable);
		const contribute = parseBool(eligibilityDraft.contributeOnActualPfWage);
		const disability = parseBool(eligibilityDraft.isPersonWithDisability);
		const lwfExempted = parseBool(eligibilityDraft.lwfExempted);
		if (
			epfApplicable === null ||
			contribute === null ||
			disability === null ||
			lwfExempted === null
		) {
			setEligibilityError('Choose Yes or No for each eligibility option.');
			return;
		}
		const candidate: StatutoryEmployeeEligibility = {
			epfApplicable,
			contributeOnActualPfWage: contribute,
			isPersonWithDisability: disability,
			lwfExempted,
			employmentState:
				eligibilityDraft.employmentState.trim() === ''
					? null
					: eligibilityDraft.employmentState.trim(),
			vpf:
				eligibilityDraft.vpfKind === 'none'
					? null
					: eligibilityDraft.vpfKind === 'amount'
						? { kind: 'amount', amount: eligibilityDraft.vpfValue.trim() }
						: {
								kind: 'percentage',
								percentage: eligibilityDraft.vpfValue.trim(),
							},
		};
		const parsed = statutoryEmployeeEligibilitySchema.safeParse(candidate);
		if (!parsed.success) {
			setEligibilityError(
				parsed.error.issues[0]?.message ?? 'Check the entered eligibility.'
			);
			return;
		}
		setActionError('');
		setStatus('');
		try {
			await command.mutateAsync({
				operation: 'reviewEmployeeEligibility',
				employeeId,
				target: eligibilityEditing.target,
				effectiveFrom: eligibilityDraft.effectiveFrom,
				effectiveTo:
					eligibilityDraft.effectiveTo === ''
						? null
						: eligibilityDraft.effectiveTo,
				eligibility: parsed.data,
			});
			closeEligibility();
			setStatus('Employee statutory eligibility saved.');
		} catch (error) {
			setActionError(
				error instanceof Error
					? error.message
					: 'Employee statutory eligibility was not saved.'
			);
		}
	};

	const saveCompany = async (event: FormEvent) => {
		event.preventDefault();
		if (!companyEditing || !companyDraft || busy) return;
		if (appliedCompanyKey === '') {
			setCompanyError(
				'Enter the company key above and load the evidence first.'
			);
			return;
		}
		const epfEnabled = parseBool(companyDraft.epfEnabled);
		const esicEnabled = parseBool(companyDraft.esicEnabled);
		const professionalTaxEnabled = parseBool(
			companyDraft.professionalTaxEnabled
		);
		const lwfEnabled = parseBool(companyDraft.lwfEnabled);
		const multiCompanyEnabled = parseBool(companyDraft.multiCompanyEnabled);
		if (
			epfEnabled === null ||
			esicEnabled === null ||
			professionalTaxEnabled === null ||
			lwfEnabled === null ||
			multiCompanyEnabled === null
		) {
			setCompanyError('Choose Yes or No for each company setting.');
			return;
		}
		const companyConfigured = parseBool(companyDraft.companyConfigured);
		if (multiCompanyEnabled && companyConfigured === null) {
			setCompanyError(
				'State whether this company has a row in multi-company Payroll Settings.'
			);
			return;
		}
		const candidate: StatutoryCompanySettings = {
			epfEnabled,
			esicEnabled,
			professionalTaxEnabled,
			lwfEnabled,
			multiCompanyEnabled,
			...(multiCompanyEnabled && companyConfigured !== null
				? { companyConfigured }
				: {}),
		};
		const parsed = statutoryCompanySettingsSchema.safeParse(candidate);
		if (!parsed.success) {
			setCompanyError(
				parsed.error.issues[0]?.message ?? 'Check the entered company settings.'
			);
			return;
		}
		setActionError('');
		setStatus('');
		try {
			await command.mutateAsync({
				operation: 'reviewCompanySettings',
				companyKey: appliedCompanyKey,
				target: companyEditing.target,
				effectiveFrom: companyDraft.effectiveFrom,
				effectiveTo:
					companyDraft.effectiveTo === '' ? null : companyDraft.effectiveTo,
				settings: parsed.data,
			});
			closeCompany();
			setStatus('Company statutory settings saved.');
		} catch (error) {
			setActionError(
				error instanceof Error
					? error.message
					: 'Company statutory settings were not saved.'
			);
		}
	};

	const saveOpening = async (event: FormEvent) => {
		event.preventDefault();
		if (!openingEditing || !openingDraft || busy) return;
		if (!/^\d{4}-04-01$/.test(openingDraft.fiscalYearStart)) {
			setOpeningError('Enter the fiscal year start as 1 April (YYYY-04-01).');
			return;
		}
		const money = (amount: string, from: string, through: string) =>
			amount.trim() === ''
				? null
				: {
						amount: amount.trim(),
						coversFromMonth: toMonthStart(from),
						coversThroughMonth: toMonthStart(through),
					};
		const pt =
			openingDraft.ptGrossAmount.trim() === '' &&
			openingDraft.ptTaxAmount.trim() === ''
				? null
				: {
						grossAmount: openingDraft.ptGrossAmount.trim(),
						professionalTaxAmount: openingDraft.ptTaxAmount.trim(),
						coversFromMonth: toMonthStart(openingDraft.ptFrom),
						coversThroughMonth: toMonthStart(openingDraft.ptThrough),
					};
		const candidate: StatutoryOpenings = {
			taxableEarningsOpening: money(
				openingDraft.taxableAmount,
				openingDraft.taxableFrom,
				openingDraft.taxableThrough
			),
			taxDeductedOpening: money(
				openingDraft.taxAmount,
				openingDraft.taxFrom,
				openingDraft.taxThrough
			),
			professionalTaxOpening: pt,
			otherIncomes:
				openingDraft.otherIncomes.trim() === ''
					? null
					: openingDraft.otherIncomes.trim(),
		};
		const parsed = statutoryOpeningsSchema.safeParse(candidate);
		if (!parsed.success) {
			setOpeningError(
				parsed.error.issues[0]?.message ?? 'Check the entered opening figures.'
			);
			return;
		}
		setActionError('');
		setStatus('');
		try {
			await command.mutateAsync({
				operation: 'reviewOpeningFigures',
				employeeId,
				fiscalYearStart: openingDraft.fiscalYearStart,
				target: openingEditing.target,
				openings: parsed.data,
			});
			closeOpening();
			setStatus('Opening figures saved.');
		} catch (error) {
			setActionError(
				error instanceof Error
					? error.message
					: 'Opening figures were not saved.'
			);
		}
	};

	const coverageText = (
		coverage: { coversFromMonth: string; coversThroughMonth: string } | null
	): string =>
		coverage
			? `${coverage.coversFromMonth.slice(0, 7)} to ${coverage.coversThroughMonth.slice(0, 7)}`
			: 'Not asserted';

	return (
		<section
			aria-labelledby={`${prefix}-heading`}
			className="rounded-xl border border-border bg-card p-4"
		>
			<h2
				id={`${prefix}-heading`}
				className="text-lg font-semibold text-foreground"
			>
				Statutory Payroll Evidence
			</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				Recorded slips supply stored tax deducted. Taxable earnings and periodic
				Professional Tax openings come only from the reviewed opening figures
				below. Missing evidence blocks; it is never assumed to be zero.
			</p>

			<form
				aria-labelledby={`${prefix}-load-heading`}
				onSubmit={applyLoad}
				className="mt-3 rounded-lg border border-border p-3"
			>
				<h3
					id={`${prefix}-load-heading`}
					className="text-sm font-semibold text-foreground"
				>
					Load company, fiscal year, and check month
				</h3>
				<div className="mt-2 grid gap-3 sm:grid-cols-3">
					<div>
						<label htmlFor={`${prefix}-company-key`} className={LABEL_CLASS}>
							Company key
						</label>
						<input
							id={`${prefix}-company-key`}
							name="companyKey"
							type="text"
							value={companyKeyInput}
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							aria-describedby={`${prefix}-company-key-help`}
							onChange={(event) => setCompanyKeyInput(event.target.value)}
							className={FIELD_CLASS}
						/>
						<p id={`${prefix}-company-key-help`} className={HELP_CLASS}>
							Enter the company identity exactly as recorded. It is not resolved
							for you.
						</p>
					</div>
					<div>
						<label htmlFor={`${prefix}-fiscal-year`} className={LABEL_CLASS}>
							Fiscal year start
						</label>
						<input
							id={`${prefix}-fiscal-year`}
							name="fiscalYearStart"
							type="date"
							value={fiscalYearInput}
							aria-describedby={`${prefix}-fiscal-year-help`}
							onChange={(event) => setFiscalYearInput(event.target.value)}
							className={FIELD_CLASS}
						/>
						<p id={`${prefix}-fiscal-year-help`} className={HELP_CLASS}>
							1 April, for opening figures.
						</p>
					</div>
					<div>
						<label htmlFor={`${prefix}-check-month`} className={LABEL_CLASS}>
							Check month
						</label>
						<input
							id={`${prefix}-check-month`}
							name="checkMonth"
							type="month"
							value={monthInput}
							aria-describedby={`${prefix}-check-month-help`}
							onChange={(event) => setMonthInput(event.target.value)}
							className={FIELD_CLASS}
						/>
						<p id={`${prefix}-check-month-help`} className={HELP_CLASS}>
							Month to check evidence coverage for.
						</p>
					</div>
				</div>
				{loadError && (
					<p role="alert" className={ALERT_CLASS}>
						{loadError}
					</p>
				)}
				<button type="submit" className={cn(PRIMARY_BUTTON, 'mt-3')}>
					Load statutory evidence
				</button>
			</form>

			{query.isPending && (
				<p role="status" className="mt-3 text-sm text-muted-foreground">
					Loading statutory evidence…
				</p>
			)}
			{query.isError && (
				<div role="alert" className={ALERT_CLASS}>
					<p>Statutory evidence could not be loaded.</p>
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
				<p role="status" className={STATUS_CLASS}>
					{status}
				</p>
			)}
			{actionError && (
				<p role="alert" className={ALERT_CLASS}>
					{actionError}
				</p>
			)}

			{readiness && (
				<section
					aria-labelledby={`${prefix}-readiness-heading`}
					className="mt-4"
				>
					<h3
						id={`${prefix}-readiness-heading`}
						className="text-base font-semibold text-foreground"
					>
						Evidence check for {data?.readinessMonth ?? appliedMonth}
					</h3>
					<p className={HELP_CLASS}>
						Company settings: {readiness.evidence.company.kind}. Employee
						eligibility: {readiness.evidence.employeeEligibility.kind}. This
						check runs without a configured income-tax stage, so
						taxable-earnings and tax-deducted opening gaps for a configured tax
						calculation are not evaluated here.
					</p>
					{readiness.kind === 'ready' ? (
						<p role="status" className={STATUS_CLASS}>
							No blockers were reported for this month.
						</p>
					) : (
						<ul className="mt-2 space-y-2">
							{readiness.reasons.map((reason, index) => (
								<li
									key={`${reason.code}-${index}`}
									className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-foreground"
								>
									<p role="alert">{reason.message}</p>
									<p className={HELP_CLASS}>
										{reason.code}
										{reason.figure ? ` · ${reason.figure}` : ''}
										{reason.months && reason.months.length > 0
											? ` · ${reason.months.join(', ')}`
											: ''}
									</p>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{data && !canUpdate && (
				<p className="mt-3 text-sm text-muted-foreground">
					Your role can read statutory evidence but cannot change it.
				</p>
			)}

			<section
				aria-labelledby={`${prefix}-eligibility-heading`}
				className="mt-5"
			>
				<h3
					id={`${prefix}-eligibility-heading`}
					className="text-base font-semibold text-foreground"
				>
					Employee statutory eligibility
				</h3>
				{data && eligibilityRecords.length === 0 ? (
					<p className="mt-2 text-sm text-muted-foreground">
						No employee statutory eligibility record covers this Employee yet.
					</p>
				) : (
					<ul className="mt-3 space-y-3">
						{eligibilityRecords.map((record) => (
							<RecordRow
								key={record.id}
								title={`Eligibility #${record.id}`}
								status={reviewedLabel(record.reviewedBy, record.reviewedAt)}
								rows={[
									[
										'Effective',
										`${record.effectiveFrom ?? 'Not set'} → ${record.effectiveTo ?? 'open'}`,
									],
									[
										'EPF applicable',
										boolLabel(record.eligibility?.epfApplicable),
									],
									[
										'Contribute on actual PF wage',
										boolLabel(record.eligibility?.contributeOnActualPfWage),
									],
									[
										'Person with disability',
										boolLabel(record.eligibility?.isPersonWithDisability),
									],
									['LWF exempted', boolLabel(record.eligibility?.lwfExempted)],
									[
										'Employment state',
										record.eligibility?.employmentState ?? 'None reviewed',
									],
									[
										'Voluntary Provident Fund',
										record.eligibility?.vpf === null ||
										record.eligibility?.vpf === undefined
											? 'Not recorded'
											: record.eligibility.vpf.kind === 'amount'
												? formatCurrency(record.eligibility.vpf.amount)
												: `${record.eligibility.vpf.percentage}%`,
									],
									[
										'Reviewed by',
										record.reviewedBy !== null && record.reviewedAt
											? `user #${record.reviewedBy} at ${record.reviewedAt}`
											: 'Not reviewed',
									],
								]}
							>
								{canUpdate && (
									<div className="mt-2 flex flex-wrap gap-2">
										<button
											type="button"
											disabled={busy}
											onClick={() => beginEligibility(record, 'edit')}
											className={SECONDARY_BUTTON}
										>
											Edit eligibility #{record.id}
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => beginEligibility(record, 'revision')}
											className={SECONDARY_BUTTON}
										>
											Record eligibility revision for #{record.id}
										</button>
									</div>
								)}
							</RecordRow>
						))}
					</ul>
				)}
				{canUpdate && (
					<button
						type="button"
						disabled={busy}
						onClick={() => beginEligibility(null, 'new')}
						className={cn(PRIMARY_BUTTON, 'mt-3')}
					>
						Record employee eligibility
					</button>
				)}

				{eligibilityEditing && eligibilityDraft && (
					<form
						aria-labelledby={`${prefix}-eligibility-form-heading`}
						onSubmit={saveEligibility}
						className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
					>
						<h4
							id={`${prefix}-eligibility-form-heading`}
							className="text-sm font-semibold text-foreground"
						>
							{eligibilityEditing.target
								? `Review eligibility #${eligibilityEditing.recordId}`
								: eligibilityEditing.recordId
									? `Record a dated eligibility revision from #${eligibilityEditing.recordId}`
									: 'Record employee eligibility'}
						</h4>
						<fieldset className="mt-3">
							<legend className="text-sm font-medium text-foreground">
								Effective dates
							</legend>
							<div className="mt-2 grid gap-3 sm:grid-cols-2">
								<div>
									<label
										htmlFor={`${prefix}-elig-from`}
										className={LABEL_CLASS}
									>
										Effective from
									</label>
									<input
										id={`${prefix}-elig-from`}
										name="eligibilityEffectiveFrom"
										type="date"
										required
										disabled={busy || eligibilityEditing.datesLocked}
										value={eligibilityDraft.effectiveFrom}
										onChange={(event) =>
											setEligibilityDraft(
												(d) => d && { ...d, effectiveFrom: event.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label htmlFor={`${prefix}-elig-to`} className={LABEL_CLASS}>
										Effective to (leave blank for open)
									</label>
									<input
										id={`${prefix}-elig-to`}
										name="eligibilityEffectiveTo"
										type="date"
										disabled={busy || eligibilityEditing.datesLocked}
										value={eligibilityDraft.effectiveTo}
										onChange={(event) =>
											setEligibilityDraft(
												(d) => d && { ...d, effectiveTo: event.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
							</div>
							{eligibilityEditing.datesLocked && (
								<p className={HELP_CLASS}>
									Reviewed dates cannot be changed here. Record a dated revision
									instead.
								</p>
							)}
						</fieldset>
						<fieldset className="mt-4">
							<legend className="text-sm font-medium text-foreground">
								Statutory elections
							</legend>
							<div className="mt-2 grid gap-3 sm:grid-cols-2">
								<BoolSelect
									id={`${prefix}-elig-epf`}
									label="EPF applicable"
									value={eligibilityDraft.epfApplicable}
									disabled={busy}
									onChange={(v) =>
										setEligibilityDraft((d) => d && { ...d, epfApplicable: v })
									}
								/>
								<BoolSelect
									id={`${prefix}-elig-pfwage`}
									label="Contribute on actual PF wage"
									value={eligibilityDraft.contributeOnActualPfWage}
									disabled={busy}
									onChange={(v) =>
										setEligibilityDraft(
											(d) => d && { ...d, contributeOnActualPfWage: v }
										)
									}
								/>
								<BoolSelect
									id={`${prefix}-elig-disability`}
									label="Person with disability"
									value={eligibilityDraft.isPersonWithDisability}
									disabled={busy}
									onChange={(v) =>
										setEligibilityDraft(
											(d) => d && { ...d, isPersonWithDisability: v }
										)
									}
								/>
								<BoolSelect
									id={`${prefix}-elig-lwf`}
									label="LWF exempted"
									value={eligibilityDraft.lwfExempted}
									disabled={busy}
									onChange={(v) =>
										setEligibilityDraft((d) => d && { ...d, lwfExempted: v })
									}
								/>
								<div>
									<label
										htmlFor={`${prefix}-elig-state`}
										className={LABEL_CLASS}
									>
										Employment state
									</label>
									<input
										id={`${prefix}-elig-state`}
										name="employmentState"
										type="text"
										disabled={busy}
										value={eligibilityDraft.employmentState}
										placeholder="None reviewed"
										aria-describedby={`${prefix}-elig-state-help`}
										onChange={(event) =>
											setEligibilityDraft(
												(d) =>
													d && { ...d, employmentState: event.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
									<p id={`${prefix}-elig-state-help`} className={HELP_CLASS}>
										Leave blank only when no state has been reviewed. Blank
										records none reviewed, not a state.
									</p>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-elig-vpf-kind`}
										className={LABEL_CLASS}
									>
										Voluntary Provident Fund election
									</label>
									<select
										id={`${prefix}-elig-vpf-kind`}
										name="vpfKind"
										disabled={busy}
										value={eligibilityDraft.vpfKind}
										onChange={(event) =>
											setEligibilityDraft(
												(d) =>
													d && {
														...d,
														vpfKind: event.target
															.value as EligibilityDraft['vpfKind'],
													}
											)
										}
										className={FIELD_CLASS}
									>
										<option value="none">Not recorded</option>
										<option value="amount">Fixed amount</option>
										<option value="percentage">Percentage</option>
									</select>
								</div>
								{eligibilityDraft.vpfKind !== 'none' && (
									<div>
										<label
											htmlFor={`${prefix}-elig-vpf-value`}
											className={LABEL_CLASS}
										>
											{eligibilityDraft.vpfKind === 'amount'
												? 'VPF amount'
												: 'VPF percentage'}
										</label>
										<input
											id={`${prefix}-elig-vpf-value`}
											name="vpfValue"
											type="text"
											inputMode="decimal"
											required
											disabled={busy}
											value={eligibilityDraft.vpfValue}
											onChange={(event) =>
												setEligibilityDraft(
													(d) => d && { ...d, vpfValue: event.target.value }
												)
											}
											className={FIELD_CLASS}
										/>
									</div>
								)}
							</div>
						</fieldset>
						{eligibilityError && (
							<p role="alert" className={ALERT_CLASS}>
								{eligibilityError}
							</p>
						)}
						<div className="mt-4 flex flex-wrap gap-2">
							<button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
								{busy ? 'Saving…' : 'Save employee eligibility'}
							</button>
							<button
								type="button"
								disabled={busy}
								onClick={closeEligibility}
								className={SECONDARY_BUTTON}
							>
								Cancel eligibility
							</button>
						</div>
					</form>
				)}
			</section>

			<section aria-labelledby={`${prefix}-openings-heading`} className="mt-5">
				<h3
					id={`${prefix}-openings-heading`}
					className="text-base font-semibold text-foreground"
				>
					Reviewed opening figures
				</h3>
				{appliedFiscalYear === '' ? (
					<p className="mt-2 text-sm text-muted-foreground">
						Enter the fiscal year start and load the evidence to see opening
						figures.
					</p>
				) : openingRecords.length === 0 ? (
					<p className="mt-2 text-sm text-muted-foreground">
						No opening figures recorded for fiscal year starting{' '}
						{appliedFiscalYear}.
					</p>
				) : (
					<ul className="mt-3 space-y-3">
						{openingRecords.map((record) => (
							<RecordRow
								key={record.id}
								title={`Opening figures #${record.id}`}
								status={reviewedLabel(record.reviewedBy, record.reviewedAt)}
								rows={[
									['Fiscal year start', record.fiscalYearStart],
									[
										'Taxable earnings opening',
										record.openings.taxableEarningsOpening
											? `${formatCurrency(record.openings.taxableEarningsOpening.amount)} · ${coverageText(record.openings.taxableEarningsOpening)}`
											: 'Not asserted',
									],
									[
										'Tax deducted opening',
										record.openings.taxDeductedOpening
											? `${formatCurrency(record.openings.taxDeductedOpening.amount)} · ${coverageText(record.openings.taxDeductedOpening)}`
											: 'Not asserted',
									],
									[
										'Professional Tax opening',
										record.openings.professionalTaxOpening
											? `Gross ${formatCurrency(record.openings.professionalTaxOpening.grossAmount)}, Tax ${formatCurrency(record.openings.professionalTaxOpening.professionalTaxAmount)} · ${coverageText(record.openings.professionalTaxOpening)}`
											: 'Not asserted',
									],
									[
										'Other-source income',
										record.openings.otherIncomes !== null
											? formatCurrency(record.openings.otherIncomes)
											: 'Not asserted',
									],
									[
										'Reviewed by',
										`user #${record.reviewedBy} at ${record.reviewedAt}`,
									],
								]}
							>
								{canUpdate && (
									<button
										type="button"
										disabled={busy}
										onClick={() => beginOpening(record)}
										className={cn(SECONDARY_BUTTON, 'mt-2')}
									>
										Edit opening figures #{record.id}
									</button>
								)}
							</RecordRow>
						))}
					</ul>
				)}
				{canUpdate && (
					<button
						type="button"
						disabled={busy}
						onClick={() => beginOpening(null)}
						className={cn(PRIMARY_BUTTON, 'mt-3')}
					>
						Record opening figures
					</button>
				)}

				{openingEditing && openingDraft && (
					<form
						aria-labelledby={`${prefix}-opening-form-heading`}
						onSubmit={saveOpening}
						className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
					>
						<h4
							id={`${prefix}-opening-form-heading`}
							className="text-sm font-semibold text-foreground"
						>
							{openingEditing.target
								? `Review opening figures #${openingEditing.recordId}`
								: 'Record opening figures'}
						</h4>
						<div className="mt-3 max-w-sm">
							<label htmlFor={`${prefix}-opening-fy`} className={LABEL_CLASS}>
								Fiscal year start
							</label>
							<input
								id={`${prefix}-opening-fy`}
								name="openingFiscalYearStart"
								type="date"
								required
								disabled={busy || openingEditing.datesLocked}
								value={openingDraft.fiscalYearStart}
								aria-describedby={`${prefix}-opening-fy-help`}
								onChange={(event) =>
									setOpeningDraft(
										(d) => d && { ...d, fiscalYearStart: event.target.value }
									)
								}
								className={FIELD_CLASS}
							/>
							<p id={`${prefix}-opening-fy-help`} className={HELP_CLASS}>
								1 April. The fiscal year of reviewed opening figures cannot be
								changed.
							</p>
						</div>

						<fieldset className="mt-4">
							<legend className="text-sm font-medium text-foreground">
								Taxable earnings opening
							</legend>
							<p className={HELP_CLASS}>
								Leave the amount blank to assert nothing. Enter 0.00 only for a
								recorded zero.
							</p>
							<div className="mt-2 grid gap-3 sm:grid-cols-3">
								<div>
									<label
										htmlFor={`${prefix}-taxable-amount`}
										className={LABEL_CLASS}
									>
										Taxable earnings amount
									</label>
									<input
										id={`${prefix}-taxable-amount`}
										name="taxableAmount"
										type="text"
										inputMode="decimal"
										disabled={busy}
										value={openingDraft.taxableAmount}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxableAmount: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-taxable-from`}
										className={LABEL_CLASS}
									>
										Taxable earnings cover from month
									</label>
									<input
										id={`${prefix}-taxable-from`}
										name="taxableFrom"
										type="month"
										disabled={busy}
										value={openingDraft.taxableFrom}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxableFrom: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-taxable-through`}
										className={LABEL_CLASS}
									>
										Taxable earnings cover through month
									</label>
									<input
										id={`${prefix}-taxable-through`}
										name="taxableThrough"
										type="month"
										disabled={busy}
										value={openingDraft.taxableThrough}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxableThrough: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
							</div>
						</fieldset>

						<fieldset className="mt-4">
							<legend className="text-sm font-medium text-foreground">
								Tax deducted opening
							</legend>
							<p className={HELP_CLASS}>
								Leave the amount blank to assert nothing. Months with a recorded
								Payroll Slip must not be covered.
							</p>
							<div className="mt-2 grid gap-3 sm:grid-cols-3">
								<div>
									<label
										htmlFor={`${prefix}-tax-amount`}
										className={LABEL_CLASS}
									>
										Tax deducted amount
									</label>
									<input
										id={`${prefix}-tax-amount`}
										name="taxAmount"
										type="text"
										inputMode="decimal"
										disabled={busy}
										value={openingDraft.taxAmount}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxAmount: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label htmlFor={`${prefix}-tax-from`} className={LABEL_CLASS}>
										Tax deducted cover from month
									</label>
									<input
										id={`${prefix}-tax-from`}
										name="taxFrom"
										type="month"
										disabled={busy}
										value={openingDraft.taxFrom}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxFrom: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-tax-through`}
										className={LABEL_CLASS}
									>
										Tax deducted cover through month
									</label>
									<input
										id={`${prefix}-tax-through`}
										name="taxThrough"
										type="month"
										disabled={busy}
										value={openingDraft.taxThrough}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, taxThrough: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
							</div>
						</fieldset>

						<fieldset className="mt-4">
							<legend className="text-sm font-medium text-foreground">
								Professional Tax opening
							</legend>
							<p className={HELP_CLASS}>
								Leave both amounts blank to assert nothing.
							</p>
							<div className="mt-2 grid gap-3 sm:grid-cols-4">
								<div>
									<label htmlFor={`${prefix}-pt-gross`} className={LABEL_CLASS}>
										Gross amount
									</label>
									<input
										id={`${prefix}-pt-gross`}
										name="ptGrossAmount"
										type="text"
										inputMode="decimal"
										disabled={busy}
										value={openingDraft.ptGrossAmount}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, ptGrossAmount: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label htmlFor={`${prefix}-pt-tax`} className={LABEL_CLASS}>
										Professional Tax amount
									</label>
									<input
										id={`${prefix}-pt-tax`}
										name="ptTaxAmount"
										type="text"
										inputMode="decimal"
										disabled={busy}
										value={openingDraft.ptTaxAmount}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, ptTaxAmount: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label htmlFor={`${prefix}-pt-from`} className={LABEL_CLASS}>
										Professional Tax cover from month
									</label>
									<input
										id={`${prefix}-pt-from`}
										name="ptFrom"
										type="month"
										disabled={busy}
										value={openingDraft.ptFrom}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, ptFrom: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label
										htmlFor={`${prefix}-pt-through`}
										className={LABEL_CLASS}
									>
										Professional Tax cover through month
									</label>
									<input
										id={`${prefix}-pt-through`}
										name="ptThrough"
										type="month"
										disabled={busy}
										value={openingDraft.ptThrough}
										onChange={(e) =>
											setOpeningDraft(
												(d) => d && { ...d, ptThrough: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
							</div>
						</fieldset>

						<div className="mt-4 max-w-sm">
							<label
								htmlFor={`${prefix}-other-incomes`}
								className={LABEL_CLASS}
							>
								Other-source income
							</label>
							<input
								id={`${prefix}-other-incomes`}
								name="otherIncomes"
								type="text"
								inputMode="decimal"
								disabled={busy}
								value={openingDraft.otherIncomes}
								placeholder="Not asserted"
								aria-describedby={`${prefix}-other-incomes-help`}
								onChange={(e) =>
									setOpeningDraft(
										(d) => d && { ...d, otherIncomes: e.target.value }
									)
								}
								className={FIELD_CLASS}
							/>
							<p id={`${prefix}-other-incomes-help`} className={HELP_CLASS}>
								Blank asserts nothing. Enter 0.00 only when zero is the reviewed
								amount.
							</p>
						</div>

						{openingError && (
							<p role="alert" className={ALERT_CLASS}>
								{openingError}
							</p>
						)}
						<div className="mt-4 flex flex-wrap gap-2">
							<button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
								{busy ? 'Saving…' : 'Save opening figures'}
							</button>
							<button
								type="button"
								disabled={busy}
								onClick={closeOpening}
								className={SECONDARY_BUTTON}
							>
								Cancel opening figures
							</button>
						</div>
					</form>
				)}
			</section>

			<section aria-labelledby={`${prefix}-company-heading`} className="mt-5">
				<h3
					id={`${prefix}-company-heading`}
					className="text-base font-semibold text-foreground"
				>
					Company statutory settings
				</h3>
				{appliedCompanyKey === '' ? (
					<p className="mt-2 text-sm text-muted-foreground">
						Enter the company key and load the evidence to see company settings.
					</p>
				) : companyRecords.length === 0 ? (
					<p className="mt-2 text-sm text-muted-foreground">
						No company statutory settings recorded for company key{' '}
						{appliedCompanyKey}.
					</p>
				) : (
					<ul className="mt-3 space-y-3">
						{companyRecords.map((record) => (
							<RecordRow
								key={record.id}
								title={`Company settings #${record.id}`}
								status={reviewedLabel(record.reviewedBy, record.reviewedAt)}
								rows={[
									['Company key', record.companyKey],
									[
										'Effective',
										`${record.effectiveFrom ?? 'Not set'} → ${record.effectiveTo ?? 'open'}`,
									],
									['EPF enabled', boolLabel(record.settings?.epfEnabled)],
									['ESIC enabled', boolLabel(record.settings?.esicEnabled)],
									[
										'Professional Tax enabled',
										boolLabel(record.settings?.professionalTaxEnabled),
									],
									['LWF enabled', boolLabel(record.settings?.lwfEnabled)],
									[
										'Multi-company enabled',
										boolLabel(record.settings?.multiCompanyEnabled),
									],
									[
										'Company configured',
										record.settings?.multiCompanyEnabled
											? boolLabel(record.settings.companyConfigured)
											: 'Not applicable',
									],
									[
										'Reviewed by',
										record.reviewedBy !== null && record.reviewedAt
											? `user #${record.reviewedBy} at ${record.reviewedAt}`
											: 'Not reviewed',
									],
								]}
							>
								{canUpdate && (
									<div className="mt-2 flex flex-wrap gap-2">
										<button
											type="button"
											disabled={busy}
											onClick={() => beginCompany(record, 'edit')}
											className={SECONDARY_BUTTON}
										>
											Edit company settings #{record.id}
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => beginCompany(record, 'revision')}
											className={SECONDARY_BUTTON}
										>
											Record company settings revision for #{record.id}
										</button>
									</div>
								)}
							</RecordRow>
						))}
					</ul>
				)}
				{canUpdate && (
					<button
						type="button"
						disabled={busy}
						onClick={() => beginCompany(null, 'new')}
						className={cn(PRIMARY_BUTTON, 'mt-3')}
					>
						Record company settings
					</button>
				)}

				{companyEditing && companyDraft && (
					<form
						aria-labelledby={`${prefix}-company-form-heading`}
						onSubmit={saveCompany}
						className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
					>
						<h4
							id={`${prefix}-company-form-heading`}
							className="text-sm font-semibold text-foreground"
						>
							{companyEditing.target
								? `Review company settings #${companyEditing.recordId}`
								: companyEditing.recordId
									? `Record a dated company settings revision from #${companyEditing.recordId}`
									: 'Record company settings'}
						</h4>
						<p className={HELP_CLASS}>
							Company key: {appliedCompanyKey || 'not loaded'}.
						</p>
						<fieldset className="mt-3">
							<legend className="text-sm font-medium text-foreground">
								Effective dates
							</legend>
							<div className="mt-2 grid gap-3 sm:grid-cols-2">
								<div>
									<label
										htmlFor={`${prefix}-comp-from`}
										className={LABEL_CLASS}
									>
										Effective from
									</label>
									<input
										id={`${prefix}-comp-from`}
										name="companyEffectiveFrom"
										type="date"
										required
										disabled={busy || companyEditing.datesLocked}
										value={companyDraft.effectiveFrom}
										onChange={(e) =>
											setCompanyDraft(
												(d) => d && { ...d, effectiveFrom: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
								<div>
									<label htmlFor={`${prefix}-comp-to`} className={LABEL_CLASS}>
										Effective to (leave blank for open)
									</label>
									<input
										id={`${prefix}-comp-to`}
										name="companyEffectiveTo"
										type="date"
										disabled={busy || companyEditing.datesLocked}
										value={companyDraft.effectiveTo}
										onChange={(e) =>
											setCompanyDraft(
												(d) => d && { ...d, effectiveTo: e.target.value }
											)
										}
										className={FIELD_CLASS}
									/>
								</div>
							</div>
							{companyEditing.datesLocked && (
								<p className={HELP_CLASS}>
									Reviewed dates cannot be changed here. Record a dated revision
									instead.
								</p>
							)}
						</fieldset>
						<fieldset className="mt-4">
							<legend className="text-sm font-medium text-foreground">
								Payroll Settings toggles
							</legend>
							<div className="mt-2 grid gap-3 sm:grid-cols-2">
								<BoolSelect
									id={`${prefix}-comp-epf`}
									label="EPF enabled"
									value={companyDraft.epfEnabled}
									disabled={busy}
									onChange={(v) =>
										setCompanyDraft((d) => d && { ...d, epfEnabled: v })
									}
								/>
								<BoolSelect
									id={`${prefix}-comp-esic`}
									label="ESIC enabled"
									value={companyDraft.esicEnabled}
									disabled={busy}
									onChange={(v) =>
										setCompanyDraft((d) => d && { ...d, esicEnabled: v })
									}
								/>
								<BoolSelect
									id={`${prefix}-comp-pt`}
									label="Professional Tax enabled"
									value={companyDraft.professionalTaxEnabled}
									disabled={busy}
									onChange={(v) =>
										setCompanyDraft(
											(d) => d && { ...d, professionalTaxEnabled: v }
										)
									}
								/>
								<BoolSelect
									id={`${prefix}-comp-lwf`}
									label="LWF enabled"
									value={companyDraft.lwfEnabled}
									disabled={busy}
									onChange={(v) =>
										setCompanyDraft((d) => d && { ...d, lwfEnabled: v })
									}
								/>
								<BoolSelect
									id={`${prefix}-comp-multi`}
									label="Multi-company enabled"
									value={companyDraft.multiCompanyEnabled}
									disabled={busy}
									onChange={(v) =>
										setCompanyDraft(
											(d) => d && { ...d, multiCompanyEnabled: v }
										)
									}
								/>
								{companyDraft.multiCompanyEnabled === 'true' && (
									<BoolSelect
										id={`${prefix}-comp-configured`}
										label="Company has a Payroll Settings row"
										value={companyDraft.companyConfigured}
										disabled={busy}
										help="Required when multi-company Payroll Settings are enabled."
										onChange={(v) =>
											setCompanyDraft(
												(d) => d && { ...d, companyConfigured: v }
											)
										}
									/>
								)}
							</div>
						</fieldset>
						{companyError && (
							<p role="alert" className={ALERT_CLASS}>
								{companyError}
							</p>
						)}
						<div className="mt-4 flex flex-wrap gap-2">
							<button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
								{busy ? 'Saving…' : 'Save company settings'}
							</button>
							<button
								type="button"
								disabled={busy}
								onClick={closeCompany}
								className={SECONDARY_BUTTON}
							>
								Cancel company settings
							</button>
						</div>
					</form>
				)}
			</section>
		</section>
	);
}
