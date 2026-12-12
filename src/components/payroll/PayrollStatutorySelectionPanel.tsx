'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from '@/lib/cn';
import { ApiError, apiGet, apiPost } from '@/lib/api-client';
import type {
	PayrollStatutorySelectionCommand,
	RecordedPayrollStatutorySelection,
	StoredPayrollStatutorySelectionRow,
} from '@/server/payroll/statutory-selection';

/**
 * Reviewed statutory tax selection (#501, ADR-0040).
 *
 * Operators record one explicit effective-dated selection here and read back
 * the stored selections. Nothing supplies a default tax choice: every field
 * starts blank, a period with no covering reviewed selection stays blocked
 * at calculation time, and recording a selection does not activate the new
 * calculation or create a Payroll Run. Revising a reviewed row keeps its
 * effective and payroll-period dates locked; a new dated selection is the
 * way to change the window.
 */

const FIELD_CLASS =
	'w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON =
	'inline-flex min-h-10 items-center justify-center rounded-lg border border-input bg-card px-3 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
const LABEL_CLASS = 'mb-1 block text-sm font-medium text-foreground';
const HELP_CLASS = 'mt-1 text-xs text-muted-foreground';
const ERROR_CLASS = 'mt-1 text-xs font-medium text-red-700';
const ALERT_CLASS =
	'mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800';
const STATUS_CLASS =
	'mt-3 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800';

const SELECTIONS_URL = '/api/payroll/statutory-selection';
const SELECTIONS_QUERY_KEY = ['payroll-statutory-selections'] as const;

interface SelectionsPayload {
	success: true;
	data: {
		selections: StoredPayrollStatutorySelectionRow[];
		canUpdate: boolean;
		taxSlabNames: string[];
	};
}

interface RecordPayload {
	success: true;
	data: RecordedPayrollStatutorySelection;
}

type YesNo = '' | 'true' | 'false';

type FieldKey =
	| 'companyKey'
	| 'taxSlabName'
	| 'effectiveFrom'
	| 'effectiveTo'
	| 'payrollPeriodStartDate'
	| 'payrollPeriodEndDate'
	| 'taxableEarningCodes'
	| 'tdsComponentCode'
	| 'tdsPrecision'
	| 'tdsDependsOnPaymentDays'
	| 'componentNames';

interface NameRow {
	key: number;
	code: string;
	name: string;
}

interface Draft {
	companyKey: string;
	taxSlabName: string;
	effectiveFrom: string;
	effectiveTo: string;
	openEnded: boolean;
	payrollPeriodStartDate: string;
	payrollPeriodEndDate: string;
	taxableEarningCodesText: string;
	tdsComponentCode: string;
	tdsPrecision: string;
	tdsDependsOnPaymentDays: YesNo;
}

const EMPTY_DRAFT: Draft = {
	companyKey: '',
	taxSlabName: '',
	effectiveFrom: '',
	effectiveTo: '',
	openEnded: false,
	payrollPeriodStartDate: '',
	payrollPeriodEndDate: '',
	taxableEarningCodesText: '',
	tdsComponentCode: '',
	tdsPrecision: '',
	tdsDependsOnPaymentDays: '',
};

const FIELD_LABELS: Record<FieldKey, string> = {
	companyKey: 'Company key',
	taxSlabName: 'Tax slab',
	effectiveFrom: 'Effective from',
	effectiveTo: 'Effective to',
	payrollPeriodStartDate: 'Payroll period start date',
	payrollPeriodEndDate: 'Payroll period end date',
	taxableEarningCodes: 'Taxable earning codes',
	tdsComponentCode: 'TDS component code',
	tdsPrecision: 'TDS precision',
	tdsDependsOnPaymentDays: 'TDS depends on payment days',
	componentNames: 'Component names',
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CODE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_CODES: Record<string, true> = {
	payment_days: true,
	total_working_days: true,
	gross_pay: true,
	leave_without_pay: true,
};

function isValidDay(value: string): boolean {
	if (!DAY_PATTERN.test(value)) return false;
	const [year, month, day] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === (month ?? 1) - 1 &&
		date.getUTCDate() === day
	);
}

function isUsableCode(value: string): boolean {
	return (
		CODE_PATTERN.test(value) &&
		!Object.prototype.hasOwnProperty.call(RESERVED_CODES, value)
	);
}

function parseTaxableCodes(text: string): string[] {
	return text
		.split(',')
		.map((code) => code.trim())
		.filter((code) => code !== '');
}

function refusalCode(error: unknown): string | null {
	if (!(error instanceof ApiError)) return null;
	const details: unknown = error.details;
	if (
		details !== null &&
		typeof details === 'object' &&
		'code' in details &&
		typeof details.code === 'string'
	) {
		return details.code;
	}
	return null;
}

function storedText(value: unknown): string {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : '—';
}

function storedCodesText(value: unknown): string {
	if (Array.isArray(value)) {
		const codes = value.filter(
			(code): code is string => typeof code === 'string' && code.trim() !== ''
		);
		return codes.length > 0 ? codes.join(', ') : '—';
	}
	return storedText(value);
}

function storedNameEntries(
	value: unknown
): ReadonlyArray<readonly [string, string]> {
	if (value === null || typeof value !== 'object' || Array.isArray(value))
		return [];
	return Object.entries(value as Record<string, unknown>).map(
		([code, name]) => [code, typeof name === 'string' ? name : '—'] as const
	);
}

function storedBoolText(value: unknown): string {
	if (value === true || value === 1 || value === '1') return 'Yes';
	if (value === false || value === 0 || value === '0') return 'No';
	return '—';
}

function storedPrecisionText(value: unknown): string {
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim()))
		return String(Number(value.trim()));
	return '—';
}

function draftCodesText(value: unknown): string {
	if (!Array.isArray(value)) return typeof value === 'string' ? value : '';
	return value
		.filter((code): code is string => typeof code === 'string')
		.join(', ');
}

function draftBool(value: unknown): YesNo {
	if (value === true || value === 1 || value === '1') return 'true';
	if (value === false || value === 0 || value === '0') return 'false';
	return '';
}

function draftPrecision(value: unknown): string {
	const parsed =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
				? Number(value.trim())
				: Number.NaN;
	return Number.isInteger(parsed) && parsed >= 0 && parsed <= 6
		? String(parsed)
		: '';
}

function SelectionRow({
	selection,
	canUpdate,
	isTarget,
	onRevise,
}: {
	selection: StoredPayrollStatutorySelectionRow;
	canUpdate: boolean;
	isTarget: boolean;
	onRevise: (selection: StoredPayrollStatutorySelectionRow) => void;
}) {
	const nameEntries = storedNameEntries(selection.componentNames);
	const rows: ReadonlyArray<readonly [string, string]> = [
		['Company', storedText(selection.companyKey)],
		[
			'Effective',
			`${selection.effectiveFrom ?? '—'} → ${selection.effectiveTo ?? 'open-ended'}`,
		],
		[
			'Payroll period',
			`${selection.payrollPeriodStartDate ?? 'Not recorded'} → ${selection.payrollPeriodEndDate ?? 'Not recorded'}`,
		],
		['Tax slab', storedText(selection.taxSlabName)],
		['Taxable earning codes', storedCodesText(selection.taxableEarningCodes)],
		['TDS component code', storedText(selection.tdsComponentCode)],
		['TDS precision', storedPrecisionText(selection.tdsPrecision)],
		[
			'TDS depends on payment days',
			storedBoolText(selection.tdsDependsOnPaymentDays),
		],
		[
			'Reviewed by',
			selection.reviewedBy !== null
				? `user #${selection.reviewedBy}`
				: 'Not recorded',
		],
		['Reviewed at', selection.reviewedAt ?? 'Not recorded'],
	];
	return (
		<li className="rounded-lg border border-border p-3">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h4 className="text-sm font-semibold text-foreground">
					Selection #{selection.id}
				</h4>
				<p className="text-xs font-medium text-muted-foreground">
					version {selection.version}
				</p>
			</div>
			<dl className="mt-2 space-y-1 text-sm">
				{rows.map(([label, value]) => (
					<div key={label} className="flex flex-wrap justify-between gap-2">
						<dt className="text-muted-foreground">{label}</dt>
						<dd className="font-medium text-foreground">{value}</dd>
					</div>
				))}
				<div className="flex flex-wrap justify-between gap-2">
					<dt className="text-muted-foreground">Component names</dt>
					<dd className="font-medium text-foreground">
						{nameEntries.length === 0
							? '—'
							: nameEntries
									.map(([code, name]) => `${code} → ${name}`)
									.join(', ')}
					</dd>
				</div>
			</dl>
			{canUpdate && (
				<button
					type="button"
					onClick={() => onRevise(selection)}
					className={cn(SECONDARY_BUTTON, 'mt-3')}
					aria-pressed={isTarget}
				>
					{isTarget
						? `Revising selection #${selection.id}`
						: `Revise selection #${selection.id}`}
				</button>
			)}
		</li>
	);
}

export function PayrollStatutorySelectionPanel() {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
	const queryClient = useQueryClient();
	const query = useQuery<SelectionsPayload>({
		queryKey: SELECTIONS_QUERY_KEY,
		queryFn: () => apiGet<SelectionsPayload>(SELECTIONS_URL),
	});
	const command = useMutation<
		RecordedPayrollStatutorySelection,
		Error,
		PayrollStatutorySelectionCommand
	>({
		mutationFn: async (input) => {
			const response = await apiPost<RecordPayload>(SELECTIONS_URL, input);
			return response.data;
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: SELECTIONS_QUERY_KEY,
			});
		},
	});
	const busy = command.isPending;

	const nextNameKey = useRef(1);
	const newNameRow = (): NameRow => ({
		key: nextNameKey.current++,
		code: '',
		name: '',
	});
	const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
	const [nameRows, setNameRows] = useState<NameRow[]>(() => [
		{ key: 0, code: '', name: '' },
	]);
	const [target, setTarget] = useState<{ id: number; version: number } | null>(
		null
	);
	const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
	const [status, setStatus] = useState('');
	const [serverError, setServerError] = useState<{
		message: string;
		code: string | null;
	} | null>(null);
	const errorSummaryRef = useRef<HTMLDivElement>(null);

	const selections = query.data?.data.selections ?? [];
	const canUpdate = query.data?.data.canUpdate ?? false;
	const taxSlabNames = query.data?.data.taxSlabNames ?? [];
	const targetSelection =
		target === null
			? null
			: (selections.find((row) => row.id === target.id) ?? null);
	const targetReviewed =
		targetSelection !== null &&
		targetSelection.reviewedBy !== null &&
		targetSelection.reviewedAt !== null;
	const errorEntries = (
		Object.entries(errors) as Array<[FieldKey, string]>
	).filter(([, message]) => message !== '');

	useEffect(() => {
		if (Object.keys(errors).length > 0) errorSummaryRef.current?.focus();
	}, [errors]);

	const fieldId = (field: FieldKey) => `${prefix}-${field}`;
	const helpId = (field: FieldKey) => `${prefix}-${field}-help`;
	const errorId = (field: FieldKey) => `${prefix}-${field}-error`;
	const describedBy = (field: FieldKey, hasHelp: boolean) => {
		const ids = [
			hasHelp ? helpId(field) : undefined,
			errors[field] ? errorId(field) : undefined,
		].filter(Boolean);
		return ids.length > 0 ? ids.join(' ') : undefined;
	};
	const invalidProps = (field: FieldKey) =>
		errors[field]
			? { 'aria-invalid': true as const }
			: { 'aria-invalid': false as const };

	const updateDraft = (patch: Partial<Draft>) => {
		setDraft((previous) => ({ ...previous, ...patch }));
		setErrors((previous) => {
			const next = { ...previous };
			for (const key of Object.keys(patch) as Array<keyof Draft>) {
				if (key in FIELD_LABELS) delete next[key as FieldKey];
			}
			if ('openEnded' in patch) delete next.effectiveTo;
			return next;
		});
	};

	const updateNameRow = (key: number, patch: Partial<NameRow>) => {
		setNameRows((previous) =>
			previous.map((row) => (row.key === key ? { ...row, ...patch } : row))
		);
		setErrors((previous) => {
			if (!previous.componentNames) return previous;
			const next = { ...previous };
			delete next.componentNames;
			return next;
		});
	};

	const resetForm = () => {
		setDraft(EMPTY_DRAFT);
		setNameRows([newNameRow()]);
		setTarget(null);
		setErrors({});
	};

	const reviseSelection = (selection: StoredPayrollStatutorySelectionRow) => {
		const entries = storedNameEntries(selection.componentNames);
		setDraft({
			companyKey:
				typeof selection.companyKey === 'string' ? selection.companyKey : '',
			taxSlabName:
				storedText(selection.taxSlabName) === '—'
					? ''
					: storedText(selection.taxSlabName),
			effectiveFrom: selection.effectiveFrom ?? '',
			effectiveTo: selection.effectiveTo ?? '',
			openEnded: selection.effectiveTo === null,
			payrollPeriodStartDate: selection.payrollPeriodStartDate ?? '',
			payrollPeriodEndDate: selection.payrollPeriodEndDate ?? '',
			taxableEarningCodesText: draftCodesText(selection.taxableEarningCodes),
			tdsComponentCode:
				storedText(selection.tdsComponentCode) === '—'
					? ''
					: storedText(selection.tdsComponentCode),
			tdsPrecision: draftPrecision(selection.tdsPrecision),
			tdsDependsOnPaymentDays: draftBool(selection.tdsDependsOnPaymentDays),
		});
		setNameRows(
			entries.length > 0
				? entries.map(([code, name]) => ({
						key: nextNameKey.current++,
						code,
						name: name === '—' ? '' : name,
					}))
				: [newNameRow()]
		);
		setTarget({ id: selection.id, version: selection.version });
		setErrors({});
		setServerError(null);
		setStatus('');
	};

	const validate = (
		candidate: Draft,
		rows: NameRow[]
	): Partial<Record<FieldKey, string>> => {
		const next: Partial<Record<FieldKey, string>> = {};
		const companyKey = candidate.companyKey.trim();
		if (companyKey === '') {
			next.companyKey = 'Enter the company identity exactly as resolved.';
		} else if (companyKey.length > 100) {
			next.companyKey = 'Keep the company key to 100 characters or fewer.';
		}
		if (candidate.taxSlabName === '') {
			next.taxSlabName = 'Choose a pinned tax slab.';
		} else if (
			taxSlabNames.length > 0 &&
			!taxSlabNames.includes(candidate.taxSlabName)
		) {
			next.taxSlabName = 'Choose a pinned tax slab from the list.';
		}
		if (candidate.effectiveFrom === '') {
			next.effectiveFrom = 'Enter the effective from date.';
		} else if (!isValidDay(candidate.effectiveFrom)) {
			next.effectiveFrom = 'Enter a valid effective from date.';
		}
		if (!candidate.openEnded) {
			if (candidate.effectiveTo === '') {
				next.effectiveTo =
					'Enter the effective to date, or choose no end date (open-ended).';
			} else if (!isValidDay(candidate.effectiveTo)) {
				next.effectiveTo = 'Enter a valid effective to date.';
			} else if (
				isValidDay(candidate.effectiveFrom) &&
				candidate.effectiveTo < candidate.effectiveFrom
			) {
				next.effectiveTo = 'End date must be on or after the start date.';
			}
		}
		if (candidate.payrollPeriodStartDate === '') {
			next.payrollPeriodStartDate = 'Enter the payroll period start date.';
		} else if (!isValidDay(candidate.payrollPeriodStartDate)) {
			next.payrollPeriodStartDate = 'Enter a valid payroll period start date.';
		}
		if (candidate.payrollPeriodEndDate === '') {
			next.payrollPeriodEndDate = 'Enter the payroll period end date.';
		} else if (!isValidDay(candidate.payrollPeriodEndDate)) {
			next.payrollPeriodEndDate = 'Enter a valid payroll period end date.';
		} else if (
			isValidDay(candidate.payrollPeriodStartDate) &&
			candidate.payrollPeriodEndDate < candidate.payrollPeriodStartDate
		) {
			next.payrollPeriodEndDate =
				'Payroll period end date must be on or after the start date.';
		}
		if (
			isValidDay(candidate.effectiveFrom) &&
			isValidDay(candidate.payrollPeriodEndDate) &&
			candidate.effectiveFrom > candidate.payrollPeriodEndDate
		) {
			next.effectiveFrom =
				'The effective window must overlap the payroll period. Choose dates that overlap.';
		} else if (
			!candidate.openEnded &&
			isValidDay(candidate.effectiveTo) &&
			isValidDay(candidate.payrollPeriodStartDate) &&
			candidate.effectiveTo < candidate.payrollPeriodStartDate
		) {
			next.effectiveTo =
				'The effective window must overlap the payroll period. Choose dates that overlap.';
		}
		const codes = parseTaxableCodes(candidate.taxableEarningCodesText);
		if (codes.length === 0) {
			next.taxableEarningCodes = 'Name at least one taxable earning code.';
		} else if (!codes.every(isUsableCode)) {
			next.taxableEarningCodes =
				'Use valid non-reserved component codes, separated by commas.';
		} else if (new Set(codes).size !== codes.length) {
			next.taxableEarningCodes = 'Taxable earning codes must be unique.';
		}
		const tdsCode = candidate.tdsComponentCode.trim();
		if (tdsCode === '') {
			next.tdsComponentCode = 'Enter the TDS component code.';
		} else if (!isUsableCode(tdsCode)) {
			next.tdsComponentCode = 'Enter a valid non-reserved TDS component code.';
		} else if (codes.includes(tdsCode)) {
			next.tdsComponentCode =
				'The TDS component code cannot also be a taxable earning code.';
		}
		if (candidate.tdsPrecision === '') {
			next.tdsPrecision = 'Choose a TDS precision.';
		} else {
			const precision = Number(candidate.tdsPrecision);
			if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
				next.tdsPrecision = 'TDS precision must be between 0 and 6.';
			}
		}
		if (candidate.tdsDependsOnPaymentDays === '') {
			next.tdsDependsOnPaymentDays = 'Choose Yes or No.';
		}
		const filledRows = rows.filter(
			(row) => row.code.trim() !== '' || row.name.trim() !== ''
		);
		const seenNames = new Set<string>();
		for (const row of filledRows) {
			const code = row.code.trim();
			const name = row.name.trim();
			if (code === '' || name === '') {
				next.componentNames =
					'Enter both a code and a display name for each component name row, or remove the blank row.';
				break;
			}
			if (!isUsableCode(code)) {
				next.componentNames = `Component-name code "${code}" is not a valid non-reserved code.`;
				break;
			}
			if (row.name.length > 100) {
				next.componentNames =
					'Keep each component name to 100 characters or fewer.';
				break;
			}
			if (seenNames.has(name)) {
				next.componentNames = `Component name "${name}" is mapped more than once.`;
				break;
			}
			seenNames.add(name);
		}
		if (!next.componentNames) {
			const rowCodes = filledRows.map((row) => row.code.trim());
			if (new Set(rowCodes).size !== rowCodes.length) {
				next.componentNames =
					'Each component code can have only one display name.';
			}
		}
		return next;
	};

	const saveSelection = async (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		const fieldErrors = validate(draft, nameRows);
		if (Object.keys(fieldErrors).length > 0) {
			setErrors(fieldErrors);
			setServerError(null);
			return;
		}
		const tdsPrecision = Number(draft.tdsPrecision);
		const componentNames: Record<string, string> = {};
		for (const row of nameRows) {
			const code = row.code.trim();
			if (code === '') continue;
			componentNames[code] = row.name.trim();
		}
		const input: PayrollStatutorySelectionCommand = {
			companyKey: draft.companyKey.trim(),
			taxSlabName: draft.taxSlabName,
			effectiveFrom: draft.effectiveFrom,
			effectiveTo: draft.openEnded ? null : draft.effectiveTo,
			payrollPeriodStartDate: draft.payrollPeriodStartDate,
			payrollPeriodEndDate: draft.payrollPeriodEndDate,
			taxableEarningCodes: parseTaxableCodes(draft.taxableEarningCodesText),
			tdsComponentCode: draft.tdsComponentCode.trim(),
			tdsPrecision,
			tdsDependsOnPaymentDays: draft.tdsDependsOnPaymentDays === 'true',
			componentNames,
			target,
		};
		setServerError(null);
		setStatus('');
		try {
			await command.mutateAsync(input);
			resetForm();
			setStatus('Payroll statutory selection recorded.');
		} catch (error) {
			setServerError({
				message:
					error instanceof Error
						? error.message
						: 'Payroll statutory selection was not recorded.',
				code: refusalCode(error),
			});
		}
	};

	const fieldError = (field: FieldKey): ReactNode =>
		errors[field] ? (
			<p id={errorId(field)} className={ERROR_CLASS}>
				{errors[field]}
			</p>
		) : null;

	const dateLocked = target !== null && targetReviewed;

	return (
		<section
			aria-labelledby={`${prefix}-heading`}
			className="rounded-xl border border-border bg-card p-4"
		>
			<h2
				id={`${prefix}-heading`}
				className="text-lg font-semibold text-foreground"
			>
				Payroll Statutory Selection
			</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				Explicit effective-dated tax selection for the new payroll calculation.
				Recording a selection does not activate the new calculation or create a
				Payroll Run. No tax choice is assumed: a period with no covering
				reviewed selection stays blocked.
			</p>

			{query.isPending && (
				<p role="status" className="mt-3 text-sm text-muted-foreground">
					Loading payroll statutory selections…
				</p>
			)}

			{query.isError && (
				<div role="alert" className={ALERT_CLASS}>
					<p>Payroll statutory selections could not be loaded.</p>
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
			{serverError && (
				<div role="alert" className={ALERT_CLASS}>
					<p>{serverError.message}</p>
					{serverError.code && <p className={HELP_CLASS}>{serverError.code}</p>}
				</div>
			)}

			{query.data && (
				<>
					{!canUpdate && (
						<p className="mt-3 text-sm text-muted-foreground">
							Your role can read payroll statutory selections but cannot record
							them.
						</p>
					)}

					{selections.length === 0 ? (
						<p className="mt-3 text-sm text-muted-foreground">
							No payroll statutory selections are recorded. Payroll tax
							calculation stays blocked until an explicit reviewed selection
							covers the period; no default exists.
						</p>
					) : (
						<ul className="mt-4 space-y-3">
							{selections.map((selection) => (
								<SelectionRow
									key={selection.id}
									selection={selection}
									canUpdate={canUpdate}
									isTarget={target?.id === selection.id}
									onRevise={reviseSelection}
								/>
							))}
						</ul>
					)}

					{canUpdate && (
						<form
							noValidate
							aria-labelledby={`${prefix}-form-heading`}
							onSubmit={saveSelection}
							className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
						>
							<h3
								id={`${prefix}-form-heading`}
								className="text-sm font-semibold text-foreground"
							>
								{target !== null
									? `Revise statutory selection #${target.id}`
									: 'Record payroll statutory selection'}
							</h3>
							<p className={HELP_CLASS}>
								Every field is required. Choose each value explicitly; nothing
								is prefilled for a new selection.
							</p>
							{target !== null && (
								<div className="mt-2 flex flex-wrap items-center gap-2">
									<p className="text-sm text-muted-foreground">
										Editing version {target.version} of selection #{target.id}.
										{dateLocked &&
											' Reviewed dates are locked; record a dated successor instead of moving them.'}
									</p>
									<button
										type="button"
										disabled={busy}
										onClick={resetForm}
										className={SECONDARY_BUTTON}
									>
										Cancel revision
									</button>
								</div>
							)}

							<fieldset className="mt-3">
								<legend className="text-sm font-medium text-foreground">
									Company and tax slab
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2">
									<div>
										<label
											htmlFor={fieldId('companyKey')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.companyKey}
										</label>
										<input
											id={fieldId('companyKey')}
											name="companyKey"
											type="text"
											required
											disabled={busy}
											value={draft.companyKey}
											aria-describedby={describedBy('companyKey', true)}
											{...invalidProps('companyKey')}
											onChange={(event) =>
												updateDraft({ companyKey: event.target.value })
											}
											className={FIELD_CLASS}
										/>
										<p id={helpId('companyKey')} className={HELP_CLASS}>
											Enter the company identity exactly as resolved. No company
											is assumed.
										</p>
										{fieldError('companyKey')}
									</div>
									<div>
										<label
											htmlFor={fieldId('taxSlabName')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.taxSlabName}
										</label>
										<select
											id={fieldId('taxSlabName')}
											name="taxSlabName"
											required
											disabled={busy}
											value={draft.taxSlabName}
											aria-describedby={describedBy('taxSlabName', false)}
											{...invalidProps('taxSlabName')}
											onChange={(event) =>
												updateDraft({ taxSlabName: event.target.value })
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											{taxSlabNames.map((name) => (
												<option key={name} value={name}>
													{name}
												</option>
											))}
										</select>
										{fieldError('taxSlabName')}
									</div>
								</div>
							</fieldset>

							<fieldset className="mt-4">
								<legend className="text-sm font-medium text-foreground">
									Effective dates
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2">
									<div>
										<label
											htmlFor={fieldId('effectiveFrom')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.effectiveFrom}
										</label>
										<input
											id={fieldId('effectiveFrom')}
											name="effectiveFrom"
											type="date"
											required
											disabled={busy || dateLocked}
											value={draft.effectiveFrom}
											aria-describedby={describedBy('effectiveFrom', false)}
											{...invalidProps('effectiveFrom')}
											onChange={(event) =>
												updateDraft({ effectiveFrom: event.target.value })
											}
											className={FIELD_CLASS}
										/>
										{fieldError('effectiveFrom')}
									</div>
									<div>
										<label
											htmlFor={fieldId('effectiveTo')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.effectiveTo}
										</label>
										<input
											id={fieldId('effectiveTo')}
											name="effectiveTo"
											type="date"
											required={!draft.openEnded}
											disabled={busy || draft.openEnded || dateLocked}
											value={draft.effectiveTo}
											aria-describedby={describedBy('effectiveTo', true)}
											{...invalidProps('effectiveTo')}
											onChange={(event) =>
												updateDraft({ effectiveTo: event.target.value })
											}
											className={FIELD_CLASS}
										/>
										<p id={helpId('effectiveTo')} className={HELP_CLASS}>
											Leave the end date only when you choose no end date below.
										</p>
										{fieldError('effectiveTo')}
										<div className="mt-2 flex items-center gap-2">
											<input
												id={`${prefix}-open-ended`}
												name="openEnded"
												type="checkbox"
												disabled={busy || dateLocked}
												checked={draft.openEnded}
												onChange={(event) =>
													updateDraft({ openEnded: event.target.checked })
												}
												className="h-4 w-4"
											/>
											<label
												htmlFor={`${prefix}-open-ended`}
												className="text-sm font-medium text-foreground"
											>
												No end date (open-ended)
											</label>
										</div>
									</div>
								</div>
							</fieldset>

							<fieldset className="mt-4">
								<legend className="text-sm font-medium text-foreground">
									Payroll period
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2">
									<div>
										<label
											htmlFor={fieldId('payrollPeriodStartDate')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.payrollPeriodStartDate}
										</label>
										<input
											id={fieldId('payrollPeriodStartDate')}
											name="payrollPeriodStartDate"
											type="date"
											required
											disabled={busy || dateLocked}
											value={draft.payrollPeriodStartDate}
											aria-describedby={describedBy(
												'payrollPeriodStartDate',
												true
											)}
											{...invalidProps('payrollPeriodStartDate')}
											onChange={(event) =>
												updateDraft({
													payrollPeriodStartDate: event.target.value,
												})
											}
											className={FIELD_CLASS}
										/>
										<p
											id={helpId('payrollPeriodStartDate')}
											className={HELP_CLASS}
										>
											Enter this company&apos;s Payroll Period start date
											exactly as recorded. No period is derived.
										</p>
										{fieldError('payrollPeriodStartDate')}
									</div>
									<div>
										<label
											htmlFor={fieldId('payrollPeriodEndDate')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.payrollPeriodEndDate}
										</label>
										<input
											id={fieldId('payrollPeriodEndDate')}
											name="payrollPeriodEndDate"
											type="date"
											required
											disabled={busy || dateLocked}
											value={draft.payrollPeriodEndDate}
											aria-describedby={describedBy(
												'payrollPeriodEndDate',
												false
											)}
											{...invalidProps('payrollPeriodEndDate')}
											onChange={(event) =>
												updateDraft({
													payrollPeriodEndDate: event.target.value,
												})
											}
											className={FIELD_CLASS}
										/>
										{fieldError('payrollPeriodEndDate')}
									</div>
								</div>
							</fieldset>

							<fieldset className="mt-4">
								<legend className="text-sm font-medium text-foreground">
									Tax terms
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2">
									<div>
										<label
											htmlFor={fieldId('taxableEarningCodes')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.taxableEarningCodes}
										</label>
										<input
											id={fieldId('taxableEarningCodes')}
											name="taxableEarningCodes"
											type="text"
											required
											disabled={busy}
											value={draft.taxableEarningCodesText}
											aria-describedby={describedBy(
												'taxableEarningCodes',
												true
											)}
											{...invalidProps('taxableEarningCodes')}
											onChange={(event) =>
												updateDraft({
													taxableEarningCodesText: event.target.value,
												})
											}
											className={FIELD_CLASS}
										/>
										<p
											id={helpId('taxableEarningCodes')}
											className={HELP_CLASS}
										>
											Enter codes separated by commas, such as BASIC, HRA.
										</p>
										{fieldError('taxableEarningCodes')}
									</div>
									<div>
										<label
											htmlFor={fieldId('tdsComponentCode')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.tdsComponentCode}
										</label>
										<input
											id={fieldId('tdsComponentCode')}
											name="tdsComponentCode"
											type="text"
											required
											disabled={busy}
											value={draft.tdsComponentCode}
											aria-describedby={describedBy('tdsComponentCode', false)}
											{...invalidProps('tdsComponentCode')}
											onChange={(event) =>
												updateDraft({ tdsComponentCode: event.target.value })
											}
											className={FIELD_CLASS}
										/>
										{fieldError('tdsComponentCode')}
									</div>
									<div>
										<label
											htmlFor={fieldId('tdsPrecision')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.tdsPrecision}
										</label>
										<select
											id={fieldId('tdsPrecision')}
											name="tdsPrecision"
											required
											disabled={busy}
											value={draft.tdsPrecision}
											aria-describedby={describedBy('tdsPrecision', false)}
											{...invalidProps('tdsPrecision')}
											onChange={(event) =>
												updateDraft({ tdsPrecision: event.target.value })
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											{[0, 1, 2, 3, 4, 5, 6].map((value) => (
												<option key={value} value={value}>
													{value}
												</option>
											))}
										</select>
										{fieldError('tdsPrecision')}
									</div>
									<div>
										<label
											htmlFor={fieldId('tdsDependsOnPaymentDays')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.tdsDependsOnPaymentDays}
										</label>
										<select
											id={fieldId('tdsDependsOnPaymentDays')}
											name="tdsDependsOnPaymentDays"
											required
											disabled={busy}
											value={draft.tdsDependsOnPaymentDays}
											aria-describedby={describedBy(
												'tdsDependsOnPaymentDays',
												false
											)}
											{...invalidProps('tdsDependsOnPaymentDays')}
											onChange={(event) =>
												updateDraft({
													tdsDependsOnPaymentDays: event.target.value as YesNo,
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="true">Yes</option>
											<option value="false">No</option>
										</select>
										{fieldError('tdsDependsOnPaymentDays')}
									</div>
								</div>
							</fieldset>

							<fieldset id={fieldId('componentNames')} className="mt-4">
								<legend className="text-sm font-medium text-foreground">
									{FIELD_LABELS.componentNames}
								</legend>
								<p id={helpId('componentNames')} className={HELP_CLASS}>
									Enter each component code with its display name. A name can be
									used only once.
								</p>
								<div className="mt-2 space-y-3">
									{nameRows.map((row, index) => (
										<div
											key={row.key}
											className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
										>
											<div>
												<label
													htmlFor={`${prefix}-name-code-${row.key}`}
													className={LABEL_CLASS}
												>
													{`Component code ${index + 1}`}
												</label>
												<input
													id={`${prefix}-name-code-${row.key}`}
													name={`componentNameCode${index + 1}`}
													type="text"
													disabled={busy}
													value={row.code}
													aria-describedby={helpId('componentNames')}
													onChange={(event) =>
														updateNameRow(row.key, { code: event.target.value })
													}
													className={FIELD_CLASS}
												/>
											</div>
											<div>
												<label
													htmlFor={`${prefix}-name-name-${row.key}`}
													className={LABEL_CLASS}
												>
													{`Display name ${index + 1}`}
												</label>
												<input
													id={`${prefix}-name-name-${row.key}`}
													name={`componentName${index + 1}`}
													type="text"
													disabled={busy}
													value={row.name}
													aria-describedby={helpId('componentNames')}
													onChange={(event) =>
														updateNameRow(row.key, { name: event.target.value })
													}
													className={FIELD_CLASS}
												/>
											</div>
											<button
												type="button"
												disabled={busy}
												onClick={() =>
													setNameRows((previous) =>
														previous.filter((item) => item.key !== row.key)
													)
												}
												className={SECONDARY_BUTTON}
												aria-label={`Remove component name row ${index + 1}`}
											>
												Remove
											</button>
										</div>
									))}
								</div>
								{fieldError('componentNames')}
								<button
									type="button"
									disabled={busy}
									onClick={() => {
										const row = newNameRow();
										setNameRows((previous) => [...previous, row]);
									}}
									className={cn(SECONDARY_BUTTON, 'mt-3')}
								>
									Add component name
								</button>
							</fieldset>

							{errorEntries.length > 0 && (
								<div
									ref={errorSummaryRef}
									tabIndex={-1}
									role="alert"
									className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 focus:outline-none focus:ring-2 focus:ring-ring"
								>
									<p className="font-medium">
										Check the entered payroll statutory selection before
										recording:
									</p>
									<ul className="mt-1 list-disc space-y-1 pl-5">
										{errorEntries.map(([field, message]) => (
											<li key={field}>
												<a href={`#${fieldId(field)}`} className="underline">
													{FIELD_LABELS[field]}: {message}
												</a>
											</li>
										))}
									</ul>
								</div>
							)}

							<div className="mt-4 flex flex-wrap gap-2">
								<button
									type="submit"
									disabled={busy}
									className={PRIMARY_BUTTON}
								>
									{busy
										? 'Recording…'
										: target !== null
											? 'Record revised statutory selection'
											: 'Record payroll statutory selection'}
								</button>
							</div>
						</form>
					)}
				</>
			)}
		</section>
	);
}
