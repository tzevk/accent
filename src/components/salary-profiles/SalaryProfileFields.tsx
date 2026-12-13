'use client';

import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';
import {
	APPLICABILITY_FIELDS,
	DURATION_OPTIONS,
	EMPLOYEE_GENDER_OPTIONS,
	EMPLOYMENT_STATE_OPTIONS,
	OVERRIDE_LABELS,
	PAY_BASIS_OPTIONS,
	PF_WAGE_CEILING_OPTIONS,
	SALARY_TYPE_OPTIONS,
	monthInputOf,
	type SalaryDraft,
} from '@/components/salary-profiles/salary-profile-form';

const INPUT_CLASS =
	'w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground aria-invalid:border-destructive';
const CHECK_CLASS =
	'h-4 w-4 shrink-0 rounded border-input accent-primary text-primary focus:ring-2 focus:ring-ring/40 disabled:cursor-not-allowed';

function describedBy(id: string, error?: string, help?: string) {
	if (error) return `${id}-error`;
	if (help) return `${id}-help`;
	return undefined;
}

interface FieldShellProps {
	id: string;
	label: string;
	error?: string;
	help?: string;
	children: ReactNode;
	className?: string;
}

function FieldShell({
	id,
	label,
	error,
	help,
	children,
	className,
}: FieldShellProps) {
	return (
		<div className={cn('min-w-0', className)}>
			<label
				htmlFor={id}
				className="mb-1 block text-sm font-medium text-foreground"
			>
				{label}
			</label>
			{children}
			{help && !error && (
				<p id={`${id}-help`} className="mt-1 text-xs text-muted-foreground">
					{help}
				</p>
			)}
			{error && (
				<p
					id={`${id}-error`}
					className="mt-1 text-xs font-medium text-destructive"
				>
					{error}
				</p>
			)}
		</div>
	);
}

export interface SalaryProfileFieldsProps {
	draft: SalaryDraft;
	errors: Record<string, string>;
	disabled: boolean;
	effectiveKind: 'date' | 'month';
	effectiveLabel: string;
	onChange: (patch: Partial<SalaryDraft>) => void;
	onOverrideChange: (key: string, value: string) => void;
}

/**
 * The full supported agreement field set, grouped for reading order. Every
 * stored setting the command accepts is present; recorded reference amounts
 * that payroll never prices from are shown in the editor's references panel
 * instead of here.
 */
export function SalaryProfileFields({
	draft,
	errors,
	disabled,
	effectiveKind,
	effectiveLabel,
	onChange,
	onOverrideChange,
}: SalaryProfileFieldsProps) {
	const isContract = draft.salary_type === 'contract';
	return (
		<div className="min-w-0 space-y-4">
			<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
				<legend className="mb-3 text-sm font-semibold text-foreground">
					Agreement
				</legend>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					<FieldShell
						id="salary-type"
						label="Salary Type"
						error={errors.salary_type}
						help="Contract goes to Contract pay."
					>
						<select
							id="salary-type"
							value={draft.salary_type}
							disabled={disabled}
							onChange={(event) =>
								onChange({ salary_type: event.target.value })
							}
							aria-invalid={Boolean(errors.salary_type)}
							aria-describedby={describedBy(
								'salary-type',
								errors.salary_type,
								'Contract goes to Contract pay.'
							)}
							className={INPUT_CLASS}
						>
							{SALARY_TYPE_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
							{!SALARY_TYPE_OPTIONS.some(
								(option) => option.value === draft.salary_type
							) && (
								<option value={draft.salary_type}>
									Stored type: {draft.salary_type} (unsupported)
								</option>
							)}
						</select>
					</FieldShell>

					<FieldShell
						id="salary-effective-from"
						label={effectiveLabel}
						error={errors.effective_from}
						help={
							effectiveKind === 'month'
								? 'Starts on the first of the month.'
								: 'A first agreement can start on the verified joining date.'
						}
					>
						<input
							id="salary-effective-from"
							type={effectiveKind === 'month' ? 'month' : 'date'}
							value={
								effectiveKind === 'month'
									? monthInputOf(draft.effective_from)
									: draft.effective_from
							}
							disabled={disabled}
							onChange={(event) =>
								onChange({
									effective_from:
										effectiveKind === 'month'
											? event.target.value
												? `${event.target.value}-01`
												: ''
											: event.target.value,
								})
							}
							aria-invalid={Boolean(errors.effective_from)}
							aria-describedby={describedBy(
								'salary-effective-from',
								errors.effective_from
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-ctc"
						label="Monthly CTC"
						error={errors.employer_cost}
						help="Zero is valid."
					>
						<input
							id="salary-ctc"
							type="number"
							min="0"
							step="0.01"
							inputMode="decimal"
							value={draft.employer_cost}
							disabled={disabled}
							onWheel={(event) => event.currentTarget.blur()}
							onChange={(event) =>
								onChange({ employer_cost: event.target.value })
							}
							aria-invalid={Boolean(errors.employer_cost)}
							aria-describedby={describedBy(
								'salary-ctc',
								errors.employer_cost,
								'Zero is valid.'
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-std-hours"
						label="Standard daily hours"
						error={errors.std_hours_per_day}
					>
						<input
							id="salary-std-hours"
							type="number"
							min="0"
							step="0.01"
							value={draft.std_hours_per_day}
							disabled={disabled}
							onChange={(event) =>
								onChange({ std_hours_per_day: event.target.value })
							}
							aria-invalid={Boolean(errors.std_hours_per_day)}
							aria-describedby={describedBy(
								'salary-std-hours',
								errors.std_hours_per_day
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-std-working-days"
						label="Standard working days"
						error={errors.std_working_days}
					>
						<input
							id="salary-std-working-days"
							type="number"
							min="1"
							max="31"
							step="1"
							value={draft.std_working_days}
							disabled={disabled}
							onChange={(event) =>
								onChange({ std_working_days: event.target.value })
							}
							aria-invalid={Boolean(errors.std_working_days)}
							aria-describedby={describedBy(
								'salary-std-working-days',
								errors.std_working_days
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-ot-multiplier"
						label="OT multiplier"
						error={errors.ot_multiplier}
					>
						<input
							id="salary-ot-multiplier"
							type="number"
							min="0.01"
							max="99.99"
							step="0.01"
							value={draft.ot_multiplier}
							disabled={disabled}
							onChange={(event) =>
								onChange({ ot_multiplier: event.target.value })
							}
							aria-invalid={Boolean(errors.ot_multiplier)}
							aria-describedby={describedBy(
								'salary-ot-multiplier',
								errors.ot_multiplier
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-da-year"
						label="DA year"
						error={errors.da_year}
						help="Optional. A new agreement defaults the DA policy year to the current year."
					>
						<input
							id="salary-da-year"
							type="number"
							min="1900"
							max="2100"
							step="1"
							value={draft.da_year}
							disabled={disabled}
							onChange={(event) => onChange({ da_year: event.target.value })}
							aria-invalid={Boolean(errors.da_year)}
							aria-describedby={describedBy('salary-da-year', errors.da_year)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-in-time"
						label="Standard in time"
						error={errors.std_in_time}
					>
						<input
							id="salary-in-time"
							type="time"
							value={draft.std_in_time}
							disabled={disabled}
							onChange={(event) =>
								onChange({ std_in_time: event.target.value })
							}
							aria-invalid={Boolean(errors.std_in_time)}
							aria-describedby={describedBy(
								'salary-in-time',
								errors.std_in_time
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>

					<FieldShell
						id="salary-out-time"
						label="Standard out time"
						error={errors.std_out_time}
					>
						<input
							id="salary-out-time"
							type="time"
							value={draft.std_out_time}
							disabled={disabled}
							onChange={(event) =>
								onChange({ std_out_time: event.target.value })
							}
							aria-invalid={Boolean(errors.std_out_time)}
							aria-describedby={describedBy(
								'salary-out-time',
								errors.std_out_time
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>
				</div>
			</fieldset>

			<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
				<legend className="mb-3 text-sm font-semibold text-foreground">
					Pay terms
				</legend>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					<FieldShell
						id="salary-pay-basis"
						label="Pay Basis"
						error={errors.pay_basis}
						help="Independent of Salary Type. Never worked out from CTC."
					>
						<select
							id="salary-pay-basis"
							value={draft.pay_basis}
							disabled={disabled}
							onChange={(event) => {
								const value = event.target.value;
								onChange({
									pay_basis: value,
									...(value === 'monthly' ? { hourly_wage: '' } : {}),
									...(value === 'hourly' ? { monthly_earnings: '' } : {}),
								});
							}}
							aria-invalid={Boolean(errors.pay_basis)}
							aria-describedby={describedBy(
								'salary-pay-basis',
								errors.pay_basis,
								'Independent of Salary Type. Never worked out from CTC.'
							)}
							className={INPUT_CLASS}
						>
							{PAY_BASIS_OPTIONS.map((option) => (
								<option key={option.value || 'unset'} value={option.value}>
									{option.label}
								</option>
							))}
							{!PAY_BASIS_OPTIONS.some(
								(option) => option.value === draft.pay_basis
							) && (
								<option value={draft.pay_basis}>
									Stored basis: {draft.pay_basis} (unsupported)
								</option>
							)}
						</select>
					</FieldShell>

					{draft.pay_basis === 'monthly' && (
						<FieldShell
							id="salary-monthly-earnings"
							label="Monthly earnings"
							error={errors.monthly_earnings}
							help="Agreed earnings for a full payable month."
						>
							<input
								id="salary-monthly-earnings"
								type="number"
								min="0"
								step="0.01"
								inputMode="decimal"
								value={draft.monthly_earnings}
								disabled={disabled}
								onChange={(event) =>
									onChange({ monthly_earnings: event.target.value })
								}
								aria-invalid={Boolean(errors.monthly_earnings)}
								aria-describedby={describedBy(
									'salary-monthly-earnings',
									errors.monthly_earnings,
									'Agreed earnings for a full payable month.'
								)}
								className={INPUT_CLASS}
							/>
						</FieldShell>
					)}

					{draft.pay_basis === 'hourly' && (
						<FieldShell
							id="salary-hourly-wage"
							label="Hourly wage"
							error={errors.hourly_wage}
							help="Agreed wage per payable hour."
						>
							<input
								id="salary-hourly-wage"
								type="number"
								min="0"
								step="0.01"
								inputMode="decimal"
								value={draft.hourly_wage}
								disabled={disabled}
								onChange={(event) =>
									onChange({ hourly_wage: event.target.value })
								}
								aria-invalid={Boolean(errors.hourly_wage)}
								aria-describedby={describedBy(
									'salary-hourly-wage',
									errors.hourly_wage,
									'Agreed wage per payable hour.'
								)}
								className={INPUT_CLASS}
							/>
						</FieldShell>
					)}

					<FieldShell
						id="salary-overtime-rate"
						label="Overtime rate"
						error={errors.overtime_rate}
						help="Full rate for each overtime hour. Enter it directly; it is not calculated from the hourly wage."
					>
						<input
							id="salary-overtime-rate"
							type="number"
							min="0"
							step="0.01"
							inputMode="decimal"
							value={draft.overtime_rate}
							disabled={disabled}
							onChange={(event) =>
								onChange({ overtime_rate: event.target.value })
							}
							aria-invalid={Boolean(errors.overtime_rate)}
							aria-describedby={describedBy(
								'salary-overtime-rate',
								errors.overtime_rate,
								'Full rate for each overtime hour. Enter it directly; it is not calculated from the hourly wage.'
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>
				</div>
				{draft.pay_basis === '' && (
					<p className="mt-3 text-xs text-muted-foreground">
						No Pay Basis recorded. Choose Monthly earnings or Hourly wage to
						record explicit pay terms; payroll never infers them from CTC.
					</p>
				)}
			</fieldset>

			<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
				<legend className="mb-3 text-sm font-semibold text-foreground">
					Allowances and deductions
				</legend>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					<FieldShell
						id="salary-other-allowances"
						label="Other allowances"
						error={errors.other_allowances}
					>
						<input
							id="salary-other-allowances"
							type="number"
							min="0"
							step="0.01"
							value={draft.other_allowances}
							disabled={disabled}
							onChange={(event) =>
								onChange({ other_allowances: event.target.value })
							}
							aria-invalid={Boolean(errors.other_allowances)}
							aria-describedby={describedBy(
								'salary-other-allowances',
								errors.other_allowances
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>
				</div>
				<fieldset className="mt-4 min-w-0">
					<legend className="text-sm font-medium text-foreground">
						Applicable components
					</legend>
					<div className="mt-1 flex flex-wrap gap-x-6">
						{APPLICABILITY_FIELDS.map(({ key, label }) => (
							<label
								key={key}
								className="inline-flex min-h-10 items-center gap-2 text-sm"
							>
								<input
									type="checkbox"
									name={key}
									checked={draft[key]}
									disabled={disabled}
									onChange={(event) =>
										onChange({ [key]: event.target.checked })
									}
									className={CHECK_CLASS}
								/>
								{label}
							</label>
						))}
					</div>
				</fieldset>
			</fieldset>

			<fieldset className="min-w-0 border-t border-border pt-4">
				<legend className="mb-1 text-sm font-semibold text-foreground">
					Statutory evidence (India)
				</legend>
				<p className="mb-3 text-xs text-muted-foreground">
					Recorded here so payroll prices PF, ESIC, Professional
					Tax and Labour Welfare from evidence instead of
					guessing. Missing evidence blocks only that
					employee&apos;s draft.
				</p>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					<FieldShell
						id="salary-employment-state"
						label="Employment state"
						error={errors.employment_state}
						help="State for Professional Tax and Labour Welfare slabs."
					>
						<select
							id="salary-employment-state"
							value={draft.employment_state}
							disabled={disabled}
							onChange={(event) =>
								onChange({ employment_state: event.target.value })
							}
							aria-invalid={Boolean(errors.employment_state)}
							aria-describedby={describedBy(
								'salary-employment-state',
								errors.employment_state,
								'State for Professional Tax and Labour Welfare slabs.'
							)}
							className={INPUT_CLASS}
						>
							{EMPLOYMENT_STATE_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</FieldShell>
					<FieldShell
						id="salary-employee-gender"
						label="Gender"
						error={errors.employee_gender}
						help="Used only for the Maharashtra Professional Tax women exemption."
					>
						<select
							id="salary-employee-gender"
							value={draft.employee_gender}
							disabled={disabled}
							onChange={(event) =>
								onChange({ employee_gender: event.target.value })
							}
							aria-invalid={Boolean(errors.employee_gender)}
							aria-describedby={describedBy(
								'salary-employee-gender',
								errors.employee_gender,
								'Used only for the Maharashtra Professional Tax women exemption.'
							)}
							className={INPUT_CLASS}
						>
							{EMPLOYEE_GENDER_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</FieldShell>
					<FieldShell
						id="salary-date-of-birth"
						label="Date of birth"
						error={errors.date_of_birth}
						help="For senior-citizen Professional Tax exemption and EPS stopping at 58."
					>
						<input
							id="salary-date-of-birth"
							type="date"
							value={draft.date_of_birth}
							disabled={disabled}
							onChange={(event) =>
								onChange({ date_of_birth: event.target.value })
							}
							aria-invalid={Boolean(errors.date_of_birth)}
							aria-describedby={describedBy(
								'salary-date-of-birth',
								errors.date_of_birth,
								'For senior-citizen Professional Tax exemption and EPS stopping at 58.'
							)}
							className={INPUT_CLASS}
						/>
					</FieldShell>
					<FieldShell
						id="salary-pf-wage-ceiling"
						label="PF wage"
						error={errors.pf_wage_ceiling}
						help="Statutory ceiling for the pay period, or the actual PF wage."
					>
						<select
							id="salary-pf-wage-ceiling"
							value={draft.pf_wage_ceiling}
							disabled={disabled}
							onChange={(event) =>
								onChange({ pf_wage_ceiling: event.target.value })
							}
							aria-invalid={Boolean(errors.pf_wage_ceiling)}
							aria-describedby={describedBy(
								'salary-pf-wage-ceiling',
								errors.pf_wage_ceiling,
								'Statutory ceiling for the pay period, or the actual PF wage.'
							)}
							className={INPUT_CLASS}
						>
							{PF_WAGE_CEILING_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</FieldShell>
				</div>
				<div className="mt-1 flex flex-wrap gap-x-6">
					{(
						[
							['eps_member', 'EPS member'],
							[
								'is_person_with_disability',
								'Person with disability (higher ESIC ceiling)',
							],
							['lwf_exempted', 'Labour Welfare exempt'],
							['pt_exempted', 'Professional Tax exempt'],
						] as const
					).map(([key, label]) => (
						<label
							key={key}
							className="inline-flex min-h-10 items-center gap-2 text-sm"
						>
							<input
								type="checkbox"
								name={key}
								checked={draft[key]}
								disabled={disabled}
								onChange={(event) =>
									onChange({ [key]: event.target.checked })
								}
								className={CHECK_CLASS}
							/>
							{label}
						</label>
					))}
				</div>
			</fieldset>

			<fieldset className="min-w-0 border-t border-border pt-4">
				<legend className="mb-1 text-sm font-semibold text-foreground">
					Component overrides
				</legend>
				<p className="mb-3 text-xs text-muted-foreground">
					Leave an amount blank to use the standard component rate.
				</p>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					{Object.entries(OVERRIDE_LABELS).map(([key, label]) => {
						const id = `salary-override-${key}`;
						const error = errors[`override_${key}`];
						return (
							<FieldShell
								key={key}
								id={id}
								label={`${label} override`}
								error={error}
							>
								<input
									id={id}
									name={key}
									type="number"
									min="0"
									max={key === 'tds_percentage' ? '100' : undefined}
									step="0.01"
									value={draft.overrides[key] ?? ''}
									disabled={disabled}
									onChange={(event) =>
										onOverrideChange(key, event.target.value)
									}
									aria-invalid={Boolean(error)}
									aria-describedby={describedBy(id, error)}
									className={INPUT_CLASS}
								/>
							</FieldShell>
						);
					})}
				</div>
			</fieldset>

			<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
				<legend className="mb-3 text-sm font-semibold text-foreground">
					Leave, loan and advance
				</legend>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
					<FieldShell
						id="salary-pl-total"
						label="PL entitlement (days)"
						error={errors.pl_total}
					>
						<input
							id="salary-pl-total"
							type="number"
							min="0"
							max="365"
							step="1"
							value={draft.pl_total}
							disabled={disabled}
							onChange={(event) => onChange({ pl_total: event.target.value })}
							aria-invalid={Boolean(errors.pl_total)}
							aria-describedby={describedBy('salary-pl-total', errors.pl_total)}
							className={INPUT_CLASS}
						/>
					</FieldShell>
				</div>

				<div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
					<div className="min-w-0 border-t border-border pt-4">
						<label
							htmlFor="salary-loan-active"
							className="flex min-h-10 items-center gap-2 text-sm font-medium text-foreground"
						>
							<input
								id="salary-loan-active"
								type="checkbox"
								checked={draft.loan_active}
								disabled={disabled}
								onChange={(event) =>
									onChange({ loan_active: event.target.checked })
								}
								className={CHECK_CLASS}
							/>
							Loan deduction
						</label>
						{draft.loan_active && (
							<div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
								<FieldShell
									id="salary-loan-amount"
									label="Loan amount"
									error={errors.loan_amount}
								>
									<input
										id="salary-loan-amount"
										type="number"
										min="0"
										step="0.01"
										value={draft.loan_amount}
										disabled={disabled}
										onChange={(event) =>
											onChange({ loan_amount: event.target.value })
										}
										className={INPUT_CLASS}
									/>
								</FieldShell>
								<FieldShell
									id="salary-loan-emi"
									label="Loan EMI per month"
									error={errors.loan_amount_per_month}
								>
									<input
										id="salary-loan-emi"
										type="number"
										min="0"
										step="0.01"
										value={draft.loan_amount_per_month}
										disabled={disabled}
										onChange={(event) =>
											onChange({ loan_amount_per_month: event.target.value })
										}
										className={INPUT_CLASS}
									/>
								</FieldShell>
								<FieldShell
									id="salary-loan-months"
									label="Loan months"
									error={errors.loan_no_of_months}
								>
									<input
										id="salary-loan-months"
										type="number"
										min="0"
										step="1"
										value={draft.loan_no_of_months}
										disabled={disabled}
										onChange={(event) =>
											onChange({ loan_no_of_months: event.target.value })
										}
										className={INPUT_CLASS}
									/>
								</FieldShell>
								<FieldShell
									id="salary-loan-total"
									label="Loan total"
									error={errors.loan_total_amount}
									help="Calculated from EMI × months."
								>
									<input
										id="salary-loan-total"
										type="number"
										value={draft.loan_total_amount}
										readOnly
										className={cn(
											INPUT_CLASS,
											'bg-muted text-muted-foreground'
										)}
									/>
								</FieldShell>
							</div>
						)}
					</div>

					<div className="min-w-0 border-t border-border pt-4">
						<label
							htmlFor="salary-advance-active"
							className="flex min-h-10 items-center gap-2 text-sm font-medium text-foreground"
						>
							<input
								id="salary-advance-active"
								type="checkbox"
								checked={draft.advance_active}
								disabled={disabled}
								onChange={(event) =>
									onChange({ advance_active: event.target.checked })
								}
								className={CHECK_CLASS}
							/>
							Advance deduction
						</label>
						{draft.advance_active && (
							<div className="mt-3">
								<FieldShell
									id="salary-advance-amount"
									label="Advance amount"
									error={errors.advance_amount}
								>
									<input
										id="salary-advance-amount"
										type="number"
										min="0"
										step="0.01"
										value={draft.advance_amount}
										disabled={disabled}
										onChange={(event) =>
											onChange({ advance_amount: event.target.value })
										}
										className={INPUT_CLASS}
									/>
								</FieldShell>
							</div>
						)}
					</div>
				</div>
			</fieldset>

			{isContract && (
				<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
					<legend className="mb-3 text-sm font-semibold text-foreground">
						Contract terms
					</legend>
					<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
						<FieldShell
							id="salary-contract-duration"
							label="Contract duration"
							error={errors.contract_duration}
						>
							<select
								id="salary-contract-duration"
								value={draft.contract_duration}
								disabled={disabled}
								onChange={(event) =>
									onChange({ contract_duration: event.target.value })
								}
								className={INPUT_CLASS}
							>
								{DURATION_OPTIONS.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))}
							</select>
						</FieldShell>
						<FieldShell
							id="salary-contract-end"
							label="Contract end date"
							error={errors.contract_end_date}
						>
							<input
								id="salary-contract-end"
								type="date"
								value={draft.contract_end_date}
								disabled={disabled}
								onChange={(event) =>
									onChange({ contract_end_date: event.target.value })
								}
								className={INPUT_CLASS}
							/>
						</FieldShell>
					</div>
					<p className="mt-3 text-xs text-muted-foreground">
						Stored Contract amounts are reference only.
					</p>
				</fieldset>
			)}

			<fieldset className="min-w-0 border-t border-border pt-4 first:border-t-0 first:pt-0">
				<legend className="mb-3 text-sm font-semibold text-foreground">
					Remarks
				</legend>
				<div>
					<label
						htmlFor="salary-remarks"
						className="mb-1 block text-sm font-medium text-foreground"
					>
						Remarks
					</label>
					<textarea
						id="salary-remarks"
						rows={3}
						maxLength={2000}
						value={draft.remarks}
						disabled={disabled}
						onChange={(event) => onChange({ remarks: event.target.value })}
						aria-invalid={Boolean(errors.remarks)}
						aria-describedby={
							errors.remarks ? 'salary-remarks-error' : undefined
						}
						className={cn(INPUT_CLASS, 'min-h-20')}
					/>
					{errors.remarks && (
						<p
							id="salary-remarks-error"
							className="mt-1 text-xs font-medium text-destructive"
						>
							{errors.remarks}
						</p>
					)}
				</div>
			</fieldset>
		</div>
	);
}
