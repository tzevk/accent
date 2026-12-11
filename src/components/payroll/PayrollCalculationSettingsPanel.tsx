'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api-client';
import {
	usePayrollCalculationSettings,
	useRecordPayrollCalculationSettings,
	type PayrollCalculationSettingsCommand,
} from '@/hooks/usePayrollCalculationSettings';
import type { RecordedPayrollCalculationSettings } from '@/server/payroll/calculation-settings';

/**
 * Reviewed payroll calculation settings (#501, ADR-0040).
 *
 * Operators record one explicit effective-dated settings row here and read
 * back the recorded rows. Nothing supplies a default: every field starts
 * blank, a period with no covering row stays blocked, and recording a row
 * does not activate the new calculation or create a Payroll Run.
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

type YesNo = '' | 'true' | 'false';
type PayrollBasedOn = '' | 'Leave' | 'Attendance';
type UnmarkedAs = '' | 'Present' | 'Absent';
type Rounding = '' | 'bankers-legacy' | 'bankers' | 'commercial';

type FieldKey =
	| 'effectiveFrom'
	| 'effectiveTo'
	| 'payrollBasedOn'
	| 'includeHolidaysInTotalWorkingDays'
	| 'considerMarkedAttendanceOnHolidays'
	| 'considerUnmarkedAttendanceAs'
	| 'dailyWagesFractionForHalfDay'
	| 'rounding'
	| 'reason';

interface Draft {
	effectiveFrom: string;
	effectiveTo: string;
	openEnded: boolean;
	payrollBasedOn: PayrollBasedOn;
	includeHolidaysInTotalWorkingDays: YesNo;
	considerMarkedAttendanceOnHolidays: YesNo;
	considerUnmarkedAttendanceAs: UnmarkedAs;
	dailyWagesFractionForHalfDay: string;
	rounding: Rounding;
	reason: string;
}

const EMPTY_DRAFT: Draft = {
	effectiveFrom: '',
	effectiveTo: '',
	openEnded: false,
	payrollBasedOn: '',
	includeHolidaysInTotalWorkingDays: '',
	considerMarkedAttendanceOnHolidays: '',
	considerUnmarkedAttendanceAs: '',
	dailyWagesFractionForHalfDay: '',
	rounding: '',
	reason: '',
};

const FIELD_LABELS: Record<FieldKey, string> = {
	effectiveFrom: 'Effective from',
	effectiveTo: 'Effective to',
	payrollBasedOn: 'Payroll based on',
	includeHolidaysInTotalWorkingDays: 'Include holidays in total working days',
	considerMarkedAttendanceOnHolidays: 'Consider marked attendance on holidays',
	considerUnmarkedAttendanceAs: 'Consider unmarked attendance as',
	dailyWagesFractionForHalfDay: 'Daily wages fraction for half day',
	rounding: 'Rounding',
	reason: 'Reason for recording these settings',
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FRACTION_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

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

function isValidFraction(value: string): boolean {
	const trimmed = value.trim();
	if (!FRACTION_PATTERN.test(trimmed)) return false;
	const amount = Number(trimmed);
	return Number.isFinite(amount) && amount >= 0 && amount <= 1;
}

function boolLabel(value: boolean): string {
	return value ? 'Yes' : 'No';
}

function roundingLabel(
	rounding: RecordedPayrollCalculationSettings['rounding']
): string {
	if (rounding === 'bankers-legacy') return 'Bankers (legacy)';
	if (rounding === 'bankers') return 'Bankers';
	return 'Commercial';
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

function SettingsRow({
	settings,
}: {
	settings: RecordedPayrollCalculationSettings;
}) {
	const rows: ReadonlyArray<readonly [string, string]> = [
		[
			'Effective',
			`${settings.effectiveFrom} → ${settings.effectiveTo ?? 'open-ended'}`,
		],
		['Payroll based on', settings.payrollBasedOn],
		[
			'Include holidays in total working days',
			boolLabel(settings.includeHolidaysInTotalWorkingDays),
		],
		[
			'Consider marked attendance on holidays',
			boolLabel(settings.considerMarkedAttendanceOnHolidays),
		],
		['Consider unmarked attendance as', settings.considerUnmarkedAttendanceAs],
		[
			'Daily wages fraction for half day',
			settings.dailyWagesFractionForHalfDay,
		],
		['Rounding', roundingLabel(settings.rounding)],
		['Reason', settings.reason ?? 'Not recorded'],
		[
			'Recorded by',
			settings.recordedBy !== null
				? `user #${settings.recordedBy}`
				: 'Not recorded',
		],
	];
	return (
		<li className="rounded-lg border border-border p-3">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h4 className="text-sm font-semibold text-foreground">
					Settings #{settings.id}
				</h4>
				<p className="text-xs font-medium text-muted-foreground">
					version {settings.version}
				</p>
			</div>
			<dl className="mt-2 space-y-1 text-sm">
				{rows.map(([label, value]) => (
					<div key={label} className="flex flex-wrap justify-between gap-2">
						<dt className="text-muted-foreground">{label}</dt>
						<dd className="font-medium text-foreground">{value}</dd>
					</div>
				))}
			</dl>
		</li>
	);
}

export function PayrollCalculationSettingsPanel() {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
	const query = usePayrollCalculationSettings();
	const command = useRecordPayrollCalculationSettings();
	const busy = command.isPending;

	const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
	const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
	const [status, setStatus] = useState('');
	const [serverError, setServerError] = useState<{
		message: string;
		code: string | null;
	} | null>(null);
	const errorSummaryRef = useRef<HTMLDivElement>(null);

	const settings = query.data?.data.settings ?? [];
	const canUpdate = query.data?.data.canUpdate ?? false;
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

	const validate = (candidate: Draft): Partial<Record<FieldKey, string>> => {
		const next: Partial<Record<FieldKey, string>> = {};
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
		if (candidate.payrollBasedOn === '') {
			next.payrollBasedOn =
				'Choose whether payroll is based on leave or attendance.';
		}
		if (candidate.includeHolidaysInTotalWorkingDays === '') {
			next.includeHolidaysInTotalWorkingDays = 'Choose Yes or No.';
		}
		if (candidate.considerMarkedAttendanceOnHolidays === '') {
			next.considerMarkedAttendanceOnHolidays = 'Choose Yes or No.';
		}
		if (candidate.considerUnmarkedAttendanceAs === '') {
			next.considerUnmarkedAttendanceAs = 'Choose Present or Absent.';
		}
		if (candidate.dailyWagesFractionForHalfDay.trim() === '') {
			next.dailyWagesFractionForHalfDay =
				'Enter the daily wages fraction for a half day.';
		} else if (!isValidFraction(candidate.dailyWagesFractionForHalfDay)) {
			next.dailyWagesFractionForHalfDay =
				'Enter a half-day fraction between 0 and 1.';
		}
		if (candidate.rounding === '') {
			next.rounding = 'Choose a rounding method.';
		}
		if (candidate.reason.trim() === '') {
			next.reason = 'Enter a reason for recording these settings';
		} else if (candidate.reason.trim().length > 500) {
			next.reason = 'Keep the reason to 500 characters or fewer';
		}
		return next;
	};

	const saveSettings = async (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		const fieldErrors = validate(draft);
		if (Object.keys(fieldErrors).length > 0) {
			setErrors(fieldErrors);
			setServerError(null);
			return;
		}
		const payrollBasedOn =
			draft.payrollBasedOn === 'Leave' || draft.payrollBasedOn === 'Attendance'
				? draft.payrollBasedOn
				: null;
		const includeHolidays =
			draft.includeHolidaysInTotalWorkingDays === ''
				? null
				: draft.includeHolidaysInTotalWorkingDays === 'true';
		const considerMarked =
			draft.considerMarkedAttendanceOnHolidays === ''
				? null
				: draft.considerMarkedAttendanceOnHolidays === 'true';
		const considerUnmarked =
			draft.considerUnmarkedAttendanceAs === 'Present' ||
			draft.considerUnmarkedAttendanceAs === 'Absent'
				? draft.considerUnmarkedAttendanceAs
				: null;
		const rounding =
			draft.rounding === 'bankers-legacy' ||
			draft.rounding === 'bankers' ||
			draft.rounding === 'commercial'
				? draft.rounding
				: null;
		if (
			payrollBasedOn === null ||
			includeHolidays === null ||
			considerMarked === null ||
			considerUnmarked === null ||
			rounding === null
		) {
			return;
		}
		const input: PayrollCalculationSettingsCommand = {
			effectiveFrom: draft.effectiveFrom,
			effectiveTo: draft.openEnded ? null : draft.effectiveTo,
			payrollBasedOn,
			includeHolidaysInTotalWorkingDays: includeHolidays,
			considerMarkedAttendanceOnHolidays: considerMarked,
			considerUnmarkedAttendanceAs: considerUnmarked,
			dailyWagesFractionForHalfDay: draft.dailyWagesFractionForHalfDay.trim(),
			rounding,
			reason: draft.reason.trim(),
		};
		setServerError(null);
		setStatus('');
		try {
			await command.mutateAsync(input);
			setDraft(EMPTY_DRAFT);
			setErrors({});
			setStatus('Payroll calculation settings recorded.');
		} catch (error) {
			setServerError({
				message:
					error instanceof Error
						? error.message
						: 'Payroll calculation settings were not recorded.',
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

	return (
		<section
			aria-labelledby={`${prefix}-heading`}
			className="rounded-xl border border-border bg-card p-4"
		>
			<h2
				id={`${prefix}-heading`}
				className="text-lg font-semibold text-foreground"
			>
				Payroll Calculation Settings
			</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				Explicit effective-dated settings for the new payroll calculation.
				Recording a row does not activate the new calculation or create a
				Payroll Run. No settings are assumed: a period with no covering row
				blocks pricing.
			</p>

			{query.isPending && (
				<p role="status" className="mt-3 text-sm text-muted-foreground">
					Loading payroll calculation settings…
				</p>
			)}

			{query.isError && (
				<div role="alert" className={ALERT_CLASS}>
					<p>Payroll calculation settings could not be loaded.</p>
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
							Your role can read payroll calculation settings but cannot record
							them.
						</p>
					)}

					{settings.length === 0 ? (
						<p className="mt-3 text-sm text-muted-foreground">
							No payroll calculation settings are recorded. Payroll pricing
							stays blocked until explicit settings cover the period; no default
							exists.
						</p>
					) : (
						<ul className="mt-4 space-y-3">
							{settings.map((row) => (
								<SettingsRow key={row.id} settings={row} />
							))}
						</ul>
					)}

					{canUpdate && (
						<form
							noValidate
							aria-labelledby={`${prefix}-form-heading`}
							onSubmit={saveSettings}
							className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4"
						>
							<h3
								id={`${prefix}-form-heading`}
								className="text-sm font-semibold text-foreground"
							>
								Record payroll calculation settings
							</h3>
							<p className={HELP_CLASS}>
								Every field is required. Choose each value explicitly; nothing
								is prefilled.
							</p>

							<fieldset className="mt-3">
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
											disabled={busy}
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
											disabled={busy || draft.openEnded}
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
												disabled={busy}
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
									Calculation settings
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2">
									<div>
										<label
											htmlFor={fieldId('payrollBasedOn')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.payrollBasedOn}
										</label>
										<select
											id={fieldId('payrollBasedOn')}
											name="payrollBasedOn"
											required
											disabled={busy}
											value={draft.payrollBasedOn}
											aria-describedby={describedBy('payrollBasedOn', false)}
											{...invalidProps('payrollBasedOn')}
											onChange={(event) =>
												updateDraft({
													payrollBasedOn: event.target
														.value as Draft['payrollBasedOn'],
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="Leave">Leave</option>
											<option value="Attendance">Attendance</option>
										</select>
										{fieldError('payrollBasedOn')}
									</div>
									<div>
										<label
											htmlFor={fieldId('includeHolidaysInTotalWorkingDays')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.includeHolidaysInTotalWorkingDays}
										</label>
										<select
											id={fieldId('includeHolidaysInTotalWorkingDays')}
											name="includeHolidaysInTotalWorkingDays"
											required
											disabled={busy}
											value={draft.includeHolidaysInTotalWorkingDays}
											aria-describedby={describedBy(
												'includeHolidaysInTotalWorkingDays',
												false
											)}
											{...invalidProps('includeHolidaysInTotalWorkingDays')}
											onChange={(event) =>
												updateDraft({
													includeHolidaysInTotalWorkingDays: event.target
														.value as YesNo,
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="true">Yes</option>
											<option value="false">No</option>
										</select>
										{fieldError('includeHolidaysInTotalWorkingDays')}
									</div>
									<div>
										<label
											htmlFor={fieldId('considerMarkedAttendanceOnHolidays')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.considerMarkedAttendanceOnHolidays}
										</label>
										<select
											id={fieldId('considerMarkedAttendanceOnHolidays')}
											name="considerMarkedAttendanceOnHolidays"
											required
											disabled={busy}
											value={draft.considerMarkedAttendanceOnHolidays}
											aria-describedby={describedBy(
												'considerMarkedAttendanceOnHolidays',
												false
											)}
											{...invalidProps('considerMarkedAttendanceOnHolidays')}
											onChange={(event) =>
												updateDraft({
													considerMarkedAttendanceOnHolidays: event.target
														.value as YesNo,
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="true">Yes</option>
											<option value="false">No</option>
										</select>
										{fieldError('considerMarkedAttendanceOnHolidays')}
									</div>
									<div>
										<label
											htmlFor={fieldId('considerUnmarkedAttendanceAs')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.considerUnmarkedAttendanceAs}
										</label>
										<select
											id={fieldId('considerUnmarkedAttendanceAs')}
											name="considerUnmarkedAttendanceAs"
											required
											disabled={busy}
											value={draft.considerUnmarkedAttendanceAs}
											aria-describedby={describedBy(
												'considerUnmarkedAttendanceAs',
												false
											)}
											{...invalidProps('considerUnmarkedAttendanceAs')}
											onChange={(event) =>
												updateDraft({
													considerUnmarkedAttendanceAs: event.target
														.value as UnmarkedAs,
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="Present">Present</option>
											<option value="Absent">Absent</option>
										</select>
										{fieldError('considerUnmarkedAttendanceAs')}
									</div>
									<div>
										<label
											htmlFor={fieldId('dailyWagesFractionForHalfDay')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.dailyWagesFractionForHalfDay}
										</label>
										<input
											id={fieldId('dailyWagesFractionForHalfDay')}
											name="dailyWagesFractionForHalfDay"
											type="text"
											inputMode="decimal"
											required
											disabled={busy}
											value={draft.dailyWagesFractionForHalfDay}
											aria-describedby={describedBy(
												'dailyWagesFractionForHalfDay',
												true
											)}
											{...invalidProps('dailyWagesFractionForHalfDay')}
											onChange={(event) =>
												updateDraft({
													dailyWagesFractionForHalfDay: event.target.value,
												})
											}
											className={FIELD_CLASS}
										/>
										<p
											id={helpId('dailyWagesFractionForHalfDay')}
											className={HELP_CLASS}
										>
											Enter a fraction between 0 and 1, such as 0.5.
										</p>
										{fieldError('dailyWagesFractionForHalfDay')}
									</div>
									<div>
										<label
											htmlFor={fieldId('rounding')}
											className={LABEL_CLASS}
										>
											{FIELD_LABELS.rounding}
										</label>
										<select
											id={fieldId('rounding')}
											name="rounding"
											required
											disabled={busy}
											value={draft.rounding}
											aria-describedby={describedBy('rounding', false)}
											{...invalidProps('rounding')}
											onChange={(event) =>
												updateDraft({
													rounding: event.target.value as Rounding,
												})
											}
											className={FIELD_CLASS}
										>
											<option value="">Choose</option>
											<option value="bankers-legacy">Bankers (legacy)</option>
											<option value="bankers">Bankers</option>
											<option value="commercial">Commercial</option>
										</select>
										{fieldError('rounding')}
									</div>
								</div>
							</fieldset>

							<div className="mt-4">
								<label htmlFor={fieldId('reason')} className={LABEL_CLASS}>
									{FIELD_LABELS.reason}
								</label>
								<textarea
									id={fieldId('reason')}
									name="reason"
									required
									disabled={busy}
									value={draft.reason}
									aria-describedby={describedBy('reason', true)}
									{...invalidProps('reason')}
									onChange={(event) =>
										updateDraft({ reason: event.target.value })
									}
									className={FIELD_CLASS}
								/>
								<p id={helpId('reason')} className={HELP_CLASS}>
									Required, up to 500 characters. Record why these settings were
									reviewed and chosen.
								</p>
								{fieldError('reason')}
							</div>

							{errorEntries.length > 0 && (
								<div
									ref={errorSummaryRef}
									tabIndex={-1}
									role="alert"
									className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 focus:outline-none focus:ring-2 focus:ring-ring"
								>
									<p className="font-medium">
										Check the entered payroll calculation settings before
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
									{busy ? 'Recording…' : 'Record payroll calculation settings'}
								</button>
							</div>
						</form>
					)}
				</>
			)}
		</section>
	);
}
